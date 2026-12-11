/** Cuts text for showing, never inside what a reader sees as one character. */

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * `text` cut to at most `max` code points, ending only between what a reader sees as whole
 * characters: a flag (two regional indicators), an emoji with its skin tone, a letter with its
 * accents. Counted in code points, as Wirescry's limits on device names are, so a cut name still
 * fits them. Should the first such character alone be over `max` (a letter under hundreds of
 * marks), the text is cut by code points instead, so it's never cut to nothing: only then can a
 * character be split.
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

/**
 * As cutWhole, but keeping the end of `text`: its last `max` code points, whole characters only.
 * Its fallback, when the last character alone is over `max`, can split that character too.
 */
export function cutWholeEnd(text: string, max: number): string {
  if ([...text].length <= max) return text;
  const pieces = [...graphemes.segment(text)].map(({ segment }) => segment);
  let out = '';
  let count = 0;
  for (let i = pieces.length - 1; i >= 0; i--) {
    const size = [...pieces[i]!].length;
    if (count + size > max) break;
    out = pieces[i]! + out;
    count += size;
  }
  return out || (max > 0 ? [...text].slice(-max).join('') : '');
}
