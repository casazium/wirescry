/**
 * A body the window shows with View › Hide Secrets on was masked by the backend with the values
 * known when it was asked for. When the window learns more (a later request's `Authorization`, say),
 * the body is asked for again, masked afresh (useBody), and meanwhile it's held back if a value
 * learned since plainly shows in it. These are the checks; useBody.ts does the asking.
 */
import type { BodyContent, BodyInfo } from '../../shared/api';
import { REDACTED } from '../../shared/redact';
import { bodyKind, KnownValues, startsAtCutEnd } from '../../shared/redact-body';
import { base64ToBytes } from './bytes';
import type { Masking } from './secrets';

/** The window's known values when a body was asked for: read before it's sent, never on arrival. */
export interface Asked {
  /** The set itself: a Clear, a rebuild or a reset makes a new one. */
  known: KnownValues;
  /** How many values it had: those after are new since. */
  size: number;
  /** `Masking.version` then: a body is asked for again once it rises. */
  version: number;
}

export function askedNow(masking: Masking): Asked {
  return { known: masking.known, size: masking.known.size, version: masking.version };
}

/** Whether a body asked for at `asked` was masked with less than the window knows now. */
export function behind(asked: Asked, masking: Masking): boolean {
  return masking.version > asked.version || masking.known !== asked.known;
}

/**
 * Whether only the start of the body shown was kept: its end may be the start of a value. As the
 * backend's `endsCut`: read in part, kept in part, its connection closed before it ended, or an
 * imported file says only its start was kept.
 */
export function shownCut(content: BodyContent, info: BodyInfo | undefined): boolean {
  return (
    content.truncated ||
    (info !== undefined && (info.incomplete === true || info.cut === true || info.stored < info.size))
  );
}

/** At most this much text of new values is checked at once; more is treated as found. */
const MAX_NEW_CHARS = 1_000_000;

/**
 * Above this much text, a body is checked with quick lookups rather than the full search, which
 * takes about 15 ms per 100 KB and runs as the window draws: a body of megabytes would stall it.
 */
export const QUICK_ABOVE = 128 * 1024;
/** More new values than this, in a body that large, count as found. */
const MAX_QUICK_VALUES = 64;

/**
 * A value's longest run of ASCII letters and digits, if 4+ long: it's in the text however the
 * value is written there (as is, percent-encoded, in a form, with JSON's escapes), unless a letter
 * or digit in it is escaped too, which `escapesLetters` looks for.
 */
function asciiRun(value: string): string | undefined {
  let best = '';
  for (const match of value.matchAll(/[A-Za-z0-9]+/g)) if (match[0].length > best.length) best = match[0];
  return best.length >= 4 ? best : undefined;
}

/**
 * Whether a value learned since `asked` shows in a masked body as it's shown: in its text, standing
 * alone or joined to other text, at a cut end, or byte for byte in the Hex view (with NULs dropped
 * too, as UTF-16 in binary reads, and its start at a cut end). Anything it can't tell counts as
 * found: a new set, too many new values, a set that turned one away, a body shown as text it has no
 * text for (UTF-16, Latin-1), or text with NULs in it, which break up what it looks for.
 */
export function newValueShows(content: BodyContent, asked: Asked, masking: Masking, cut: boolean): boolean {
  const masked = content.masked;
  if (!masked || 'hidden' in masked) return false;
  if (masking.known !== asked.known) return true;
  const values = masking.known.list(asked.size, MAX_NEW_CHARS);
  if (values.length === 0) return false;
  if (asked.size + values.length < masking.known.size) return true;
  const added = new KnownValues();
  for (const value of values) added.add(value);
  if (added.full) return true;
  // A form body's cut end is read with `+` as a space too, as the backend reads it; in bytes too,
  // for a form body it read as Latin-1 (more than it checks there, never less).
  const form = { form: bodyKind(content.contentType) === 'form' };
  let found: boolean;
  if (masked.text !== undefined) {
    const { text } = masked;
    // The backend checks such a body byte for byte; here NULs would break up the runs looked for.
    if (hasNul(content, text)) return true;
    if (text.length > QUICK_ABOVE) {
      // Each value's run, looked up: found if it's there in any form (and sometimes when it isn't).
      if (values.length > MAX_QUICK_VALUES || escapesLetters(content, text)) return true;
      for (const value of values) {
        const run = asciiRun(value);
        if (run === undefined || text.includes(run)) return true;
      }
      found = cut && added.cutTail(text, form).length > 0;
    } else {
      found =
        added.scan(text, true).length > 0 ||
        added.anywhere(text).length > 0 ||
        (cut && added.cutTail(text, form).length > 0);
    }
  } else {
    const bytes = bytesOf(content);
    // Text the backend read in another encoding: Latin-1 shows an ASCII value byte for byte, as
    // binary does; UTF-16 (NULs) and values beyond ASCII can't be read here.
    if (
      !masked.binary &&
      (bytes.includes(0) || values.some((v) => [...v].some((c) => c.charCodeAt(0) > 0x7f)))
    )
      return true;
    found =
      added.inBytes(bytes) ||
      (bytesHaveNul(content, bytes) && added.inBytes(withoutNuls(content, bytes))) ||
      (cut && startsAtCutEnd(bytes, added, form).length > 0);
  }
  // A search that gave up (too many values alike) marks the set full.
  return found || added.full;
}

