import { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, safeStorage, screen, session } from 'electron';
import electronUpdater from 'electron-updater';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { availableParallelism, homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { CallRecording, type RecordedAnswer } from './call-recording.js';
import { ClaudeSession } from './claude-session.js';
import { extractDocumentText, extractVocabularyTerms, SUPPORTED_DOCUMENT_EXTENSIONS } from './documents.js';
import { getLogFilePath, log, openLogFile } from './app-log.js';
import { PhraseSegmenter, rootMeanSquare, SAMPLE_RATE, SPEECH_RMS_THRESHOLD } from './phrase-segmenter.js';
import { requestTemporaryKey, SpeechmaticsStream, type VocabularyTerm } from './speechmatics-stream.js';
import { isWhisperHallucination } from './transcript-phrases.js';
import { WhisperTranscriber } from './whisper-transcriber.js';
import {
  CLAUDE_INSTALL_COMMAND,
  downloadFileIfMissing,
  findClaudeExecutable,
  openPowerShellWindow,
  quoteForPowerShell,
} from './windows-setup.js';

const { autoUpdater } = electronUpdater;
mkdirSync(app.getPath('userData'), { recursive: true });
openLogFile(join(app.getPath('userData'), 'pilot.log'));
const IS_WINDOWS = process.platform === 'win32';
// the Windows installer ships whisper-server and downloads the models on first start; the Mac setup is manual
const IS_WINDOWS_INSTALL = app.isPackaged && IS_WINDOWS;
const MODELS_DIRECTORY = IS_WINDOWS_INSTALL
  ? join(app.getPath('userData'), 'models')
  : join(homedir(), '.local/share/whisper');
// measured on short hints: sonnet answered faster than haiku and opus (first text ~2.6 s vs ~3.0 s)
const CLAUDE_MODEL = process.env.OPEN_COPILOT_CLAUDE_MODEL ?? 'sonnet';
const WHISPER_SERVER_PATH =
  process.env.OPEN_COPILOT_WHISPER_SERVER ??
  (IS_WINDOWS_INSTALL ? join(process.resourcesPath, 'whisper', 'whisper-server.exe') : 'whisper-server');
// on the owner's live voice large-v3-turbo kept English tech terms that medium garbled (see PLAN.md)
const WHISPER_MODEL_PATH =
  process.env.OPEN_COPILOT_WHISPER_MODEL ?? join(MODELS_DIRECTORY, 'ggml-large-v3-turbo.bin');
const WHISPER_VAD_MODEL_PATH =
  process.env.OPEN_COPILOT_WHISPER_VAD_MODEL ?? join(MODELS_DIRECTORY, 'ggml-silero-v5.1.2.bin');
const MODEL_DOWNLOADS = [
  {
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo.bin',
    sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69',
    path: WHISPER_MODEL_PATH,
  },
  {
    url: 'https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v5.1.2.bin',
    sha256: '29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf',
    path: WHISPER_VAD_MODEL_PATH,
  },
];
// the bundled whisper-server runs on the CPU; with an NVIDIA driver a CUDA build is fetched once in the background
const CUDA_WHISPER_DIRECTORY = join(app.getPath('userData'), 'whisper-cuda');
const CUDA_WHISPER_SERVER_PATH = join(CUDA_WHISPER_DIRECTORY, 'Release', 'whisper-server.exe');
const CUDA_WHISPER_DOWNLOAD = {
  url: 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-cublas-12.4.0-bin-x64.zip',
  sha256: '443110ddaad70d4290ab2e77179e31cf712035bbc4fad56bb4519a90c917b39c',
  path: join(app.getPath('userData'), 'whisper-cuda.zip'),
};
// with a saved key calls are recognized by Speechmatics; without one by the local whisper
const SPEECHMATICS_KEY_PATH = join(app.getPath('userData'), 'speechmatics-key.bin');
// a short list: on the owner's call 4 terms gave clean text, 125 general terms made it "hear" Tableau and Jupyter
const CORE_VOCABULARY: VocabularyTerm[] = [
  { content: 'Python', sounds_like: ['пайтон'] },
  { content: 'Java', sounds_like: ['джава'] },
  { content: 'JavaScript', sounds_like: ['джаваскрипт'] },
  { content: 'SQL', sounds_like: ['еск\'юель', 'сіквел'] },
  { content: 'API', sounds_like: ['ей пі ай'] },
  { content: 'open source', sounds_like: ['опен сорс'] },
  { content: 'machine learning', sounds_like: ['машин лернінг'] },
  { content: 'data science', sounds_like: ['дата сайнс'] },
  { content: 'LLM', sounds_like: ['ель ель ем'] },
  { content: 'ChatGPT', sounds_like: ['чат джі пі ті'] },
  { content: 'Claude', sounds_like: ['клод'] },
];
const TRANSCRIPT_WINDOW_FOR_QUESTION_MS = 2 * 60_000;
// ~50k tokens: a bigger context slows down every answer
const MAX_DOCUMENT_CHARACTERS = 150_000;
// a crash right after start (not logged in, bad model) must not turn into a restart loop
const MIN_CLAUDE_UPTIME_FOR_RESTART_MS = 10_000;
// a recognized line already ends with a 0.5 s pause plus recognition time; this only merges a line arriving right after
const AUTO_HINT_PAUSE_MS = 500;
const AUTO_HINT_TASK =
  'Якщо в останніх репліках є питання, підкажи відповідь: основну ідею і принцип, за яким це працює, своїми словами, і один сильний поінт, який варто сказати. Інакше дай корисне доповнення до сказаного: факт, аргумент або уточнювальне питання.';
const MANUAL_HINT_TASK = 'Підкажи, що мені відповісти на останнє питання чи тему співрозмовника.';
// Cmd+Enter and Esc are left alone: as global shortcuts they would break sending in Gmail/Slack and Esc everywhere
const ASK_SHORTCUT = 'CommandOrControl+Shift+Enter';
const TOGGLE_WINDOW_SHORTCUT = 'CommandOrControl+\\';

const ASSISTANT_INSTRUCTIONS = `Ти — асистент користувача під час живого дзвінка. Усі учасники знають про тебе і погодились на твою участь.
Відповідай українською і так коротко, щоб відповідь читалась за кілька секунд:
- перший рядок: суть відповіді одним реченням;
- далі до 5 коротких пунктів, кожен починається з "- ".
Без вступу, заголовків і жирного шрифту.
Якщо питання стосується документів користувача, спирайся на них. Загальні питання (технології, поняття, як щось працює) пояснюй зі своїх знань, навіть якщо в документах цього немає: основна ідея, принцип роботи простими словами і сильний поінт, який користувач може сказати вголос. Не пиши, що документів на цю тему немає.
Транскрипт розпізнано автоматично з української, і в ньому бувають помилки: перекручені слова, англійські терміни, записані кирилицею або схожими словами (наприклад, «Null.js» замість Node.js, «UN-driven» замість event-driven, «ріші буст» замість XGBoost, «Пскільки» замість «Скільки», «поїтані джава» замість «по Java»). Сприймай кожне дивне чи безглузде слово як помилку розпізнавання: підбирай слово, схоже за звучанням або за значенням, яке найкраще пасує до теми розмови, документів і попередніх реплік, і відповідай на задумане питання. Не вказуй на помилки розпізнавання і не перепитуй через них.`;

interface CallTranscription {
  push(speaker: TranscriptSpeaker, samples: Float32Array): void;
  /** finishes the text of the audio already pushed */
  stop(): Promise<void>;
}

interface TranscriptionListener {
  readonly onText: (speaker: TranscriptSpeaker, text: string) => void;
  readonly onError: (error: Error) => void;
}

interface ActiveCall {
  readonly transcription: CallTranscription;
  readonly recording: CallRecording;
  readonly answers: Map<number, RecordedAnswer>;
  autoHintTimer?: NodeJS.Timeout;
  readonly claudePath: string;
  claudeSession: ClaudeSession;
}

let mainWindow: BrowserWindow | undefined;
let activeCall: ActiveCall | undefined;
let isAutoHintsEnabled = true;
let transcriptLines: TranscriptLine[] = [];
let panelRects: PanelRect[] = [];
const documents = new Map<string, { name: string; text: string }>();

function sendEvent(event: CopilotEvent): void {
  mainWindow?.webContents.send('copilot-event', event);
}

function sendStatus(message: string, isError = false): void {
  log(`status${isError ? ' ERROR' : ''}: ${message}`);
  sendEvent({ type: 'status', message: isError ? `${message} · лог: ${getLogFilePath()}` : message, isError });
}

// the owner asks every participant for consent out loud before pressing ▶ (see PLAN.md)
async function startCall(): Promise<void> {
  if (activeCall) return;
  const startedAt = Date.now();
  log('call starting');
  const claudePath = resolveClaudePath();
  const speechmaticsApiKey = readSpeechmaticsApiKey();
  if (IS_WINDOWS_INSTALL && !speechmaticsApiKey) await downloadModelsIfMissing();
  if (activeCall) return;

  // after stop the recognized tail still belongs to this call's recording, even if a new call has started
  const callTranscriptLines: TranscriptLine[] = [];
  transcriptLines = callTranscriptLines;
  let call: ActiveCall | undefined;
  const listener: TranscriptionListener = {
    onText: (speaker, text) => {
      const line: TranscriptLine = { speaker, text, timestamp: Date.now() };
      callTranscriptLines.push(line);
      if (!call || (activeCall && activeCall !== call)) return;
      sendEvent({ type: 'transcript-line', line });
      if (activeCall === call) scheduleAutoHint(call);
    },
    onError: (error) => {
      if (call && activeCall === call) sendStatus(`Розпізнавання мови: ${error.message}`, true);
    },
  };
  const claudeSession = startClaudeSession(claudePath);
  let transcription: CallTranscription;
  try {
    transcription = speechmaticsApiKey
      ? await startSpeechmaticsTranscription(speechmaticsApiKey, listener)
      : await startWhisperTranscription(listener);
  } catch (error) {
    log(`call failed to start: ${(error as Error).message}`);
    claudeSession.stop();
    throw error;
  }
  log(`call started in ${Date.now() - startedAt} ms with ${speechmaticsApiKey ? 'speechmatics' : 'whisper'}`);

  call = {
    transcription,
    claudePath,
    claudeSession,
    recording: new CallRecording(join(app.getPath('documents'), 'open-copilot', 'sessions')),
    answers: new Map(),
  };
  activeCall = call;
  registerShortcuts();
  sendEvent({ type: 'call-state', isActive: true });
}

async function stopCall(): Promise<void> {
  globalShortcut.unregisterAll();
  const call = activeCall;
  if (!call) return;
  clearTimeout(call.autoHintTimer);
  call.claudeSession.stop();
  const callTranscriptLines = transcriptLines;
  activeCall = undefined;
  sendEvent({ type: 'call-state', isActive: false });
  // phrases still being recognized belong to the recording
  await call.transcription.stop();
  call.recording.finish(callTranscriptLines, [...call.answers.values()]);
  sendStatus(`Запис збережено: ${call.recording.directory}`);
}

async function startSpeechmaticsTranscription(apiKey: string, listener: TranscriptionListener): Promise<CallTranscription> {
  const temporaryKey = await requestTemporaryKey(apiKey);
  const vocabulary = buildSpeechmaticsVocabulary();
  log(`speechmatics vocabulary: ${vocabulary.map((term) => term.content).join(', ')}`);
  const openStream = (speaker: TranscriptSpeaker): Promise<SpeechmaticsStream> =>
    SpeechmaticsStream.open({
      temporaryKey,
      language: 'uk',
      vocabulary,
      label: speaker,
      onUtterance: (text) => listener.onText(speaker, text),
      onError: listener.onError,
    });
  const [me, them] = await Promise.all([openStream('me'), openStream('them')]);
  const streams = { me, them };
  return {
    push: (speaker, samples) => streams[speaker].push(samples),
    stop: async () => {
      await Promise.all([streams.me.stop(), streams.them.stop()]);
    },
  };
}

async function startWhisperTranscription(listener: TranscriptionListener): Promise<CallTranscription> {
  const transcriber = await startTranscriber();
  const transcribePhrase = (speaker: TranscriptSpeaker, phrase: Float32Array): void => {
    // documents added during the call reach the next phrase
    transcriber.vocabularyPrompt = buildVocabularyPrompt();
    transcriber
      .transcribe(phrase, speaker)
      .then((text) => {
        if (text === '') return;
        if (isWhisperHallucination(text)) log(`phrase ${speaker} dropped as a whisper phantom: "${text}"`);
        else listener.onText(speaker, text);
      })
      .catch(listener.onError);
  };
  const segmenters = {
    me: new PhraseSegmenter((phrase) => transcribePhrase('me', phrase)),
    them: new PhraseSegmenter((phrase) => transcribePhrase('them', phrase)),
  };
  return {
    push: (speaker, samples) => segmenters[speaker].push(samples),
    stop: () => transcriber.stop(),
  };
}

function readSpeechmaticsApiKey(): string | undefined {
  if (!existsSync(SPEECHMATICS_KEY_PATH)) return undefined;
  return safeStorage.decryptString(readFileSync(SPEECHMATICS_KEY_PATH));
}

/** An empty key removes the saved one, so calls go back to whisper. */
async function saveSpeechmaticsApiKey(apiKey: string): Promise<void> {
  const trimmedKey = apiKey.trim();
  if (trimmedKey === '') {
    rmSync(SPEECHMATICS_KEY_PATH, { force: true });
    log('speechmatics key removed');
    return;
  }
  await requestTemporaryKey(trimmedKey);
  writeFileSync(SPEECHMATICS_KEY_PATH, safeStorage.encryptString(trimmedKey));
  log('speechmatics key saved');
}

const termPronunciations = new Map<string, string[]>();

function buildSpeechmaticsVocabulary(): VocabularyTerm[] {
  const coreTerms = new Set(CORE_VOCABULARY.map((term) => term.content));
  const documentTerms = buildVocabularyPrompt()
    .split(', ')
    .filter((term) => term !== '' && !coreTerms.has(term))
    .map((content) => {
      const spoken = termPronunciations.get(content);
      return spoken?.length ? { content, sounds_like: spoken } : { content };
    });
  return [...CORE_VOCABULARY, ...documentTerms];
}

// Speechmatics reads English terms with Ukrainian rules, so it is told how a Ukrainian says them (XGBoost → «ікс джі буст»)
async function generateTermPronunciations(): Promise<void> {
  const terms = buildVocabularyPrompt()
    .split(', ')
    .filter((term) => term !== '' && !termPronunciations.has(term));
  const claudePath = IS_WINDOWS ? findClaudeExecutable(homedir(), process.env.PATH ?? '') : 'claude';
  if (terms.length === 0 || !claudePath) return;
  const startedAt = Date.now();
  const prompt =
    'Для кожного терміна нижче напиши 1–2 варіанти, як його вимовляє українець у розмові, кирилицею, малими літерами (XGBoost → "ікс джі буст"). ' +
    'Пропусти терміни, вимова яких збігається зі звичайним українським словом. Відповідь — лише JSON-обʼєкт {"термін": ["вимова"]}, без пояснень.\n' +
    `Терміни: ${terms.join(', ')}`;
  const { stdout } = await promisify(execFile)(
    claudePath,
    ['-p', prompt, '--model', 'haiku', '--tools', '', '--strict-mcp-config', '--setting-sources', ''],
    { cwd: app.getPath('userData'), timeout: 120_000, windowsHide: true },
  );
  const pronunciations = JSON.parse(stdout.slice(stdout.indexOf('{'), stdout.lastIndexOf('}') + 1)) as Record<string, unknown>;
  for (const term of terms) {
    const spoken = pronunciations[term];
    termPronunciations.set(term, Array.isArray(spoken) ? spoken.filter((item) => typeof item === 'string').slice(0, 2) : []);
  }
  log(`term pronunciations for ${terms.length} terms in ${Date.now() - startedAt} ms: ${JSON.stringify(Object.fromEntries(termPronunciations))}`);
}

async function startTranscriber(): Promise<WhisperTranscriber> {
  if (IS_WINDOWS_INSTALL && existsSync(CUDA_WHISPER_SERVER_PATH)) {
    const cudaTranscriber = createTranscriber(CUDA_WHISPER_SERVER_PATH);
    try {
      await cudaTranscriber.start();
      return cudaTranscriber;
    } catch (error) {
      sendStatus(`Відеокарта недоступна, розпізнаю на процесорі: ${(error as Error).message}`, true);
    }
  }
  const transcriber = createTranscriber(WHISPER_SERVER_PATH);
  await transcriber.start();
  return transcriber;
}

function createTranscriber(serverPath: string): WhisperTranscriber {
  const transcriber = new WhisperTranscriber({
    serverPath,
    modelPath: WHISPER_MODEL_PATH,
    language: 'uk',
    vadModelPath: WHISPER_VAD_MODEL_PATH,
  });
  return transcriber;
}

const AUDIO_LEVEL_LOG_INTERVAL_MS = 10_000;
const audioLevels: Record<TranscriptSpeaker, { seconds: number; peakRms: number }> = {
  me: { seconds: 0, peakRms: 0 },
  them: { seconds: 0, peakRms: 0 },
};
let audioLevelsLoggedAt = Date.now();

// shows whether audio arrives at all and whether it is loud enough for the segmenter to hear speech
function logAudioLevel(speaker: TranscriptSpeaker, samples: Float32Array): void {
  audioLevels[speaker].seconds += samples.length / SAMPLE_RATE;
  audioLevels[speaker].peakRms = Math.max(audioLevels[speaker].peakRms, rootMeanSquare(samples));
  if (Date.now() - audioLevelsLoggedAt < AUDIO_LEVEL_LOG_INTERVAL_MS) return;
  audioLevelsLoggedAt = Date.now();
  const levels = (['me', 'them'] as const).map(
    (name) => `${name} ${audioLevels[name].seconds.toFixed(1)}s peakRms=${audioLevels[name].peakRms.toFixed(4)}`,
  );
  log(`audio last ${AUDIO_LEVEL_LOG_INTERVAL_MS / 1000} s: ${levels.join(', ')} (speech above ${SPEECH_RMS_THRESHOLD})`);
  for (const level of Object.values(audioLevels)) Object.assign(level, { seconds: 0, peakRms: 0 });
}

function hasNvidiaDriver(): boolean {
  return existsSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'nvcuda.dll'));
}

