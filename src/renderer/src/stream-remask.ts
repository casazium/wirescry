/**
 * WebSocket messages and Server-Sent Events items the window shows with View › Hide Secrets on were
 * masked by the backend with the values known when they were asked for. When the window learns more
 * (a later request's `Authorization`, say), each entry a new value shows in is held back ("Hiding
 * secrets…") at once and asked for again by index, masked afresh; the rest stay as they are.
 *
 * Up to 2,000 entries of up to 64 KB are shown, and the window may learn values many times a second,
 * so the check is cheap and remembered:
 *
 * - Each new value is looked up once in each entry, by its runs of letters and digits (`includes`),
 *   never the full search: it finds every form the backend masks (as is, percent-encoded, in a form,
 *   with JSON's escapes, joined to other text) unless a letter in it is escaped too, which counts as
 *   found. A hit is only asked for again, so finding more than the backend masks costs little. What
 *   it can miss: a value whose middle was already hidden as another value, with under 8 characters
 *   of it left on either side.
 * - A view keeps a mark: the set and how many of its values have been looked up. An entry that
 *   arrives masked with fewer values than the mark is looked up for those between, once.
 * - An entry found stays held until it's asked for again and the answer lands. An answer that hides
 *   less than what's shown (the worker lost what the stream taught) isn't shown: the entry says a
 *   value was left in it. One that can't be checked after a few asks says so.
 * - More text times values than a few milliseconds' worth is looked up in slices, off the render
 *   path, with every entry held meanwhile.
 */
import { REDACTED } from '../../shared/redact';
import { KnownValues } from '../../shared/redact-body';
import type { Asked } from './remask';
import type { Masking } from './secrets';

/** What of an entry is shown, for looking values up in. */
export type EntryText =
  /** Nothing of it is shown (hidden, a retry interval). */
  | { kind: 'none' }
  /** Text, masked; `cut` if only its start was kept, so its end may start a value. */
  | { kind: 'text'; text: string; cut: boolean }
  /** Bytes shown as such (binary, Hex), one character per byte. */
  | { kind: 'bytes'; text: string }
  /** Shown as text the window can't read (UTF-16, say): any new value counts as found. */
  | { kind: 'unknown' };

/** Values learned at once, ready to look up. */
interface Batch {
  /** Each value's runs; undefined for one with none to look up (found wherever it's checked). */
  runs: Array<string[] | undefined>;
  /** The values as a set, for a cut end. */
  set: KnownValues;
}

/** Values are listed this much text at a time. */
const PAGE_CHARS = 1_000_000;
/** Asks in a row that couldn't check an entry before it's shown as not checked. */
export const MAX_TRIES = 3;
/** Lookups per check done at once (runs × characters of text): about 5 ms. More go in slices. */
export const LOOKUP_BUDGET = 30_000_000;
/** How long one slice may take. */
const SLICE_MS = 8;

/** `%41` or `\u0041`: a letter or digit escaped, which breaks the run it's in. */
const ESCAPED_LETTER = /%(?:3\d|[46][1-9a-f]|[57][\da])|\\u00(?:3\d|[46][1-9a-f]|[57][\da])/i;
/** A character a value's run is made of, joining it to what's beside it. */
const TOKEN_CHAR = /[A-Za-z0-9_-]/;

/**
 * A value's runs of ASCII letters and digits to look up: each of 8 or more (so a value whose middle
 * was already hidden as another value is still found by its other runs), else its longest of 4 or
 * more. Undefined if it has none.
 */
export function valueRuns(value: string): string[] | undefined {
  const all = [...value.matchAll(/[A-Za-z0-9]+/g)].map((m) => m[0]);
  const long = all.filter((run) => run.length >= 8);
  if (long.length > 0) return long;
  const longest = all.reduce((a, b) => (b.length > a.length ? b : a), '');
  return longest.length >= 4 ? [longest] : undefined;
}

/** A set's values from position `from` to `to`, a page at a time; undefined if it has fewer. */
function listed(known: KnownValues, from: number, to: number): string[] | undefined {
  const out: string[] = [];
  for (let at = from; at < to;) {
    const page = known.list(at, PAGE_CHARS);
    if (page.length === 0) return undefined;
    for (const value of page.slice(0, to - at)) out.push(value);
    at += page.length;
  }
  return out;
}

