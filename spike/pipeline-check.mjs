// End-to-end check of the main-process pipeline without the window:
// wav → 100 ms frames → PhraseSegmenter → WhisperTranscriber → prompt → ClaudeSession, plus document extraction.
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PhraseSegmenter } from '../dist/main/phrase-segmenter.js';
import { WhisperTranscriber } from '../dist/main/whisper-transcriber.js';
import { ClaudeSession } from '../dist/main/claude-session.js';
import { extractDocumentText } from '../dist/main/documents.js';

const spikeDirectory = import.meta.dirname;

function readWav16kMono(path) {
  const bytes = readFileSync(path);
  const dataOffset = bytes.indexOf('data') + 8;
  const int16 = new Int16Array(bytes.buffer.slice(bytes.byteOffset + dataOffset, bytes.byteOffset + bytes.length - ((bytes.length - dataOffset) % 2)));
  return Float32Array.from(int16, (sample) => sample / 0x8000);
}

for (const name of ['cv.txt', 'cv.docx', 'cv.pdf']) {
  const text = await extractDocumentText(join(spikeDirectory, 'documents', name));
  console.log(`document ${name}: ${text.length} chars, has salary line: ${text.includes('5500')}`);
}

const transcriber = new WhisperTranscriber({
  serverPath: 'whisper-server',
  modelPath: join(homedir(), '.local/share/whisper/ggml-medium.bin'),
  language: 'uk',
});
let startedAt = performance.now();
await transcriber.start();
console.log(`whisper-server ready in ${Math.round(performance.now() - startedAt)} ms`);

const lines = [];
const transcriptions = [];
const segmenter = new PhraseSegmenter((phrase) => {
  const phraseEndedAt = performance.now();
  transcriptions.push(
    transcriber.transcribe(phrase).then((text) => {
      console.log(`phrase ${(phrase.length / 16000).toFixed(1)} s → ${Math.round(performance.now() - phraseEndedAt)} ms: ${text}`);
      lines.push(`вони: ${text}`);
    }),
  );
});
const samples = readWav16kMono(join(spikeDirectory, 'sample-uk.wav'));
const silence = new Float32Array(16000);
for (const chunk of [samples, silence]) {
  for (let offset = 0; offset < chunk.length; offset += 1600) segmenter.push(chunk.slice(offset, offset + 1600));
}
segmenter.flush();
await Promise.all(transcriptions);
transcriber.stop();

const sessionDirectory = mkdtempSync(join(tmpdir(), 'open-copilot-check-'));
const systemPromptPath = join(sessionDirectory, 'system-prompt.md');
const cvText = await extractDocumentText(join(spikeDirectory, 'documents', 'cv.docx'));
writeFileSync(
  systemPromptPath,
  `Ти — асистент користувача під час живого дзвінка. Відповідай українською: перший рядок суть, далі до 5 пунктів "- ".\n\n<documents>\n<document name="cv.docx">\n${cvText}\n</document>\n</documents>`,
);
const claudeSession = new ClaudeSession({ model: 'haiku', systemPromptPath, workingDirectory: sessionDirectory });
claudeSession.start();
await new Promise((resolve) => setTimeout(resolve, 6000)); // warm-up, like the app does at call start

const prompt = `Останні репліки дзвінка:\n${lines.join('\n')}\n\nПідкажи, що мені відповісти, спираючись на моє резюме.`;
startedAt = performance.now();
let firstTokenMs;
let answer = '';
const answerId = claudeSession.ask(prompt);
claudeSession.on('delta', (id, text) => {
  if (id !== answerId) return;
  firstTokenMs ??= Math.round(performance.now() - startedAt);
  answer += text;
});
const outcome = await new Promise((resolve) => claudeSession.on('done', (id, result) => id === answerId && resolve(result)));
console.log(`claude ${outcome}: first token ${firstTokenMs} ms, total ${Math.round(performance.now() - startedAt)} ms`);
console.log(answer);
claudeSession.stop();
const isPassed = outcome === 'completed' && answer.length > 0 && lines.length > 0;
console.log(isPassed ? 'PIPELINE OK' : 'PIPELINE FAILED');
process.exit(isPassed ? 0 : 1);
