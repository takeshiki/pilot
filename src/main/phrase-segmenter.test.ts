import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PhraseSegmenter, SAMPLE_RATE } from './phrase-segmenter.js';

function silence(seconds: number): Float32Array {
  return new Float32Array(Math.round(seconds * SAMPLE_RATE));
}

function tone(seconds: number): Float32Array {
  const samples = new Float32Array(Math.round(seconds * SAMPLE_RATE));
  for (let index = 0; index < samples.length; index += 1) samples[index] = 0.1 * Math.sin(index / 5);
  return samples;
}

function segment(...chunks: Float32Array[]): Float32Array[] {
  const phrases: Float32Array[] = [];
  const segmenter = new PhraseSegmenter((phrase) => phrases.push(phrase));
  for (const chunk of chunks) {
    // feed in 100 ms frames, like the renderer does
    for (let offset = 0; offset < chunk.length; offset += 1600) segmenter.push(chunk.slice(offset, offset + 1600));
  }
  segmenter.flush();
  return phrases;
}

test('speech between pauses becomes one phrase with pre-roll and trailing silence', () => {
  const phrases = segment(silence(0.5), tone(1), silence(1));
  assert.equal(phrases.length, 1);
  const seconds = phrases[0].length / SAMPLE_RATE;
  assert.ok(seconds >= 1.7 && seconds <= 2.4, `phrase length ${seconds}s`);
});

test('a pause closes a phrase so two utterances give two phrases', () => {
  assert.equal(segment(tone(1), silence(1), tone(1), silence(1)).length, 2);
});

test('a short pause inside speech does not split the phrase', () => {
  assert.equal(segment(tone(1), silence(0.2), tone(1), silence(0.6)).length, 1);
});

test('a short blip is dropped', () => {
  assert.equal(segment(silence(0.5), tone(0.1), silence(0.6)).length, 0);
});

test('a long phrase is cut inside its pause, not in the middle of speech', () => {
  const phrases = segment(tone(3.5), silence(0.2), tone(3), silence(1));
  assert.equal(phrases.length, 2);
  const firstPhraseSeconds = phrases[0].length / SAMPLE_RATE;
  assert.ok(firstPhraseSeconds >= 3.5 && firstPhraseSeconds <= 3.75, `first phrase ${firstPhraseSeconds}s`);
});

test('a long monologue without pauses is cut at 5 s', () => {
  const phrases = segment(tone(12));
  assert.deepEqual(
    phrases.map((phrase) => Math.round(phrase.length / SAMPLE_RATE)),
    [5, 5, 2],
  );
});