function batchOf(values: readonly string[]): Batch {
  const set = new KnownValues();
  for (const value of values) set.add(value);
  return { runs: values.map(valueRuns), set };
}

/** Characters of text a batch would look through in an entry, times its runs. */
function cost(batch: Batch, entry: EntryText): number {
  if (entry.kind !== 'text' && entry.kind !== 'bytes') return 0;
  let runs = 0;
  for (const r of batch.runs) runs += r?.length ?? 1;
  return runs * entry.text.length;
}

const escapes = new WeakMap<object, boolean>();

/** Whether a value of the batch may show in the entry as it's shown. */
export function mayShow(entry: EntryText, batch: Batch): boolean {
  if (batch.runs.length === 0 || entry.kind === 'none') return false;
  if (entry.kind === 'unknown') return true;
  if (batch.runs.some((runs) => runs === undefined)) return true;
  const { text } = entry;
  if (entry.kind === 'text') {
    let escaped = escapes.get(entry);
    if (escaped === undefined) escapes.set(entry, (escaped = ESCAPED_LETTER.test(text)));
    if (escaped) return true;
  }
  for (const runs of batch.runs) for (const run of runs!) if (text.includes(run)) return true;
  return entry.kind === 'text' && entry.cut && batch.set.cutTail(text).length > 0;
}

/**
 * Whether a value the window knows still stands alone in an entry's text, masked with everything
 * the backend knows: it didn't know it (its list was full, or it restarted and the stream couldn't
 * be taught again). A short value standing alone only because a value joined to it was hidden isn't
 * counted. Only for entries asked for again: they're few, and they're where this can happen.
 */
export function valueLeft(entry: EntryText, known: KnownValues): boolean {
  if (entry.kind !== 'text' || entry.text.length > 128 * 1024) return false;
  const { text } = entry;
  return known.scan(text).some(({ start, end }) => {
    if (end - start >= 16) return true;
    const joinedBefore = text.endsWith(REDACTED, start) && TOKEN_CHAR.test(text[start]!);
    const joinedAfter = text.startsWith(REDACTED, end) && TOKEN_CHAR.test(text[end - 1]!);
    return !joinedBefore && !joinedAfter;
  });
}

export class StreamRemask {
  /** Each entry shown: what of it is shown, and the values known when it was asked for. */
  private readonly entries = new Map<number, { text: EntryText; asked: Asked }>();
  /** Entries a new value may show in: held until asked for again. */
  private readonly held = new Set<number>();
  /** Entries a value the window knows was left in, asked for again. */
  private readonly left = new Set<number>();
  /** Entries that couldn't be checked after MAX_TRIES asks. */
  private readonly unchecked = new Set<number>();
  /** Asks in a row that couldn't check each entry. */
  private readonly tries = new Map<number, number>();
  /** Entries waiting to be looked up in slices: held meanwhile. */
  private readonly pending = new Map<number, Batch[]>();
  /** The set, and how many of its values every entry has been looked up for. */
  private mark: { known: KnownValues; size: number };
  /** Rises whenever what's held changes: for memos of what's shown. */
  changes = 0;

  constructor(
    masking: Masking,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.mark = { known: masking.known, size: masking.known.size };
  }

  /** Whether an entry isn't shown for now, and why. */
  heldAs(index: number): 'checking' | 'left' | 'unchecked' | undefined {
    if (this.held.has(index) || this.pending.has(index)) return 'checking';
    if (this.left.has(index)) return 'left';
    return this.unchecked.has(index) ? 'unchecked' : undefined;
  }

  /** Whether any entry is waiting to be looked up in slices (see `work`). */
  get working(): boolean {
    return this.pending.size > 0;
  }

  /** Held entries to ask for again, lowest first, at most `max`. */
  due(max: number): number[] {
    return [...this.held]
      .filter((index) => this.entries.has(index))
      .sort((a, b) => a - b)
      .slice(0, max);
  }

