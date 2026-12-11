/** Cuts text for showing, never inside what a reader sees as one character. */

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * `text` cut to at most `max` code points, ending only between what a reader sees as whole
 * characters: a flag (two regional indicators), an emoji with its skin tone, a letter with its
 * accents. Counted in code points, as Wirescry's limits on device names are, so a cut name still
 * fits them. A single character over `max` on its own (a letter under hundreds of marks) is cut
 * anyway, so text is never cut to nothing.
 */
export function cutWhole(text: string, max: number): string {
  if ([...text].length <= max) return text;
  let out = '';
  let count = 0;
  for (const { segment } of graphemes.segment(text)) {
    const size = [...segment].length;
    if (count + size > max) break;
    out += segment;
    count += size;
  }
  return out || [...text].slice(0, max).join('');
}
