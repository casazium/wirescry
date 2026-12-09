/**
 * Characters a person doesn't see (INVISIBLE: soft hyphens, zero-width characters, bidi controls,
 * C1 controls, tag characters…) named, so captured text can't hide part of itself or make itself
 * read as something else. For display only: the data keeps every character, so Copy as curl, Edit
 * and resend, and HAR export send exactly what was captured. hidden-marks.tsx shows them as marks.
 */
import { INVISIBLE } from '../../shared/visible';

export const INVISIBLE_ALL = new RegExp(INVISIBLE.source, 'gu');

/** A character's code point as Unicode writes it: U+00AD, U+E0041. */
export function codePointName(char: string): string {
  return `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
}

/** `text` with each hidden character as [U+XXXX]: for titles and other places that are text only. */
export function plainMarked(text: string): string;
export function plainMarked(text: string | undefined): string | undefined;
export function plainMarked(text: string | undefined): string | undefined {
  return text?.replace(INVISIBLE_ALL, (char) => `[${codePointName(char)}]`);
}
