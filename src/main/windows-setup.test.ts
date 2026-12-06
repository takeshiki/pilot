import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { downloadFileIfMissing, findClaudeExecutable, quoteForPowerShell } from './windows-setup.js';

test('findClaudeExecutable prefers ~/.local/bin, then PATH, else undefined', () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-lookup-'));
  const home = join(root, 'home');
  const pathDirectory = join(root, 'bin');
  mkdirSync(pathDirectory, { recursive: true });
  const pathVariable = [join(root, 'missing'), pathDirectory].join(delimiter);

  assert.equal(findClaudeExecutable(home, pathVariable), undefined);
  writeFileSync(join(pathDirectory, 'claude.exe'), '');
  assert.equal(findClaudeExecutable(home, pathVariable), join(pathDirectory, 'claude.exe'));
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  writeFileSync(join(home, '.local', 'bin', 'claude.exe'), '');
  assert.equal(findClaudeExecutable(home, pathVariable), join(home, '.local', 'bin', 'claude.exe'));
});

test('quoteForPowerShell escapes single quotes', () => {
  assert.equal(quoteForPowerShell("C:\\Users\\O'Neil\\claude.exe"), "'C:\\Users\\O''Neil\\claude.exe'");
});

test('downloadFileIfMissing writes the whole file, reports progress and skips an existing file', async () => {
  const body = Buffer.alloc(200_000, 7);
  let requestCount = 0;
  const server = createServer((request, response) => {
    requestCount += 1;
    if (request.url === '/missing') return void response.writeHead(404).end();
    response.writeHead(200, { 'content-length': body.length }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const filePath = join(mkdtempSync(join(tmpdir(), 'model-download-')), 'models', 'model.bin');
  try {
    const bodySha256 = createHash('sha256').update(body).digest('hex');
    const percents: number[] = [];
    await downloadFileIfMissing(`${baseUrl}/model`, filePath, bodySha256, (percent) => percents.push(percent));
    assert.deepEqual(readFileSync(filePath), body);
    assert.equal(existsSync(`${filePath}.part`), false);
    assert.equal(percents.at(-1), 100);

    await downloadFileIfMissing(`${baseUrl}/model`, filePath, bodySha256, () => {});
    assert.equal(requestCount, 1);

    await assert.rejects(downloadFileIfMissing(`${baseUrl}/missing`, `${filePath}.other`, bodySha256, () => {}), /HTTP 404/);
    assert.equal(existsSync(`${filePath}.other`), false);

    const tamperedPath = `${filePath}.tampered`;
    await assert.rejects(downloadFileIfMissing(`${baseUrl}/model`, tamperedPath, '0'.repeat(64), () => {}), /SHA-256/);
    assert.equal(existsSync(tamperedPath), false);
    assert.equal(existsSync(`${tamperedPath}.part`), false);
  } finally {
    server.close();
  }
});
