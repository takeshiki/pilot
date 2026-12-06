import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const CLAUDE_INSTALL_COMMAND = 'irm https://claude.ai/install.ps1 | iex';

/** Writes to `<path>.part` and renames only a complete file with the expected hash, so a bad download is retried next time. */
export async function downloadFileIfMissing(
  url: string,
  filePath: string,
  expectedSha256: string,
  reportPercent: (percent: number) => void,
): Promise<void> {
  if (existsSync(filePath)) return;
  mkdirSync(dirname(filePath), { recursive: true });
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`Не вдалося завантажити ${url}: HTTP ${response.status}`);

  const totalBytes = Number(response.headers.get('content-length'));
  let receivedBytes = 0;
  let reportedPercent = -1;
  const hash = createHash('sha256');
  const partPath = `${filePath}.part`;
  await pipeline(
    Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>),
    async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        receivedBytes += chunk.length;
        hash.update(chunk);
        const percent = totalBytes ? Math.floor((receivedBytes * 100) / totalBytes) : 0;
        if (percent !== reportedPercent) reportPercent((reportedPercent = percent));
        yield chunk;
      }
    },
    createWriteStream(partPath),
  );
  if (totalBytes && receivedBytes !== totalBytes) {
    throw new Error(`Завантаження ${url} обірвалось: ${receivedBytes} з ${totalBytes} байт`);
  }
  const actualSha256 = hash.digest('hex');
  if (actualSha256 !== expectedSha256) {
    rmSync(partPath);
    throw new Error(`Файл ${url} не збігся з очікуваним SHA-256: ${actualSha256}`);
  }
  renameSync(partPath, filePath);
}

/** The native installer puts claude.exe in ~/.local/bin, which a just-installed PATH may not have yet. */
export function findClaudeExecutable(homeDirectory: string, pathVariable: string): string | undefined {
  const candidates = [
    join(homeDirectory, '.local', 'bin', 'claude.exe'),
    ...pathVariable.split(delimiter).filter(Boolean).map((directory) => join(directory, 'claude.exe')),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

export function quoteForPowerShell(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** A visible window for what needs the person: installing Claude Code and logging in. */
export function openPowerShellWindow(command: string): void {
  // detached gives the child its own console window on Windows
  spawn('powershell.exe', ['-NoExit', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    detached: true,
    stdio: 'ignore',
  }).unref();
}
