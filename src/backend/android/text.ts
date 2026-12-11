/** Text from a device or the ADB server: untrusted, so cleaned before it's shown. */

import { INVISIBLE } from '../../shared/visible';

const HIDDEN = new RegExp(INVISIBLE.source, 'gu');

const MAX_LABEL = 100;

/** Device-supplied text made safe to show: printable, single-line, capped. */
export function cleanText(text: string | undefined, max = MAX_LABEL): string | undefined {
  const cleaned = text
    ?.replace(/[\t\n\r\f\v]/g, ' ')
    // Everything a person doesn't see, as Wirescry decides it everywhere (shared/visible.ts): a
    // device's own name could otherwise hide part of itself or read as something else, with a soft
    // hyphen, a bidi mark (U+061C), a word joiner, variation selectors or tag characters.
    .replace(HIDDEN, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? [...cleaned].slice(0, max).join('') : undefined;
}
