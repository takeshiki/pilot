import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const model = process.argv[2] ?? 'haiku';
const systemPrompt =
  'You are a live call assistant. Answer in the language of the question. First line: the answer in one sentence. Then at most 3 short bullets.';
const questions = [
  'Warm-up. Reply with: ok',
  'They asked: what is the difference between a queue and a topic in RabbitMQ?',
  'Вони запитали: чим відрізняється optimistic lock від pessimistic lock?',
  'They asked: how would you roll out a breaking database change with zero downtime?',
];

const spawnedAt = performance.now();
const claude = spawn(
  'claude',
  [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--verbose',
    '--system-prompt', systemPrompt,
    '--tools', '',
    '--strict-mcp-config',
    '--setting-sources', '',
    '--model', model,
  ],
  { cwd: mkdtempSync(join(tmpdir(), 'claude-latency-')), stdio: ['pipe', 'pipe', 'inherit'] },
);

const measurements = [];
let questionIndex = -1;
let sentAt = 0;
let firstTokenMs = null;

function sendNextQuestion() {
  questionIndex += 1;
  if (questionIndex === questions.length) {
    claude.stdin.end();
    return;
  }
  firstTokenMs = null;
  sentAt = performance.now();
  claude.stdin.write(
    JSON.stringify({ type: 'user', message: { role: 'user', content: questions[questionIndex] } }) + '\n',
  );
}

createInterface({ input: claude.stdout }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.type === 'system' && message.subtype === 'init') {
    console.log(`init after ${Math.round(performance.now() - spawnedAt)} ms, model ${message.model}`);
  }
  if (
    firstTokenMs === null &&
    message.type === 'stream_event' &&
    message.event.type === 'content_block_delta' &&
    message.event.delta.type === 'text_delta'
  ) {
    firstTokenMs = Math.round(performance.now() - sentAt);
  }
  if (message.type === 'result') {
    measurements.push({
      question: questions[questionIndex].slice(0, 40),
      firstTokenMs,
      totalMs: Math.round(performance.now() - sentAt),
      answerChars: (message.result ?? '').length,
      isError: message.is_error,
    });
    sendNextQuestion();
  }
});

claude.on('close', (exitCode) => {
  console.table(measurements);
  const failed = measurements.length !== questions.length || measurements.some((m) => m.isError || m.firstTokenMs === null);
  process.exit(failed || exitCode !== 0 ? 1 : 0);
});

sendNextQuestion();