  /**
   * An entry as it's now shown, asked for at `asked`. Looked up for values the mark has that it
   * wasn't masked with. `again` if it was asked for again: then checked for a value left in it too.
   */
  put(index: number, text: EntryText, asked: Asked, again = false): void {
    this.changes++;
    this.entries.set(index, { text, asked });
    this.held.delete(index);
    this.pending.delete(index);
    this.unchecked.delete(index);
    this.tries.delete(index);
    if (again) {
      if (valueLeft(text, this.mark.known)) this.left.add(index);
      else this.left.delete(index);
    }
    const { known, size } = this.mark;
    if (asked.known !== known) {
      // Masked with another set: what it lacks can't be told.
      if (text.kind !== 'none') this.held.add(index);
      return;
    }
    if (asked.size >= size) return;
    const values = listed(known, asked.size, size);
    if (!values) {
      if (text.kind !== 'none') this.held.add(index);
      return;
    }
    const batch = batchOf(values);
    if (cost(batch, text) > LOOKUP_BUDGET) this.pending.set(index, [batch]);
    else if (mayShow(text, batch)) this.held.add(index);
  }

  /**
   * An entry asked for again whose answer hides less than what's shown (the worker lost what its
   * stream taught): what's shown stays, as left, and isn't shown.
   */
  keepLeft(index: number): void {
    this.changes++;
    this.held.delete(index);
    this.tries.delete(index);
    this.left.add(index);
  }

  /** Entries an ask couldn't check this time: held for another, or after MAX_TRIES, not checked. */
  failed(indices: Iterable<number>): void {
    this.changes++;
    for (const index of indices) {
      if (!this.held.has(index)) continue;
      const tries = (this.tries.get(index) ?? 0) + 1;
      this.tries.set(index, tries);
      if (tries < MAX_TRIES) continue;
      this.held.delete(index);
      this.tries.delete(index);
      this.unchecked.add(index);
    }
  }

  /** Entries no longer shown (trimmed, gone, or another body's). */
  drop(indices: Iterable<number>): void {
    this.changes++;
    for (const index of indices) {
      this.entries.delete(index);
      this.held.delete(index);
      this.left.delete(index);
      this.unchecked.delete(index);
      this.tries.delete(index);
      this.pending.delete(index);
    }
  }

  /** Every entry: nothing shown any more. */
  clear(): void {
    this.drop([...this.entries.keys()]);
  }

  /**
   * The window's values now: each entry is looked up for those since the mark, and the mark moves.
   * Whether anything changed.
   */
  advance(masking: Masking): boolean {
    const { known } = masking;
    const old = this.mark;
    if (known === old.known && known.size === old.size) return false;
    let values: string[] | undefined;
    if (known === old.known) {
      values = listed(known, old.size, known.size);
    } else {
      // A new set (a Clear or a rebuild): only what the old one hadn't, or hadn't been looked up.
      const all = listed(known, 0, known.size);
      const unchecked = listed(old.known, old.size, old.known.size);
      values = all && unchecked && [...all.filter((v) => !old.known.has(v)), ...unchecked];
    }
    this.mark = { known, size: known.size };
    if (!values) {
      for (const [index, { text }] of this.entries) if (text.kind !== 'none') this.held.add(index);
      this.pending.clear();
      this.changes++;
      return true;
    }
    if (values.length === 0) return false;
    const batch = batchOf(values);
    let total = 0;
    for (const [index, { text }] of this.entries) if (!this.held.has(index)) total += cost(batch, text);
    let changed = false;
    for (const [index, { text }] of this.entries) {
      if (this.held.has(index)) continue;
      if (total > LOOKUP_BUDGET || this.pending.has(index)) {
        // Held while it waits its turn, with every batch it hasn't been looked up for.
        const waiting = this.pending.get(index) ?? [];
        this.pending.set(index, [...waiting, batch]);
        changed = true;
      } else if (mayShow(text, batch)) {
        this.held.add(index);
        changed = true;
      }
    }
    if (changed) this.changes++;
    return changed;
  }

  /** Looks up waiting entries for up to SLICE_MS; whether any are still waiting. */
  work(): boolean {
    this.changes++;
    const until = this.now() + SLICE_MS;
    for (const [index, batches] of this.pending) {
      const entry = this.entries.get(index);
      this.pending.delete(index);
      if (entry && batches.some((batch) => mayShow(entry.text, batch))) this.held.add(index);
      if (this.now() >= until) break;
    }
    return this.pending.size > 0;
  }
}
