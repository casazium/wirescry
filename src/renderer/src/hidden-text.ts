/**
 * Characters a person doesn't see (INVISIBLE: soft hyphens, zero-width characters, bidi controls,
 * C1 controls, tag characters…) named, so captured text can't hide part of itself or make itself
 * read as something else. For display only: the data keeps every character, so Copy as curl, Edit
 * and resend, and HAR export send exactly what was captured. hidden-marks.tsx shows them as marks.
 */
import { INVISIBLE } from '../../shared/visible';

/**
 * INVISIBLE, less what ordinary text has: a carriage return before a line feed (a form's line
 * breaks are CRLF), and an emoji's own joins: U+FE0F after an emoji ("\u2764\uFE0F") or in a
 * keycap ("1\uFE0F\u20E3"), and U+200D between two (families, professions). Elsewhere those are
 * still marked.
 */
const MARKED = new RegExp(
  '(?!\\r\\n)' +
    '(?!(?<=\\p{Extended_Pictographic})\\uFE0F)' +
    '(?!(?<=[0-9#*])\\uFE0F(?=\\u20E3))' +
    '(?!(?<=\\p{Extended_Pictographic}(?:\\uFE0F|[\\u{1F3FB}-\\u{1F3FF}])?)\\u200D(?=\\p{Extended_Pictographic}))' +
    `(?:${INVISIBLE.source})`,
  'gu',
);

/** A character's code point as Unicode writes it: U+00AD, U+E0041. */
export function codePointName(char: string): string {
  return `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
}

/** `text` in pieces: plain text, and the name of each hidden character in it. */
export function hiddenParts(text: string): ({ text: string } | { hidden: string; at: number })[] {
  const parts: ({ text: string } | { hidden: string; at: number })[] = [];
  let last = 0;
  // matchAll copies the regex, so it never shares where it stopped with another call.
  for (const match of text.matchAll(MARKED)) {
    if (match.index > last) parts.push({ text: text.slice(last, match.index) });
    parts.push({ hidden: codePointName(match[0]), at: match.index });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

/** Whether the character at `at` in `text` is marked there: some hidden ones are left alone in context. */
function markedAt(text: string, at: number): boolean {
  // Enough on each side for MARKED's look-arounds: an emoji, a skin tone or U+FE0F, then the
  // character, then what follows it.
  const from = Math.max(0, at - 6);
  return hiddenParts(text.slice(from, at + 4)).some((part) => 'hidden' in part && part.at === at - from);
}

/**
 * The first `max` UTF-16 units of `text`, or a little less, so the cut doesn't make a mark the
 * whole text hasn't: never half of a character past U+FFFF (a lone half is a hidden character of
 * its own), and never ending in a character the marks leave alone only for what follows it (the CR
 * of a CRLF, the U+200D between two emoji, a keycap's U+FE0F).
 */
export function previewOf(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  // Back past a character the cut would mark, though the whole text doesn't: a CR before an LF,
  // a U+200D between two emoji, a keycap's U+FE0F.
  while (end > 0 && markedAt(text.slice(0, end), end - 1) && !markedAt(text, end - 1)) end--;
  return text.slice(0, end);
}

/** `text` with each hidden character as [U+XXXX]: for titles and other places that are text only. */
export function plainMarked(text: string): string;
export function plainMarked(text: string | undefined): string | undefined;
export function plainMarked(text: string | undefined): string | undefined {
  return text?.replace(MARKED, (char) => `[${codePointName(char)}]`);
}
