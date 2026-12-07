// Contract between the main process and the window, exposed by the preload script as `window.copilot`.

type TranscriptSpeaker = 'me' | 'them';

interface TranscriptLine {
  readonly speaker: TranscriptSpeaker;
  readonly text: string;
  readonly timestamp: number;
}

interface DocumentSummary {
  readonly path: string;
  readonly name: string;
  readonly characterCount: number;
}

type CopilotEvent =
  | { readonly type: 'call-state'; readonly isActive: boolean }
  | { readonly type: 'status'; readonly message: string; readonly isError: boolean }
  | { readonly type: 'transcript-line'; readonly line: TranscriptLine }
  | { readonly type: 'answer-start'; readonly answerId: number; readonly question: string }
  | { readonly type: 'answer-delta'; readonly answerId: number; readonly text: string }
  | {
      readonly type: 'answer-done';
      readonly answerId: number;
      readonly outcome: 'completed' | 'cancelled' | 'failed';
      readonly errorText?: string;
    }
  | { readonly type: 'documents'; readonly documents: DocumentSummary[] };

interface CopilotApi {
  startCall(): Promise<void>;
  stopCall(): Promise<void>;
  ask(customQuestion?: string): void;
  cancelAnswer(): void;
  setAutoHints(isEnabled: boolean): void;
  hideWindow(): void;
  /** Ends the call (saving its recording) and closes the app. */
  quitApp(): void;
  /** Visible cards in window coordinates: outside them clicks pass through to other apps. */
  setPanelRects(rects: PanelRect[]): void;
  /** Without paths a file dialog is opened. */
  addDocuments(paths?: string[]): Promise<void>;
  /** Pasted text becomes a document named after its first line. */
  addDocumentText(text: string): Promise<void>;
  removeDocument(path: string): void;
  sendAudioFrames(speaker: TranscriptSpeaker, samples: Float32Array): void;
  /** Writes a line to the app log file (pilot.log) */
  log(message: string): void;
  hasSpeechmaticsKey(): Promise<boolean>;
  /** Checks the key with Speechmatics before saving; an empty key removes the saved one (calls go back to whisper). */
  saveSpeechmaticsKey(apiKey: string): Promise<void>;
  getPathForFile(file: File): string;
  onEvent(listener: (event: CopilotEvent) => void): void;
}

interface Window {
  readonly copilot: CopilotApi;
}

interface PanelRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
