import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';

export type AnswerOutcome = 'completed' | 'cancelled' | 'failed';

interface PendingAnswer {
  readonly answerId: number;
  readonly isWarmUp: boolean;
  isCancelled: boolean;
}

interface ClaudeSessionEvents {
  delta: [answerId: number, text: string];
  done: [answerId: number, outcome: AnswerOutcome, errorText?: string];
  crashed: [errorText: string];
}

export interface ClaudeSessionOptions {
  readonly claudePath: string;
  readonly model: string;
  readonly systemPromptPath: string;
  readonly workingDirectory: string;
}

// One long-lived headless `claude` process per call: no start-up cost per question.
export class ClaudeSession extends EventEmitter<ClaudeSessionEvents> {
  private claudeProcess?: ChildProcessWithoutNullStreams;
  // `result` messages arrive in the order user messages were sent, so the head is always the running answer
  private pendingAnswers: PendingAnswer[] = [];
  private nextAnswerId = 1;

  constructor(private readonly options: ClaudeSessionOptions) {
    super();
  }

  start(): void {
    const claudeProcess = spawn(
      this.options.claudePath,
      [
        '-p',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--include-partial-messages',
        '--verbose',
        '--system-prompt-file', this.options.systemPromptPath,
        '--tools', '',
        '--strict-mcp-config',
        '--setting-sources', '',
        '--model', this.options.model,
      ],
      { cwd: this.options.workingDirectory, windowsHide: true },
    );
    this.claudeProcess = claudeProcess;

    let stderrTail = '';
    claudeProcess.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });
    createInterface({ input: claudeProcess.stdout }).on('line', (line) => this.handleOutputLine(line));
    const handleUnexpectedEnd = (errorText: string) => {
      if (this.claudeProcess !== claudeProcess) return;
      this.claudeProcess = undefined;
      this.failPendingAnswers(errorText);
      this.emit('crashed', errorText);
    };
    claudeProcess.on('error', (error) => handleUnexpectedEnd(`claude failed to start: ${error.message}`));
    claudeProcess.on('exit', (code) => handleUnexpectedEnd(`claude exited with code ${code}: ${stderrTail}`));

    // the first request of a fresh process is the slowest, so it is spent here instead of on the first real question
    this.sendUserMessage('Відповідай одним словом: готово', true);
  }

  /** Queued after the running answer: hints are a chat, so an earlier one is finished, not cut off. */
  ask(prompt: string): number {
    return this.sendUserMessage(prompt, false);
  }

  cancelCurrentAnswer(): void {
    const activeAnswers = this.pendingAnswers.filter((pendingAnswer) => !pendingAnswer.isCancelled);
    if (activeAnswers.length === 0) return;
    for (const activeAnswer of activeAnswers) {
      activeAnswer.isCancelled = true;
      if (!activeAnswer.isWarmUp) this.emit('done', activeAnswer.answerId, 'cancelled');
    }
    this.writeMessage({ type: 'control_request', request_id: `interrupt-${Date.now()}`, request: { subtype: 'interrupt' } });
  }

  stop(): void {
    const claudeProcess = this.claudeProcess;
    this.claudeProcess = undefined;
    this.failPendingAnswers('session stopped');
    claudeProcess?.stdin.end();
    claudeProcess?.kill();
  }

  private sendUserMessage(text: string, isWarmUp: boolean): number {
    if (!this.claudeProcess) throw new Error('Claude session is not running');
    const answerId = this.nextAnswerId++;
    this.pendingAnswers.push({ answerId, isWarmUp, isCancelled: false });
    this.writeMessage({ type: 'user', message: { role: 'user', content: text } });
    return answerId;
  }

  private writeMessage(message: object): void {
    this.claudeProcess?.stdin.write(JSON.stringify(message) + '\n');
  }

  private handleOutputLine(line: string): void {
    const message = JSON.parse(line);
    const runningAnswer = this.pendingAnswers[0];
    if (!runningAnswer) return;
    const isVisible = !runningAnswer.isCancelled && !runningAnswer.isWarmUp;

    if (
      isVisible &&
      message.type === 'stream_event' &&
      message.event?.type === 'content_block_delta' &&
      message.event.delta?.type === 'text_delta'
    ) {
      this.emit('delta', runningAnswer.answerId, message.event.delta.text);
    }

    if (message.type === 'result') {
      this.pendingAnswers.shift();
      if (isVisible) {
        if (message.is_error) this.emit('done', runningAnswer.answerId, 'failed', String(message.result ?? message.subtype));
        else this.emit('done', runningAnswer.answerId, 'completed');
      }
    }
  }

  private failPendingAnswers(errorText: string): void {
    for (const pendingAnswer of this.pendingAnswers) {
      if (!pendingAnswer.isCancelled && !pendingAnswer.isWarmUp) this.emit('done', pendingAnswer.answerId, 'failed', errorText);
    }
    this.pendingAnswers = [];
  }
}
