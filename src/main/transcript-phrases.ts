// whisper learned these from YouTube subtitles and emits them on noise, music and pauses
const WHISPER_HALLUCINATIONS = [
  /^дякую[.!]*$/iu,
  /за перегляд/iu,
  /підпис(уйтес|ка|атися)/iu,
  /субтитр/iu,
  /продовження (слідує|буде)/iu,
  /^[[(].*[\])]$/u, // "[музика]", "(тиша)"
];

export function isWhisperHallucination(text: string): boolean {
  return WHISPER_HALLUCINATIONS.some((pattern) => pattern.test(text.trim()));
}
