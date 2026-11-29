const HAS_EMOJI = /(?:\p{Regional_Indicator}{2}|\p{Emoji_Presentation}|\p{Extended_Pictographic}️)/u;
const ASKS_FOR_EMOJI = /emoji|อีโมจิ|อิโมจิ/i;

function formalSentence(text: string): boolean {
  return /^\p{Lu}/u.test(text) && (text.endsWith(".") || (/\.\s+\p{Lu}/u.test(text) && /[.!?]$/.test(text)));
}

export function styleReminder(personTexts: readonly string[]): string {
  const recentSentences = personTexts
    .map((text) => text.trim())
    .filter((text) => text.split(/\s+/).length >= 3)
    .slice(-6);
  const formal = recentSentences.filter(formalSentence).length;
  const casing =
    formal >= 4 && formal >= recentSentences.length - 1
      ? "they've been writing in full, formal sentences, so write with normal capitals now."
      : "text back in lowercase like a friend, keeping capitals in names and places.";
  const emoji = personTexts.some((text) => HAS_EMOJI.test(text) || ASKS_FOR_EMOJI.test(text))
    ? "emoji are fine, sparingly."
    : "they haven't used emoji, so use none unless they ask for one.";
  return `${casing} ${emoji}`;
}
