/** Text from a device or the ADB server: untrusted, so cleaned before it's shown. */

import { INVISIBLE } from '../../shared/visible';

const HIDDEN = new RegExp(INVISIBLE.source, 'gu');

const MAX_LABEL = 100;

/** Device-supplied text made safe to show: printable, single-line, capped. */
export function cleanText(text: string | undefined, max = MAX_LABEL): string | undefined {
  const cleaned = text
    ?.replace(/[\t\n\r\f\v]/g, ' ')
    // Everything a person doesn't see, as Wirescry decides it everywhere (shared/visible.ts), so
    // a device's own name can't hide part of itself or read as something else. Before the cap, so
    // they don't use it up.
    .replace(HIDDEN, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Trimmed again after the cap, which can end on a space.
  return cleaned ? [...cleaned].slice(0, max).join('').trimEnd() : undefined;
}
