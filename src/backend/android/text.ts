/** Text from a device or the ADB server: untrusted, so cleaned before it's shown. */

import { cutWhole } from '../../shared/cut';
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
  // Cut between whole characters, never inside a flag; trimmed again, as the cut can end on a space.
  return cleaned ? cutWhole(cleaned, max).trimEnd() : undefined;
}
