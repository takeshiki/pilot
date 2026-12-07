import { setTimeout as sleep } from 'node:timers/promises';
import { log } from './app-log.js';
import { SAMPLE_RATE } from './phrase-segmenter.js';

const REALTIME_URL = 'wss://eu2.rt.speechmatics.com/v2';
const TEMPORARY_KEY_URL = 'https://mp.speechmatics.com/v1/api_keys?type=rt';
// the long-lived key stays in main; sockets connect with a short-lived one
const TEMPORARY_KEY_TTL_SECONDS = 60;
// measured on the owner's call: words arrived ~1.6 s after being said (partials ~0.9 s)
const MAX_DELAY_SECONDS = 1;
// same pause as the whisper segmenter used to close a phrase
const END_OF_UTTERANCE_SILENCE_SECONDS = 0.5;
const STOP_TIMEOUT_MS = 10_000;

export interface VocabularyTerm {
  readonly content: string;
  readonly sounds_like?: readonly string[];
}

export interface SpeechmaticsStreamOptions {
  readonly temporaryKey: string;
  readonly language: string;
  readonly vocabulary: readonly VocabularyTerm[];
  /** names the stream in the log, e.g. the speaker */
  readonly label: string;
  readonly onUtterance: (text: string) => void;
  readonly onError: (error: Error) => void;
}

interface RealtimeMessage {
  readonly message: string;
  readonly metadata?: { readonly transcript: string; readonly end_time: number };
  readonly type?: string;
  readonly reason?: string;
}

/** Also checks the key: Speechmatics answers 401 for a wrong one. */
export async function requestTemporaryKey(apiKey: string): Promise<string> {
  const response = await fetch(TEMPORARY_KEY_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: TEMPORARY_KEY_TTL_SECONDS }),
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error(`Speechmatics не прийняв ключ (${response.status}), перевір його`);
  }
  if (!response.ok) throw new Error(`Speechmatics відповів ${response.status}: ${await response.text()}`);
  return ((await response.json()) as { key_value: string }).key_value;
}

/** One live recognition session for one speaker; text comes back sentence by sentence. */
export class SpeechmaticsStream {
  private sentChunkCount = 0;
  private utteranceText = '';
  private utteranceEndSeconds = 0;
  private startedAt = 0;
  private isStopping = false;
  private onFinished?: () => void;

  private constructor(
    private readonly socket: WebSocket,
    private readonly options: SpeechmaticsStreamOptions,
  ) {}

  static open(options: SpeechmaticsStreamOptions): Promise<SpeechmaticsStream> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`${REALTIME_URL}?jwt=${encodeURIComponent(options.temporaryKey)}`);
      const stream = new SpeechmaticsStream(socket, options);
      let isStarted = false;
      socket.onopen = () => socket.send(JSON.stringify(buildStartMessage(options)));
      socket.onmessage = ({ data }) => {
        const message = JSON.parse(String(data)) as RealtimeMessage;
        if (message.message === 'RecognitionStarted') {
          isStarted = true;
          stream.startedAt = Date.now();
          resolve(stream);
        } else if (!isStarted && message.message === 'Error') {
          reject(new Error(`Speechmatics: ${message.type}: ${message.reason}`));
        } else {
          stream.handleMessage(message);
        }
      };
      socket.onclose = ({ code, reason }) => {
        if (!isStarted) reject(new Error(`Speechmatics закрив зʼєднання: ${code} ${reason}`));
        else stream.handleClose(code, reason);
      };
    });
  }

  push(samples: Float32Array): void {
    if (this.socket.readyState !== WebSocket.OPEN || this.isStopping) return;
    const pcm = new Int16Array(samples.length);
    for (let index = 0; index < samples.length; index += 1) {
      pcm[index] = Math.max(-1, Math.min(1, samples[index])) * 0x7fff;
    }
    this.socket.send(pcm.buffer);
    this.sentChunkCount += 1;
  }

  /** Waits for the text of the audio already sent, so the tail of the call reaches the recording. */
  async stop(): Promise<void> {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    this.isStopping = true;
    const finished = new Promise<void>((resolve) => (this.onFinished = resolve));
    this.socket.send(JSON.stringify({ message: 'EndOfStream', last_seq_no: this.sentChunkCount }));
    await Promise.race([finished, sleep(STOP_TIMEOUT_MS, undefined, { ref: false })]);
    this.emitUtterance();
    this.socket.close();
    log(`speechmatics ${this.options.label}: stopped, ${(this.sentChunkCount / 10).toFixed(0)} s of audio sent`);
  }

  private handleMessage(message: RealtimeMessage): void {
    switch (message.message) {
      case 'AddTranscript':
        if (!message.metadata?.transcript) return;
        this.utteranceText += message.metadata.transcript;
        this.utteranceEndSeconds = message.metadata.end_time;
        // a finished sentence is shown right away, without waiting for the pause after a monologue
        if (/[.?!]\s*$/.test(this.utteranceText)) this.emitUtterance();
        return;
      case 'EndOfUtterance':
        this.emitUtterance();
        return;
      case 'EndOfTranscript':
        this.onFinished?.();
        return;
      case 'Error':
        this.options.onError(new Error(`Speechmatics: ${message.type}: ${message.reason}`));
        return;
      case 'Warning':
        log(`speechmatics ${this.options.label} warning: ${message.type}: ${message.reason}`);
        return;
    }
  }

  private handleClose(code: number, reason: string): void {
    this.onFinished?.();
    // shortcut: no reconnect, a dropped connection ends recognition until the call is restarted
    if (!this.isStopping) this.options.onError(new Error(`Speechmatics розірвав зʼєднання: ${code} ${reason}`));
  }

  private emitUtterance(): void {
    const text = this.utteranceText.replace(/\s+([.,?!])/g, '$1').replace(/\s+/g, ' ').trim();
    this.utteranceText = '';
    if (!/[\p{L}\p{N}]/u.test(text)) return;
    const lagSeconds = (Date.now() - this.startedAt) / 1000 - this.utteranceEndSeconds;
    log(`speechmatics ${this.options.label} lag=${lagSeconds.toFixed(2)}s text="${text}"`);
    this.options.onUtterance(text);
  }
}

function buildStartMessage(options: SpeechmaticsStreamOptions): object {
  return {
    message: 'StartRecognition',
    audio_format: { type: 'raw', encoding: 'pcm_s16le', sample_rate: SAMPLE_RATE },
    transcription_config: {
      language: options.language,
      operating_point: 'enhanced',
      max_delay: MAX_DELAY_SECONDS,
      conversation_config: { end_of_utterance_silence_trigger: END_OF_UTTERANCE_SILENCE_SECONDS },
      ...(options.vocabulary.length ? { additional_vocab: options.vocabulary } : {}),
    },
  };
}
