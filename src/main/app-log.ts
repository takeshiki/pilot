import { appendFileSync, existsSync, renameSync, statSync } from 'node:fs';

const MAX_LOG_BYTES = 5 * 1024 * 1024;
let logFilePath: string | undefined;

/** One file for every step of a call, so "nothing is recognized" can be traced on the user's machine. */
export function openLogFile(filePath: string): void {
  // the previous log is kept once, so a long history never grows without bound
  if (existsSync(filePath) && statSync(filePath).size > MAX_LOG_BYTES) renameSync(filePath, `${filePath}.old`);
  logFilePath = filePath;
}

export function getLogFilePath(): string | undefined {
  return logFilePath;
}

export function log(message: string): void {
  const line = `${new Date().toISOString()} ${message}\n`;
  process.stdout.write(line);
  // sync keeps lines in order and on disk if the app crashes right after
  if (logFilePath) appendFileSync(logFilePath, line);
}
