export const SAMPLE_RATE = 16000;

const WINDOW_SAMPLES = 480; // 30 ms
const PRE_ROLL_WINDOWS = 10; // 300 ms kept before speech starts, so the first syllable is not cut
const END_SILENCE_WINDOWS = 27; // ~800 ms of silence closes a phrase: shorter cut words apart and whisper lost their context
const MIN_SPEECH_WINDOWS = 8; // ~250 ms of speech, shorter blips are dropped
export const MAX_PHRASE_SECONDS = 5;
const MAX_PHRASE_WINDOWS = Math.ceil((SAMPLE_RATE * MAX_PHRASE_SECONDS) / WINDOW_SAMPLES); // long monologues are cut so text shows up while the speaker is still talking
// shortcut: fixed RMS threshold, switch to a VAD model (silero) if a noisy mic keeps phrases open
export const SPEECH_RMS_THRESHOLD = 0.01;

interface AudioWindow {
  readonly samples: Float32Array;
  readonly isSpeech: boolean;
}

export class PhraseSegmenter {
  private pendingSamples = new Float32Array(0);
  private preRollWindows: AudioWindow[] = [];
  private phraseWindows: AudioWindow[] = [];
  private silenceRunWindows = 0;

  constructor(private readonly onPhrase: (samples: Float32Array) => void) {}

  push(samples: Float32Array): void {
    const combined = new Float32Array(this.pendingSamples.length + samples.length);
    combined.set(this.pendingSamples);
    combined.set(samples, this.pendingSamples.length);

    let offset = 0;
    for (; offset + WINDOW_SAMPLES <= combined.length; offset += WINDOW_SAMPLES) {
      const windowSamples = combined.slice(offset, offset + WINDOW_SAMPLES);
      this.processWindow({ samples: windowSamples, isSpeech: rootMeanSquare(windowSamples) >= SPEECH_RMS_THRESHOLD });
    }
    this.pendingSamples = combined.slice(offset);
  }

  flush(): void {
    this.emitPhrase(this.phraseWindows.length);
    this.pendingSamples = new Float32Array(0);
    this.preRollWindows = [];
  }

  private processWindow(window: AudioWindow): void {
    if (this.phraseWindows.length === 0) {
      if (!window.isSpeech) {
        this.preRollWindows.push(window);
        if (this.preRollWindows.length > PRE_ROLL_WINDOWS) this.preRollWindows.shift();
        return;
      }
      this.phraseWindows = this.preRollWindows;
      this.preRollWindows = [];
    }

    this.phraseWindows.push(window);
    this.silenceRunWindows = window.isSpeech ? 0 : this.silenceRunWindows + 1;

    if (this.silenceRunWindows >= END_SILENCE_WINDOWS) this.emitPhrase(this.phraseWindows.length);
    else if (this.phraseWindows.length >= MAX_PHRASE_WINDOWS) this.emitPhrase(this.findSplitWindowCount());
  }

  // Cuts in the middle of the longest pause of the second half, so a word is not cut in two.
  private findSplitWindowCount(): number {
    let bestRunStart = -1;
    let bestRunLength = 0;
    let runStart = -1;
    for (let index = Math.floor(this.phraseWindows.length / 2); index < this.phraseWindows.length; index += 1) {
      if (this.phraseWindows[index].isSpeech) {
        runStart = -1;
        continue;
      }
      if (runStart === -1) runStart = index;
      const runLength = index - runStart + 1;
      if (runLength >= bestRunLength) {
        bestRunStart = runStart;
        bestRunLength = runLength;
      }
    }
    return bestRunStart === -1 ? this.phraseWindows.length : bestRunStart + Math.ceil(bestRunLength / 2);
  }

  private emitPhrase(windowCount: number): void {
    const emittedWindows = this.phraseWindows.slice(0, windowCount);
    this.phraseWindows = this.phraseWindows.slice(windowCount);
    this.silenceRunWindows = 0;
    for (let index = this.phraseWindows.length - 1; index >= 0 && !this.phraseWindows[index].isSpeech; index -= 1) {
      this.silenceRunWindows += 1;
    }

    if (emittedWindows.filter((window) => window.isSpeech).length < MIN_SPEECH_WINDOWS) return;
    const phrase = new Float32Array(emittedWindows.length * WINDOW_SAMPLES);
    emittedWindows.forEach((window, index) => phrase.set(window.samples, index * WINDOW_SAMPLES));
    this.onPhrase(phrase);
  }
}

export function rootMeanSquare(samples: Float32Array): number {
  let sumOfSquares = 0;
  for (const sample of samples) sumOfSquares += sample * sample;
  return Math.sqrt(sumOfSquares / samples.length);
}
