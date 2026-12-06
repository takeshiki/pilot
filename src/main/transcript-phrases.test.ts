import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isWhisperHallucination } from './transcript-phrases.js';

test('known whisper phantoms are dropped, real speech is kept', () => {
  for (const phrase of ['Дякую.', 'Дякую!', 'Практикуємо за перегляд!', 'Дякую за перегляд', '[музика]']) {
    assert.ok(isWhisperHallucination(phrase), phrase);
  }
  for (const phrase of ['Дякую, що приєдналися.', 'Ви зробили TF-IDF векторизацію']) {
    assert.ok(!isWhisperHallucination(phrase), phrase);
  }
});