async function prepareCudaWhisper(): Promise<void> {
  if (existsSync(CUDA_WHISPER_SERVER_PATH)) return;
  const startedAt = Date.now();
  log('CUDA whisper: downloading');
  await downloadFileIfMissing(CUDA_WHISPER_DOWNLOAD.url, CUDA_WHISPER_DOWNLOAD.path, CUDA_WHISPER_DOWNLOAD.sha256, (percent) => {
    if (percent % 10 === 0) sendStatus(`Завантаження прискорення для відеокарти: ${percent}%`);
  });
  log(`CUDA whisper: downloaded in ${Date.now() - startedAt} ms, extracting`);
  // extracted next to the target and renamed, so a half-extracted folder is never taken for a ready one
  const extractingDirectory = `${CUDA_WHISPER_DIRECTORY}.part`;
  rmSync(extractingDirectory, { recursive: true, force: true });
  mkdirSync(extractingDirectory, { recursive: true });
  const windowsTar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  await promisify(execFile)(windowsTar, ['-xf', CUDA_WHISPER_DOWNLOAD.path, '-C', extractingDirectory]);
  // the CUDA zip, like the CPU one, expects the MSVC runtime the installer ships next to the bundled server
  const bundledWhisperDirectory = dirname(WHISPER_SERVER_PATH);
  for (const runtimeFile of readdirSync(bundledWhisperDirectory).filter((file) => /^(msvcp|vcruntime|vcomp)/i.test(file))) {
    copyFileSync(join(bundledWhisperDirectory, runtimeFile), join(extractingDirectory, 'Release', runtimeFile));
  }
  rmSync(CUDA_WHISPER_DIRECTORY, { recursive: true, force: true });
  renameSync(extractingDirectory, CUDA_WHISPER_DIRECTORY);
  rmSync(CUDA_WHISPER_DOWNLOAD.path);
  sendStatus('Прискорення для відеокарти готове: діє з наступного дзвінка');
}

