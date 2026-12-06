import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const claude = spawn(
  'claude',
  ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose',
    '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--model', 'haiku'],
  { cwd: mkdtempSync(join(tmpdir(), 'claude-interrupt-')), stdio: ['pipe', 'pipe', 'inherit'] },
);
const send = (message) => claude.stdin.write(JSON.stringify(message) + '\n');
const ask = (text) => send({ type: 'user', message: { role: 'user', content: text } });

let phase = 'long';
let sentAt = performance.now();
let interruptSent = false;
createInterface({ input: claude.stdout }).on('line', (line) => {
  const message = JSON.parse(line);
  const elapsed = Math.round(performance.now() - sentAt);
  if (message.type === 'control_response') console.log(`control_response after ${elapsed} ms:`, JSON.stringify(message.response));
  if (phase === 'long' && !interruptSent && message.type === 'stream_event' && message.event.delta?.type === 'text_delta') {
    interruptSent = true;
    console.log(`first token after ${elapsed} ms, sending interrupt`);
    send({ type: 'control_request', request_id: 'interrupt-1', request: { subtype: 'interrupt' } });
  }
  if (message.type === 'result') {
    console.log(`[${phase}] result after ${elapsed} ms subtype=${message.subtype} chars=${(message.result ?? '').length}`);
    if (phase === 'long') {
      phase = 'next';
      sentAt = performance.now();
      ask('Reply with exactly: ready');
    } else {
      console.log(`  text: ${message.result}`);
      claude.stdin.end();
    }
  }
});
ask('Write a detailed 1500-word essay about the history of message queues.');
