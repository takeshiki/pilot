import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CallRecording } from './call-recording.js';

test('a finished recording has valid wav sizes and the transcript with hints', () => {
  const sessionsDirectory = mkdtempSync(join(tmpdir(), 'open-copilot-'));
  try {
    const recording = new CallRecording(sessionsDirectory);
    recording.appendAudio('them', new Float32Array(1600).fill(0.5));
    recording.appendAudio('them', new Float32Array(1600).fill(-0.5));
    const now = Date.now();
    recording.finish(
      [{ speaker: 'them', text: 'Що таке інтеграл?', timestamp: now }],
      [{ question: 'Підказка до останніх реплік', timestamp: now, text: 'Площа під кривою.', outcome: 'completed' }],
    );

    const them = readFileSync(join(recording.directory, 'them.wav'));
    assert.equal(them.length, 44 + 3200 * 2);
    assert.equal(them.readUInt32LE(4), 36 + 3200 * 2);
    assert.equal(them.readUInt32LE(40), 3200 * 2);
    assert.equal(them.readInt16LE(44), Math.round(0.5 * 0x7fff));
    assert.equal(readFileSync(join(recording.directory, 'me.wav')).readUInt32LE(40), 0);

    const transcript = readFileSync(join(recording.directory, 'transcript.md'), 'utf8');
    assert.match(transcript, /\[00:00\] \*\*Вони:\*\* Що таке інтеграл\?/);
    assert.match(transcript, /### \[00:00\] Підказка до останніх реплік\n\nПлоща під кривою\./);
  } finally {
    rmSync(sessionsDirectory, { recursive: true, force: true });
  }
});