function resolveClaudePath(): string {
  if (!IS_WINDOWS) return 'claude';
  const claudePath = findClaudeExecutable(homedir(), process.env.PATH ?? '');
  if (claudePath) return claudePath;
  openPowerShellWindow(`${CLAUDE_INSTALL_COMMAND}; & "$env:USERPROFILE\\.local\\bin\\claude.exe"`);
  throw new Error('Claude Code не встановлено: завершіть встановлення і вхід у вікні PowerShell, потім почніть дзвінок знову');
}

let modelDownload: Promise<void> | undefined;

// one shared download: a second ▶ press while it runs waits for the same one instead of writing the same .part file
function downloadModelsIfMissing(): Promise<void> {
  modelDownload ??= (async () => {
    for (const model of MODEL_DOWNLOADS) {
      await downloadFileIfMissing(model.url, model.path, model.sha256, (percent) =>
        sendStatus(`Завантаження моделі ${basename(model.path)}: ${percent}%`),
      );
    }
  })().finally(() => (modelDownload = undefined));
  return modelDownload;
}

function startClaudeSession(claudePath: string): ClaudeSession {
  const startedAt = Date.now();
  const sessionDirectory = join(app.getPath('userData'), 'claude-session');
  mkdirSync(sessionDirectory, { recursive: true });
  const systemPromptPath = join(sessionDirectory, 'system-prompt.md');
  writeFileSync(systemPromptPath, buildSystemPrompt());

  const claudeSession = new ClaudeSession({
    claudePath,
    model: CLAUDE_MODEL,
    systemPromptPath,
    workingDirectory: sessionDirectory,
  });
  claudeSession.on('delta', (answerId, text) => {
    const recordedAnswer = activeCall?.answers.get(answerId);
    if (recordedAnswer?.text === '') log(`answer ${answerId}: first text after ${Date.now() - recordedAnswer.timestamp} ms`);
    if (recordedAnswer) recordedAnswer.text += text;
    sendEvent({ type: 'answer-delta', answerId, text });
  });
  claudeSession.on('done', (answerId, outcome, errorText) => {
    const recordedAnswer = activeCall?.answers.get(answerId);
    const elapsed = recordedAnswer ? `${Date.now() - recordedAnswer.timestamp} ms` : 'unknown time';
    log(`answer ${answerId}: ${outcome} after ${elapsed}${errorText ? `: ${errorText}` : ''}`);
    if (recordedAnswer) recordedAnswer.outcome = outcome;
    sendEvent({ type: 'answer-done', answerId, outcome, errorText });
  });
  claudeSession.on('crashed', (errorText) => {
    log(`claude crashed after ${Date.now() - startedAt} ms: ${errorText}`);
    // without activeCall the call is still starting (stop() never emits crashed), and a login failure lands here
    if (activeCall && activeCall.claudeSession !== claudeSession) return;
    if (!activeCall || Date.now() - startedAt < MIN_CLAUDE_UPTIME_FOR_RESTART_MS) {
      if (IS_WINDOWS) {
        openPowerShellWindow(`& ${quoteForPowerShell(claudePath)}`);
        sendStatus('Claude не запустився: увійдіть у вікні PowerShell і почніть дзвінок знову', true);
        return;
      }
      sendStatus(`Claude не працює, підказки недоступні: ${errorText}`, true);
      return;
    }
    sendStatus('Claude перезапускається…', true);
    restartClaudeSession();
  });
  claudeSession.start();
  return claudeSession;
}

