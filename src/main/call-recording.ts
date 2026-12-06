import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { encodePcm16, encodeWavHeader, WAV_HEADER_BYTES } from './wav.js';

export interface RecordedAnswer {
  readonly question: string;
  readonly timestamp: number;
  text: string;
  outcome?: string;
}

interface StreamedWavFile {
  readonly fileDescriptor: number;
  dataByteLength: number;
}

/** Saves one call for later training: a wav per speaker, streamed to disk, plus transcript and hints in Markdown. */
export class CallRecording {
  readonly directory: string;
  private readonly startedAt = new Date();
  private readonly audioFiles: Record<TranscriptSpeaker, StreamedWavFile>;

  constructor(sessionsDirectory: string) {
    this.directory = join(sessionsDirectory, formatForFileName(this.startedAt));
    mkdirSync(this.directory, { recursive: true });
    this.audioFiles = { me: this.openWav('me.wav'), them: this.openWav('them.wav') };
  }

  appendAudio(speaker: TranscriptSpeaker, samples: Float32Array): void {
    const audioFile = this.audioFiles[speaker];
    const pcm = encodePcm16(samples);
    writeSync(audioFile.fileDescriptor, pcm);
    audioFile.dataByteLength += pcm.length;
  }

  finish(transcriptLines: readonly TranscriptLine[], answers: readonly RecordedAnswer[]): void {
    for (const audioFile of Object.values(this.audioFiles)) {
      writeSync(audioFile.fileDescriptor, encodeWavHeader(audioFile.dataByteLength), 0, WAV_HEADER_BYTES, 0);
      closeSync(audioFile.fileDescriptor);
    }
    writeFileSync(join(this.directory, 'transcript.md'), this.renderMarkdown(transcriptLines, answers));
  }

  private openWav(fileName: string): StreamedWavFile {
    const fileDescriptor = openSync(join(this.directory, fileName), 'w');
    // real sizes are written over this header in finish(); after a crash the PCM data is still there
    writeSync(fileDescriptor, encodeWavHeader(0));
    return { fileDescriptor, dataByteLength: 0 };
  }

  private renderMarkdown(transcriptLines: readonly TranscriptLine[], answers: readonly RecordedAnswer[]): string {
    const transcript = [...transcriptLines]
      .sort((left, right) => left.timestamp - right.timestamp)
      .map((line) => `[${this.elapsed(line.timestamp)}] **${line.speaker === 'me' ? 'Я' : 'Вони'}:** ${line.text}`)
      .join('\n\n');
    const hints = answers
      .map((answer) => {
        const outcome = answer.outcome && answer.outcome !== 'completed' ? ` (${answer.outcome})` : '';
        return `### [${this.elapsed(answer.timestamp)}] ${answer.question}${outcome}\n\n${answer.text}`;
      })
      .join('\n\n');
    return `# Дзвінок ${this.startedAt.toLocaleString('uk-UA')}

Аудіо: me.wav (мікрофон), them.wav (системний звук), 16 кГц моно.

## Транскрипт

${transcript || '_порожньо_'}

## Підказки

${hints || '_не було_'}
`;
  }

  private elapsed(timestamp: number): string {
    const totalSeconds = Math.max(0, Math.round((timestamp - this.startedAt.getTime()) / 1000));
    const minutes = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
    return `${minutes}:${String(totalSeconds % 60).padStart(2, '0')}`;
  }
}

function formatForFileName(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}
