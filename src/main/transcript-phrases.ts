// whisper learned these from YouTube subtitles and emits them on noise, music and pauses
const WHISPER_HALLUCINATIONS = [
  /^дякую[.!]*$/iu,
  /за перегляд/iu,
  /підпис(уйтес|ка|атися)/iu,
  /субтитр/iu,
  /продовження (слідує|буде)/iu,
  /^[[(].*[\])]$/u, // "[музика]", "(тиша)"
];

const QUESTION_STARTS = /^(а |і |ну |то )?(як|чому|що|який|яка|яке|які|якого|якої|яким|де|коли|скільки|навіщо|нащо|хто|чи|звідки|куди)(?!\p{L})/iu;
const REQUESTS = /(?<!\p{L})(розкажіть|розкажи|поясніть|поясни|опишіть|опиши|наведіть|наведи|порівняйте|порівняй|назвіть|назви|уявіть|уяви)(?!\p{L})/iu;

export function isWhisperHallucination(text: string): boolean {
  return WHISPER_HALLUCINATIONS.some((pattern) => pattern.test(text.trim()));
}

/** A phrase that asks something: "?", a question word at the start or a request like "розкажіть". */
export function isQuestion(text: string): boolean {
  const trimmedText = text.trim();
  return trimmedText.includes('?') || QUESTION_STARTS.test(trimmedText) || REQUESTS.test(trimmedText);
}