function restartClaudeSession(): void {
  if (!activeCall) return;
  activeCall.claudeSession.stop();
  activeCall.claudeSession = startClaudeSession(activeCall.claudePath);
}

function buildSystemPrompt(): string {
  if (documents.size === 0) return ASSISTANT_INSTRUCTIONS;
  const documentBlocks = [...documents.values()]
    .map((document) => `<document name="${document.name}">\n${document.text}\n</document>`)
    .join('\n');
  return `${ASSISTANT_INSTRUCTIONS}

Документи користувача — твоя база знань про нього. Якщо серед них є резюме (CV), це факти про самого користувача: ім'я, досвід, навички, проєкти, освіта.
- Коли питають про користувача (хто він, скільки років досвіду, з чим працював, чому підходить), підказуй відповідь від першої особи, як її сказав би він сам, з конкретикою з резюме: роки, технології, назви проєктів, результати.
- Пов'язуй технічні відповіді з його досвідом, якщо в резюме є відповідний проєкт.
- Резюме неповне: багато досвіду користувача туди не влізло. Якщо технології чи теми немає в документах, не кажи, що досвіду немає, і не переводь розмову: підкажи відповідь від першої особи з практичними деталями (як це налаштовують, на що зважають, типові проблеми). Конкретні назви компаній, проєктів, цифри й дати бери лише з документів.
<documents>
${documentBlocks}
</documents>`;
}