/**
 * Whether a value the window knows still shows in a masked body's text, standing alone: the backend
 * masks every such value it knows, so this happens only when it didn't know one (its list was full,
 * or it restarted and forgot one), and then the body isn't shown. A short value (under 16) standing
 * alone only because the backend hid a value joined to it isn't counted: the backend read it joined
 * to that value's letters, and a short value joined to other letters isn't hidden. Not checked above
 * QUICK_ABOVE, where the search would stall the window.
 */
export function knownValueLeft(content: BodyContent, known: KnownValues): boolean {
  const masked = content.masked;
  if (!masked || 'hidden' in masked || masked.text === undefined) return false;
  const { text } = masked;
  if (text.length > QUICK_ABOVE) return false;
  return known.scan(text).some(({ start, end }) => {
    if (end - start >= 16) return true;
    const joinedBefore = text.endsWith(REDACTED, start) && TOKEN_CHAR.test(text[start]!);
    const joinedAfter = text.startsWith(REDACTED, end) && TOKEN_CHAR.test(text[end - 1]!);
    return !joinedBefore && !joinedAfter;
  });
}

/** `%41` or `\u0041`: a letter or digit escaped, which breaks the run it's in. */
const ESCAPED_LETTER = /%(?:3\d|[46][1-9a-f]|[57][\da])|\\u00(?:3\d|[46][1-9a-f]|[57][\da])/i;

/**
 * Per answer, worked out once: its bytes, them with NULs dropped, whether its text escapes a letter
 * or digit, and whether its text or its bytes have a NUL.
 */
interface PerBody {
  bytes?: Uint8Array;
  withoutNuls?: Uint8Array;
  escapes?: boolean;
  nul?: boolean;
  bytesNul?: boolean;
}
const perBody = new WeakMap<BodyContent, PerBody>();

function cached(content: BodyContent): PerBody {
  let entry = perBody.get(content);
  if (!entry) perBody.set(content, (entry = {}));
  return entry;
}

const bytesOf = (content: BodyContent): Uint8Array =>
  (cached(content).bytes ??= base64ToBytes(content.base64));

const escapesLetters = (content: BodyContent, text: string): boolean =>
  (cached(content).escapes ??= ESCAPED_LETTER.test(text));

const hasNul = (content: BodyContent, text: string): boolean => (cached(content).nul ??= text.includes('\0'));

const bytesHaveNul = (content: BodyContent, bytes: Uint8Array): boolean =>
  (cached(content).bytesNul ??= bytes.includes(0));

const withoutNuls = (content: BodyContent, bytes: Uint8Array): Uint8Array =>
  (cached(content).withoutNuls ??= bytes.filter((b) => b !== 0));

/** A character a value's run is made of, joining it to what's beside it. */
const TOKEN_CHAR = /[A-Za-z0-9_-]/;

/** Whether two answers for a body are the same, so the one shown can stay (and stay formatted). */
export function sameBody(a: BodyContent | null, b: BodyContent | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.base64 !== b.base64 ||
    a.size !== b.size ||
    a.decodedSize !== b.decodedSize ||
    a.contentType !== b.contentType ||
    a.encoding !== b.encoding ||
    a.decodeError !== b.decodeError ||
    a.truncated !== b.truncated
  ) {
    return false;
  }
  const x = a.masked;
  const y = b.masked;
  if (!x || !y) return x === y;
  if ('hidden' in x || 'hidden' in y) return 'hidden' in x && 'hidden' in y && x.hidden === y.hidden;
  return (
    x.text === y.text &&
    x.binary === y.binary &&
    x.full === y.full &&
    x.ranges.length === y.ranges.length &&
    x.ranges.every(([s, e], i) => y.ranges[i]![0] === s && y.ranges[i]![1] === e)
  );
}

/** The least time between asking for a body again, and the most: about twice the last ask took. */
export const AGAIN_LEAST_MS = 250;
export const AGAIN_MOST_MS = 5_000;

export function againAfter(lastTookMs: number): number {
  return Math.min(AGAIN_MOST_MS, Math.max(AGAIN_LEAST_MS, 2 * lastTookMs));
}
