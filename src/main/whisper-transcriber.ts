import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { availableParallelism } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { log } from './app-log.js';
import { MAX_PHRASE_SECONDS, rootMeanSquare, SAMPLE_RATE } from './phrase-segmenter.js';
import { encodeWav } from './wav.js';

const SERVER_READY_TIMEOUT_MS = 60_000;
// phrases still queued at stop are finished so the tail of the call reaches the recording
const STOP_DRAIN_TIMEOUT_MS = 20_000;
// whisper.cpp returns no text for input shorter than 1 s, so short replies ("Так.") are padded with silence
const MIN_TRANSCRIBED_SAMPLES = Math.round(SAMPLE_RATE * 1.1);
// whisper encodes a 30 s window by default (50 frames per second); a window just over the longest phrase
// cut the encoder from ~1000 to ~150-190 ms per phrase on an M-series Mac, at the cost of a rare word ending
const AUDIO_CONTEXT_FRAMES = Math.ceil((MAX_PHRASE_SECONDS + 0.5) * 50);

export interface WhisperTranscriberOptions {
  readonly serverPath: string;
  readonly modelPath: string;
  readonly language: string;
  /** Silero VAD model: whisper skips non-speech instead of inventing "Дякую." on silence */
  readonly vadModelPath: string;
}

// whisper-server prints its backend (CUDA, Metal, CPU features) and model loading on start
const STARTUP_LINES_WORTH_LOGGING = /cuda|gpu|metal|vulkan|backend|device|system_info|error|fail|warn|vad|model size|loading/i;

export class WhisperTranscriber {
  private serverProcess?: ChildProcess;
  private serverUrl = '';
  private serverExitError?: Error;
  private serverStderrTail = '';
  private requestQueue: Promise<unknown> = Promise.resolve();
  private queuedPhraseCount = 0;
  /** Terms whisper should prefer, e.g. "TF-IDF, XGBoost"; whisper reads only ~224 tokens of it */
  vocabularyPrompt = '';

  constructor(private readonly options: WhisperTranscriberOptions) {}

  async start(): Promise<void> {
    const port = await findFreePort();
    this.serverUrl = `http://127.0.0.1:${port}`;
    const serverProcess = spawn(
      this.options.serverPath,
      // no `-nt`: with it whisper-server returns only the first sentence of a phrase
      [
        ...['-m', this.options.modelPath, '-l', this.options.language],
        ...['--vad', '--vad-model', this.options.vadModelPath],
        ...['-t', String(availableParallelism())],
        ...['-ac', String(AUDIO_CONTEXT_FRAMES)],
        ...['--host', '127.0.0.1', '--port', String(port)],
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    this.serverProcess = serverProcess;

    log(`whisper-server starting: ${this.options.serverPath} threads=${availableParallelism()} model=${this.options.modelPath}`);
    const startedAt = Date.now();
    let startupOutput = '';
    serverProcess.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      this.serverStderrTail = (this.serverStderrTail + text).slice(-2000);
      if (startupOutput.length < 50_000) startupOutput += text;
    });
    serverProcess.on('error', (error) => (this.serverExitError = error));
    serverProcess.on('exit', (code) => {
      log(`whisper-server exited with code ${code}; last output: ${this.serverStderrTail.slice(-800)}`);
      this.serverExitError ??= new Error(`whisper-server exited with code ${code}: ${this.serverStderrTail.slice(-500)}`);
    });

    const deadline = Date.now() + SERVER_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.serverExitError) throw this.serverExitError;
      try {
        if ((await fetch(this.serverUrl)).ok) {
          const startupDetails = startupOutput
            .split('\n')
            .filter((line) => STARTUP_LINES_WORTH_LOGGING.test(line) && !line.includes("compiled '"))
            .slice(0, 40)
            .join('\n  ');
          log(`whisper-server ready in ${Date.now() - startedAt} ms:\n  ${startupDetails}`);
          return;
        }
      } catch {
        // the server listens only after the model is loaded
      }
      await sleep(200);
    }
    await this.stop();
    throw new Error(`whisper-server was not ready after ${SERVER_READY_TIMEOUT_MS} ms: ${this.serverStderrTail}`);
  }

  /** `label` names the phrase in the log, e.g. the speaker */
  transcribe(samples: Float32Array, label: string): Promise<string> {
    // one request at a time keeps phrases in speaking order
    this.queuedPhraseCount += 1;
    const queuedAt = Date.now();
    const transcription = this.requestQueue
      .then(() => this.requestLoggedTranscription(samples, label, queuedAt))
      .finally(() => (this.queuedPhraseCount -= 1));
    this.requestQueue = transcription.catch(() => undefined);
    return transcription;
  }

  async stop(): Promise<void> {
    const startedAt = Date.now();
    const pendingPhraseCount = this.queuedPhraseCount;
    await Promise.race([this.requestQueue, sleep(STOP_DRAIN_TIMEOUT_MS, undefined, { ref: false })]);
    log(`whisper-server stopping: drained ${pendingPhraseCount} queued phrases in ${Date.now() - startedAt} ms, ${this.queuedPhraseCount} left unrecognized`);
    this.serverProcess?.kill();
    this.serverProcess = undefined;
  }

  private async requestLoggedTranscription(samples: Float32Array, label: string, queuedAt: number): Promise<string> {
    const startedAt = Date.now();
    const timing = `${label} audio=${(samples.length / SAMPLE_RATE).toFixed(1)}s rms=${rootMeanSquare(samples).toFixed(4)} waited=${startedAt - queuedAt}ms queue=${this.queuedPhraseCount}`;
    try {
      const text = await this.requestTranscription(samples);
      // an empty result usually means VAD found no speech; whisper's own output says why
      const details = text ? `text="${text}"` : `text=<empty>; whisper: ${this.serverStderrTail.slice(-300).replace(/\s+/g, ' ')}`;
      log(`phrase ${timing} recognition=${Date.now() - startedAt}ms ${details}`);
      return text;
    } catch (error) {
      log(`phrase ${timing} recognition=${Date.now() - startedAt}ms error=${(error as Error).message}`);
      throw error;
    }
  }

  private async requestTranscription(samples: Float32Array): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(encodeWav(padWithSilence(samples)))], { type: 'audio/wav' }), 'phrase.wav');
    form.append('response_format', 'json');
    form.append('temperature', '0');
    if (this.vocabularyPrompt) form.append('prompt', this.vocabularyPrompt);
    // a bare "fetch failed" hides why; a crashed server closes the socket before its exit event arrives
    const response = await fetch(`${this.serverUrl}/inference`, { method: 'POST', body: form }).catch(async (error: Error) => {
      await sleep(1000);
      const cause = error.cause instanceof Error ? error.cause.message : String(error.cause);
      throw this.serverExitError ?? new Error(`${error.message} (${cause}); whisper-server: ${this.serverStderrTail.slice(-300)}`);
    });
    if (!response.ok) throw new Error(`whisper-server answered ${response.status}: ${await response.text()}`);
    const { text } = (await response.json()) as { text: string };
    // segments come one per line
    return text.replace(/\s+/g, ' ').trim();
  }
}

function padWithSilence(samples: Float32Array): Float32Array {
  if (samples.length >= MIN_TRANSCRIBED_SAMPLES) return samples;
  const padded = new Float32Array(MIN_TRANSCRIBED_SAMPLES);
  padded.set(samples);
  return padded;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no free port'))));
    });
  });
}