function scheduleAutoHint(call: ActiveCall): void {
  if (!isAutoHintsEnabled) return;
  // every new phrase restarts the pause, so a thought spread over phrases gets one hint
  clearTimeout(call.autoHintTimer);
  call.autoHintTimer = setTimeout(() => {
    call.autoHintTimer = undefined;
    if (activeCall === call && isAutoHintsEnabled) askAssistant(undefined, AUTO_HINT_TASK);
  }, AUTO_HINT_PAUSE_MS);
}

function askAssistant(customQuestion?: string, defaultTask = MANUAL_HINT_TASK): void {
  if (!activeCall) {
    sendStatus('Спершу почни дзвінок', true);
    return;
  }
  const recentLines = transcriptLines.filter(
    (line) => line.timestamp >= Date.now() - TRANSCRIPT_WINDOW_FOR_QUESTION_MS,
  );
  if (!customQuestion && recentLines.length === 0) {
    sendStatus('Ще немає реплік, до яких можна підказати', true);
    return;
  }

  const transcriptText = recentLines
    .map((line) => `${line.speaker === 'me' ? 'я' : 'вони'}: ${line.text}`)
    .join('\n');
  const task = customQuestion ? `Моє питання: ${customQuestion}` : defaultTask;
  const prompt = recentLines.length
    ? `Останні репліки дзвінка (я — користувач, вони — співрозмовник):\n${transcriptText}\n\n${task}`
    : task;

  try {
    const answerId = activeCall.claudeSession.ask(prompt);
    const question = customQuestion ?? recentLines.at(-1)?.text ?? 'Підказка до останніх реплік';
    log(`answer ${answerId}: asked (${customQuestion ? 'typed' : defaultTask === AUTO_HINT_TASK ? 'auto' : 'shortcut'}) about "${question}"`);
    activeCall.answers.set(answerId, { question, timestamp: Date.now(), text: '' });
    sendEvent({ type: 'answer-start', answerId, question });
  } catch (error) {
    sendStatus(`Claude недоступний: ${(error as Error).message}`, true);
  }
}

