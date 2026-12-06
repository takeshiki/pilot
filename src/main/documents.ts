import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import mammoth from 'mammoth';

export const SUPPORTED_DOCUMENT_EXTENSIONS = ['pdf', 'docx', 'md', 'txt'];

export async function extractDocumentText(filePath: string): Promise<string> {
  const extension = extname(filePath).slice(1).toLowerCase();
  if (extension === 'pdf') return extractPdfText(filePath);
  if (extension === 'docx') return (await mammoth.extractRawText({ path: filePath })).value;
  if (extension === 'md' || extension === 'txt') return readFile(filePath, 'utf8');
  throw new Error(`Формат .${extension} не підтримується, лише ${SUPPORTED_DOCUMENT_EXTENSIONS.join(', ')}`);
}

// whisper reads ~224 tokens of a prompt; Latin terms cost ~2–3 tokens each
const MAX_VOCABULARY_CHARACTERS = 400;
const LATIN_TERM = /[A-Za-z][A-Za-z0-9]*(?:[-.+#/][A-Za-z0-9]+)*[+#]*/g;
const SENTENCE_START_WORDS = new Set(['The', 'And', 'For', 'With', 'This', 'That', 'In', 'On', 'At', 'To', 'Of', 'It', 'We', 'My', 'Our', 'As', 'By', 'An', 'Is', 'Be', 'If', 'Or']);

/**
 * Terms for whisper's prompt, so "ексно ж буст" comes out as XGBoost.
 * shortcut: takes only Latin-script words with a capital, digit or symbol (acronyms, products, names), most frequent first;
 * upgrade to Claude-extracted terms if Cyrillic names start getting garbled.
 */
export function extractVocabularyTerms(documentTexts: readonly string[]): string {
  const termCounts = new Map<string, number>();
  for (const text of documentTexts) {
    for (const [term] of text.matchAll(LATIN_TERM)) {
      const isDistinctive = /[A-Z0-9+#.\-/]/.test(term.slice(1)) || /^[A-Z]/.test(term);
      if (term.length < 2 || !isDistinctive || SENTENCE_START_WORDS.has(term)) continue;
      termCounts.set(term, (termCounts.get(term) ?? 0) + 1);
    }
  }
  const terms: string[] = [];
  let length = 0;
  for (const [term] of [...termCounts].sort((left, right) => right[1] - left[1])) {
    if (length + term.length + 2 > MAX_VOCABULARY_CHARACTERS) break;
    terms.push(term);
    length += term.length + 2;
  }
  return terms.join(', ');
}

async function extractPdfText(filePath: string): Promise<string> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(await readFile(filePath)) });
  const pdfDocument = await loadingTask.promise;
  const pageTexts: string[] = [];
  for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
    const content = await (await pdfDocument.getPage(pageNumber)).getTextContent();
    pageTexts.push(content.items.map((item) => ('str' in item ? item.str : '')).join(' '));
  }
  await loadingTask.destroy();
  return pageTexts.join('\n\n');
}
