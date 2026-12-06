import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractVocabularyTerms } from './documents.js';

test('vocabulary keeps tech terms, most frequent first, and skips plain words', () => {
  const vocabulary = extractVocabularyTerms([
    'Досвід з XGBoost і TF-IDF. The model used XGBoost, Node.js and C++ with BERT. we tested logistic regression',
  ]);
  assert.equal(vocabulary, 'XGBoost, TF-IDF, Node.js, C++, BERT');
});

test('vocabulary stays within the whisper prompt budget', () => {
  const manyTerms = Array.from({ length: 200 }, (_, index) => `Term${index}`).join(' ');
  assert.ok(extractVocabularyTerms([manyTerms]).length <= 400);
});