async function addDocuments(paths?: string[]): Promise<void> {
  let filePaths = paths;
  if (!filePaths) {
    const selection = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Документи', extensions: SUPPORTED_DOCUMENT_EXTENSIONS }],
    });
    filePaths = selection.filePaths;
  }
  if (filePaths.length === 0) return;

  try {
    for (const filePath of filePaths) {
      const text = (await extractDocumentText(filePath)).trim();
      if (text === '') throw new Error(`${basename(filePath)}: у файлі немає тексту (скан без OCR?)`);
      addDocument(filePath, basename(filePath), text);
    }
  } finally {
    onDocumentsChanged();
  }
}

function addDocumentText(pastedText: string): void {
  const text = pastedText.trim();
  if (text === '') throw new Error('Встав текст, щоб додати його як документ');
  const firstLine = text.split('\n', 1)[0].trim();
  const name = firstLine.length > 40 ? `${firstLine.slice(0, 40)}…` : firstLine;
  // pasted texts have no path, so a unique key stands in for it
  addDocument(`pasted:${Date.now()}`, name, text);
  onDocumentsChanged();
}

function addDocument(key: string, name: string, text: string): void {
  const otherDocumentsCharacters = [...documents]
    .filter(([documentKey]) => documentKey !== key)
    .reduce((total, [, document]) => total + document.text.length, 0);
  if (otherDocumentsCharacters + text.length > MAX_DOCUMENT_CHARACTERS) {
    throw new Error(
      `${name}: документи завеликі, разом ${otherDocumentsCharacters + text.length} символів при максимумі ${MAX_DOCUMENT_CHARACTERS}`,
    );
  }
  documents.set(key, { name, text });
}

