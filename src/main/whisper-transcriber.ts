import { spawn, type ChildProcess } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { availableParallelism } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { SAMPLE_RATE } from './phrase-segmenter.js';
import { encodeWav } from './wav.js';

const SERVER_READY_TIMEOUT_MS = 60_000;
// phrases still queued at stop are finished so the tail of the call reaches the recording
const STOP_DRAIN_TIMEOUT_MS = 20_000;
// whisper.cpp returns no text for input shorter than 1 s, so short replies ("Так.") are padded with silence
const MIN_TRANSCRIBED_SAMPLES = Math.round(SAMPLE_RATE * 1.1);

export interface WhisperTranscriberOptions {
  readonly serverPath: string;
  readonly modelPath: string;
  readonly language: string;
  /** Silero VAD model: whisper skips non-speech instead of inventing "Дякую." on silence */
  readonly vadModelPath: string;
  /** One line per phrase: audio length, recognition time, queue depth */
  readonly logPath: string;
}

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
        ...['--host', '127.0.0.1', '--port', String(port)],
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    this.serverProcess = serverProcess;

    serverProcess.stderr?.on('data', (chunk: Buffer) => {
      this.serverStderrTail = (this.serverStderrTail + chunk.toString()).slice(-2000);
    });
    serverProcess.on('error', (error) => (this.serverExitError = error));
    serverProcess.on(
      'exit',
      (code) => (this.serverExitError ??= new Error(`whisper-server exited with code ${code}: ${this.serverStderrTail.slice(-500)}`)),
    );

    const deadline = Date.now() + SERVER_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.serverExitError) throw this.serverExitError;
      try {
        if ((await fetch(this.serverUrl)).ok) return;
      } catch {
        // the server listens only after the model is loaded
      }
      await sleep(200);
    }
    await this.stop();
    throw new Error(`whisper-server was not ready after ${SERVER_READY_TIMEOUT_MS} ms: ${this.serverStderrTail}`);
  }

  transcribe(samples: Float32Array): Promise<string> {
    // one request at a time keeps phrases in speaking order
    this.queuedPhraseCount += 1;
    const transcription = this.requestQueue
      .then(() => this.requestLoggedTranscription(samples))
      .finally(() => (this.queuedPhraseCount -= 1));
    this.requestQueue = transcription.catch(() => undefined);
    return transcription;
  }

  async stop(): Promise<void> {
    await Promise.race([this.requestQueue, sleep(STOP_DRAIN_TIMEOUT_MS, undefined, { ref: false })]);
    this.serverProcess?.kill();
    this.serverProcess = undefined;
  }

  private async requestLoggedTranscription(samples: Float32Array): Promise<string> {
    const startedAt = Date.now();
    const queueDepth = this.queuedPhraseCount;
    try {
      return await this.requestTranscription(samples);
    } finally {
      const line = `${new Date().toISOString()} audio=${(samples.length / SAMPLE_RATE).toFixed(1)}s recognition=${Date.now() - startedAt}ms queue=${queueDepth}\n`;
      appendFile(this.options.logPath, line).catch(console.error);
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
