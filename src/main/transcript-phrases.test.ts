import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isQuestion, isWhisperHallucination } from './transcript-phrases.js';

test('questions from the recorded interview are recognised', () => {
  for (const phrase of [
    'А які моделі пробували?',
    'Розкажіть весь пайплайн, від того, що у вас є набір даних',
    'Чи пам\'ятаєте вигляд лос-функції логістичної регресії',
    'Як ви оцінили модель',
    'Можливо, можете навести приклад, де ТІФ-АйДІФ більш... Наведіть приклад',
  ]) {
    assert.ok(isQuestion(phrase), phrase);
  }
});

test('statements are not questions', () => {
  for (const phrase of [
    'Дані поділялися на два класи, чи є дублікатом, чи ні.',
    'Також аналізувала розподіл довжин цих текстів.',
    'Це була кастомна нейронна мережа.',
    'Чимало даних було розмічено вручну.',
  ]) {
    assert.ok(!isQuestion(phrase), phrase);
  }
});

test('known whisper phantoms are dropped, real speech is kept', () => {
  for (const phrase of ['Дякую.', 'Дякую!', 'Практикуємо за перегляд!', 'Дякую за перегляд', '[музика]']) {
    assert.ok(isWhisperHallucination(phrase), phrase);
  }
  for (const phrase of ['Дякую, що приєдналися.', 'Ви зробили TF-IDF векторизацію']) {
    assert.ok(!isWhisperHallucination(phrase), phrase);
  }
});