function onDocumentsChanged(): void {
  sendEvent({
    type: 'documents',
    documents: [...documents].map(([path, document]) => ({
      path,
      name: document.name,
      characterCount: document.text.length,
    })),
  });
  generateTermPronunciations().catch((error: Error) => log(`term pronunciations failed: ${error.message}`));
  // the documents live in the system prompt, which is fixed for a running claude process
  restartClaudeSession();
}

function buildVocabularyPrompt(): string {
  return extractVocabularyTerms([...documents.values()].map((document) => document.text));
}

function registerShortcuts(): void {
  const isAskRegistered = globalShortcut.register(ASK_SHORTCUT, () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    askAssistant();
  });
  const isToggleRegistered = globalShortcut.register(TOGGLE_WINDOW_SHORTCUT, () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    else mainWindow?.minimize();
  });
  if (!isAskRegistered || !isToggleRegistered) {
    sendStatus('Гарячу клавішу зайняла інша програма, користуйся кнопками у вікні', true);
  }
}

function createMainWindow(): void {
  const { workArea } = screen.getPrimaryDisplay();
  // a transparent overlay over the whole screen, still an ordinary window: screen sharing shows it (no content protection)
  mainWindow = new BrowserWindow({
    title: 'Pilot',
    ...workArea,
    alwaysOnTop: true,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    backgroundColor: '#00000000',
    webPreferences: { preload: join(import.meta.dirname, 'preload.cjs') },
  });
  // stays above full-screen Zoom/Meet and on every desktop
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // clicks outside the panels reach the apps underneath
  mainWindow.setIgnoreMouseEvents(true, { forward: true });
  // forwarded mouse moves do not reach the renderer reliably (Windows), so main hit-tests the cursor itself
  let isIgnoringMouse = true;
  const cursorPoll = setInterval(() => {
    if (!mainWindow) return;
    const cursor = screen.getCursorScreenPoint();
    const bounds = mainWindow.getContentBounds();
    const x = cursor.x - bounds.x;
    const y = cursor.y - bounds.y;
    const isOverPanel = panelRects.some(
      (rect) => x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height,
    );
    if (isOverPanel !== isIgnoringMouse) return;
    isIgnoringMouse = !isOverPanel;
    mainWindow.setIgnoreMouseEvents(isIgnoringMouse, { forward: true });
  }, 50);
  mainWindow.loadFile(join(import.meta.dirname, '../renderer/index.html'));
  mainWindow.on('closed', () => {
    clearInterval(cursorPoll);
    mainWindow = undefined;
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle('start-call', () => startCall());
  ipcMain.handle('stop-call', () => stopCall());
  ipcMain.on('ask', (_event, customQuestion?: string) => askAssistant(customQuestion?.trim() || undefined));
  ipcMain.on('cancel-answer', () => activeCall?.claudeSession.cancelCurrentAnswer());
  // minimize, not hide: a hidden window loses its taskbar icon and looks closed
  ipcMain.on('hide-window', () => mainWindow?.minimize());
  // will-quit stops the call, so the recording is saved
  ipcMain.on('quit-app', () => app.quit());
  ipcMain.on('set-panel-rects', (_event, rects: unknown) => {
    if (!Array.isArray(rects)) throw new Error('panel rects must be an array');
    panelRects = rects as PanelRect[];
  });
  ipcMain.on('set-auto-hints', (_event, isEnabled: boolean) => {
    isAutoHintsEnabled = isEnabled === true;
    if (!isAutoHintsEnabled && activeCall) {
      clearTimeout(activeCall.autoHintTimer);
      activeCall.autoHintTimer = undefined;
    }
  });
  ipcMain.handle('add-documents', (_event, paths?: string[]) => addDocuments(paths));
  ipcMain.handle('add-document-text', (_event, text: unknown) => {
    if (typeof text !== 'string') throw new Error('document text must be a string');
    addDocumentText(text);
  });
  ipcMain.on('remove-document', (_event, path: string) => {
    if (documents.delete(path)) onDocumentsChanged();
  });
  ipcMain.on('log', (_event, message: unknown) => log(`renderer: ${String(message)}`));
  ipcMain.handle('has-speechmatics-key', () => existsSync(SPEECHMATICS_KEY_PATH));
  ipcMain.handle('save-speechmatics-key', (_event, apiKey: unknown) => {
    if (typeof apiKey !== 'string') throw new Error('the key must be a string');
    return saveSpeechmaticsApiKey(apiKey);
  });
  ipcMain.on('audio-frames', (_event, speaker: TranscriptSpeaker, samples: unknown) => {
    if (!(samples instanceof Float32Array)) throw new Error('audio frames must be a Float32Array');
    if (speaker !== 'me' && speaker !== 'them') throw new Error(`unknown speaker ${String(speaker)}`);
    if (!activeCall) return;
    activeCall.recording.appendAudio(speaker, samples);
    activeCall.transcription.push(speaker, samples);
    logAudioLevel(speaker, samples);
  });
}

function checkForUpdatesWithConsent(): void {
  autoUpdater.autoDownload = false;
  autoUpdater.on('update-available', async (update) => {
    const { response } = await dialog.showMessageBox(mainWindow!, {
      type: 'question',
      message: `Доступна версія ${update.version} (у тебе ${app.getVersion()}). Оновити?`,
      buttons: ['Оновити', 'Пізніше'],
      defaultId: 0,
      cancelId: 1,
    });
    // «Пізніше» does nothing: the next launch asks again
    if (response === 0) autoUpdater.downloadUpdate().catch(() => undefined);
  });
  autoUpdater.on('download-progress', (progress) => sendStatus(`Оновлення: ${Math.round(progress.percent)}%`));
  autoUpdater.on('update-downloaded', () => {
    if (activeCall) sendStatus('Оновлення встановиться після закриття');
    else autoUpdater.quitAndInstall(true, true);
  });
  // promise rejections below are already reported by this listener
  autoUpdater.on('error', (error) => sendStatus(`Оновлення: ${error.message}`, true));
  autoUpdater.checkForUpdates().catch(() => undefined);
}

app.whenReady().then(() => {
  // system audio is taken through Chromium's loopback capture (CoreAudio tap on macOS, WASAPI on Windows)
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer
      .getSources({ types: ['screen'] })
      .then(([screenSource]) => callback({ video: screenSource, audio: 'loopback' }))
      .catch((error: Error) => {
        sendStatus(`Захоплення системного звуку: ${error.message}`, true);
        callback({});
      });
  });
  registerIpcHandlers();
  createMainWindow();
  log(
    `Pilot ${app.getVersion()} ${process.platform}/${process.arch} packaged=${app.isPackaged} cpus=${availableParallelism()}` +
      ` whisper=${WHISPER_SERVER_PATH} model=${existsSync(WHISPER_MODEL_PATH) ? 'present' : 'missing'}` +
      ` vad=${existsSync(WHISPER_VAD_MODEL_PATH) ? 'present' : 'missing'} claudeModel=${CLAUDE_MODEL}` +
      ` speechmaticsKey=${existsSync(SPEECHMATICS_KEY_PATH) ? 'saved' : 'missing'}` +
      (IS_WINDOWS ? ` nvidiaDriver=${hasNvidiaDriver()} cudaWhisper=${existsSync(CUDA_WHISPER_SERVER_PATH) ? 'ready' : 'missing'}` : ''),
  );
  if (IS_WINDOWS_INSTALL) checkForUpdatesWithConsent();
  if (IS_WINDOWS_INSTALL && hasNvidiaDriver() && !existsSync(SPEECHMATICS_KEY_PATH)) {
    prepareCudaWhisper().catch((error: Error) => sendStatus(`Прискорення для відеокарти: ${error.message}`, true));
  }
});

app.on('window-all-closed', () => app.quit());
app.on('will-quit', (event) => {
  globalShortcut.unregisterAll();
  if (!activeCall) return;
  // the recording waits for the text of the audio already sent
  event.preventDefault();
  void stopCall().finally(() => app.quit());
});
// a plain kill skips will-quit and would leave whisper-server and claude running without a parent
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => app.quit());
