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
 *   found. A hit is only asked for again, so finding more than the backend masks costs little.
 *   Bytes are looked up as they are and with NULs dropped (UTF-16 in binary). At a cut end, the
 *   start of a value counts too: in text, and in bytes as the backend reads them. What it can
 *   miss: a value whose middle was already hidden as another value, with under 8 characters of it
 *   left on either side, and the start of a value at a cut end whose first characters were already
 *   hidden as another value.
 * - A view keeps a mark: the set and how many of its values have been looked up. An entry that
 *   arrives masked with fewer values than the mark is looked up for those between, once.
 * - An entry found stays held until it's asked for again and the answer lands. An answer that hides
 *   less than what's shown (the worker lost what the stream taught) isn't shown: the entry says a
 *   value was left in it. One that can't be checked after a few asks says so.
 * - More text times values than a few milliseconds' worth is looked up in slices, off the render
 *   path, with every entry held meanwhile. The few milliseconds are one budget for everything
 *   looked up at once until the next turn of the window's event loop (a page of entries, the
 *   values an answer brought, those the window learned), not one each.
 */
import type { LearnedSince, StreamLearned } from '../../shared/api';
import { REDACTED } from '../../shared/redact';
import { CUT_END_LONG, KnownValues, startsAtCutEnd } from '../../shared/redact-body';
import type { Asked } from './remask';
import type { Masking } from './secrets';

/** What of an entry is shown, for looking values up in. */
export type EntryText =
  /** Nothing of it is shown (hidden, a retry interval). */
  | { kind: 'none' }
  /** Text, masked; `cut` if only its start was kept, so its end may start a value. */
  | { kind: 'text'; text: string; cut: boolean }
  /**
   * Bytes shown as such (binary, Hex), one character per byte (codes 0 to 255); `cut` if only their
   * start was kept, so their end may start a value.
   */
  | { kind: 'bytes'; text: string; cut: boolean }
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
/**
 * Lookups done at once (runs × characters of text) until the next turn (a timer): about 5 ms. More
 * go in slices.
 */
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
  // Values listed from one set, which keeps no more alike than this one does: none turned away.
  return { runs: values.map(valueRuns), set };
}

/**
 * At a cut end, at most this many characters are read back as written (a known value's longest),
 * and searched in each view with escapes undone, which reads back up to CUT_END_LONG to decode.
 */
const CUT_RUN = 4096;
/** What decoding one character of a cut end's last run costs, in lookups. */
const DECODE_WEIGHT = 20;
/** What reading back one character at a cut end costs, in lookups (`cost`'s unit). */
const CUT_WEIGHT = 1_000;

/** Characters of text a batch would look through in an entry, times its runs, and its cut end. */
function cost(batch: Batch, entry: EntryText): number {
  if (entry.kind !== 'text' && entry.kind !== 'bytes') return 0;
  let runs = 0;
  for (const r of batch.runs) runs += r?.length ?? 1;
  // Bytes with NULs take three passes: as they are, dropping NULs, and without them.
  const passes = entry.kind === 'bytes' && hasNul(entry) ? 3 : 1;
  // A cut end's last run is read back, once for each way it's read (`lastRun`).
  let cut = 0;
  if (entry.cut) {
    const { run, views, escaped } = lastRun(entry);
    // Each view searches at most CUT_RUN characters (twice that of bytes); views with escapes
    // undone decode all the run, up to CUT_END_LONG.
    const searched = Math.min(run, entry.kind === 'bytes' ? 2 * CUT_RUN : CUT_RUN);
    cut = searched * CUT_WEIGHT * views + (escaped ? run * DECODE_WEIGHT * views : 0);
  }
  return runs * entry.text.length * passes + cut;
}

/**
 * Per entry, worked out once: whether its bytes have a NUL, how long its end's last run is, and
 * how many ways that run is read.
 */
const perEntry = new WeakMap<object, { nul?: boolean; run?: number; views?: number; escaped?: boolean }>();

function cachedFor(entry: object): { nul?: boolean; run?: number; views?: number; escaped?: boolean } {
  let found = perEntry.get(entry);
  if (!found) perEntry.set(entry, (found = {}));
  return found;
}

const hasNul = (entry: { text: string }): boolean => (cachedFor(entry).nul ??= entry.text.includes('\0'));

/**
 * About how far back a cut end's last run goes, as `cutTail` reads it: to whitespace, a quote or an
 * angle bracket, at most CUT_END_LONG characters, as the views with escapes undone read it (twice
 * that for bytes, where UTF-16 takes two a character; the UTF-8 view reads less). `escaped`: it
 * has a `%` or a backslash, so those views decode it. Never less than any view of bytes reads: a control byte or a NUL goes on, and for bytes
 * so does 0xA0 (a UTF-8 continuation byte, as in `à`). Also notes how many ways the run is read: as
 * written; percent-decoded, and that read again with JSON's escapes undone, if it has a `%`; with
 * JSON's escapes undone, and that percent-decoded, if it has a backslash (counted whether or not
 * the second step finds anything); for bytes each of those in the printable and Latin-1 views, and
 * in the UTF-8 view if it has a byte of 0x80 or above. Stream entries aren't form bodies: no `+` view.
 */
function lastRun(entry: { kind: 'text' | 'bytes'; text: string }): {
  run: number;
  views: number;
  escaped: boolean;
} {
  const found = cachedFor(entry);
  if (found.run !== undefined && found.views !== undefined && found.escaped !== undefined)
    return { run: found.run, views: found.views, escaped: found.escaped };
  const { text } = entry;
  let i = text.length;
  const per = entry.kind === 'bytes' ? 2 : 1;
  let percent = false;
  let backslash = false;
  let high = false;
  while (i > 0 && text.length - i < per * CUT_END_LONG) {
    const c = text.charCodeAt(i - 1);
    if (c === 0x25) percent = true;
    else if (c === 0x5c) backslash = true;
    else if (c >= 0x80) high = true;
    if (
      (c >= 0x09 && c <= 0x0d) ||
      c === 0x20 ||
      c === 0x22 ||
      c === 0x27 ||
      c === 0x3c ||
      c === 0x3e ||
      (c === 0xa0 && entry.kind === 'text')
    )
      break;
    i--;
  }
  const decoded = 1 + (percent ? 2 : 0) + (backslash ? 2 : 0);
  found.views = entry.kind === 'bytes' ? decoded * (high ? 3 : 2) : decoded;
  found.run = text.length - i;
  found.escaped = percent || backslash;
  return { run: found.run, views: found.views, escaped: found.escaped };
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
  const withoutNuls = entry.kind === 'bytes' && hasNul(entry) ? text.replaceAll('\0', '') : undefined;
  if (withoutNuls !== undefined) {
    // As the backend reads bytes: NULs dropped, so UTF-16 and UTF-32 ASCII read as ASCII.
    for (const runs of batch.runs) for (const run of runs!) if (withoutNuls.includes(run)) return true;
  }
  if (!entry.cut) return false;
  return entry.kind === 'text'
    ? batch.set.cutTail(text).length > 0
    : startsAtCutEnd(text, batch.set).length > 0;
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

/**
 * Which of its stream's own values an entry was masked with or looked up for: those of the set `id`
 * up to position `covered`. Positions mean something only for the same id.
 */
export interface StreamCovered {
  id: string;
  covered: number;
}

/**
 * Values an entry waits to be looked up for, in slices: `hold` if one found holds it to be asked
 * for again; `left` for values its stream's set lacks (orphans), which mark it left.
 */
interface Waiting {
  batch: Batch;
  kind: 'hold' | 'left';
}

interface Entry {
  text: EntryText;
  /** The window's values when it was asked for. */
  asked: Asked;
  /** Its stream's values (see `learn`); undefined if the answer said none. */
  stream: StreamCovered | undefined;
}

export class StreamRemask {
  /** Each entry shown: what of it is shown, and the values known when it was asked for. */
  private readonly entries = new Map<number, Entry>();
  /** Entries a new value may show in: held until asked for again. */
  private readonly held = new Set<number>();
  /** Entries a value the window knows was left in, asked for again (or kept as such: keepLeft). */
  private readonly left = new Set<number>();
  /**
   * Entries a value seen but now lacking from the stream's set (an orphan) may show in. Asked for
   * again once an orphan is no longer lacking: the set caught up, or was taught it again.
   */
  private readonly leftByOrphan = new Set<number>();
  /** Entries that couldn't be checked after MAX_TRIES asks. */
  private readonly unchecked = new Set<number>();
  /** Asks in a row that couldn't check each entry. */
  private readonly tries = new Map<number, number>();
  /** Entries waiting to be looked up in slices: held meanwhile. */
  private readonly pending = new Map<number, Waiting[]>();
  /** Lookups done at once this turn (see LOOKUP_BUDGET). */
  private spent = 0;
  private spending = false;
  /** The set, and how many of its values every entry has been looked up for. */
  private mark: { known: KnownValues; size: number };
  /**
   * The stream's own values the window has, by position, of the set `id`, which has `size` (the
   * backend's latest word; `values` may end before it, until it's caught up). An entry is shown
   * only if it's covered for this id up to `size`.
   */
  private stream: { id: string | undefined; size: number; values: string[]; has: Set<string> } = {
    id: undefined,
    size: 0,
    values: [],
    has: new Set(),
  };
  /** Every stream value learned, under any id. */
  private readonly seen = new Set<string>();
  /**
   * Values seen that the stream's set now lacks (it was taught again with less): looked up in each
   * entry as it lands, marking a hit left. Usually none.
   */
  private orphans: Batch | undefined;
  /** The orphans' values. */
  private orphaned = new Set<string>();
  /** Rises whenever what's held changes: for memos of what's shown. */
  changes = 0;

  constructor(
    masking: Masking,
    private readonly now: () => number = () => performance.now(),
    /** Runs `fn` on a later turn (a timer, so between other work): when the budget starts again. */
    private readonly later: (fn: () => void) => void = (fn) => void setTimeout(fn, 0),
  ) {
    this.mark = { known: masking.known, size: masking.known.size };
  }

  /** Whether an entry isn't shown for now, and why. */
  heldAs(index: number): 'checking' | 'left' | 'unchecked' | undefined {
    if (this.held.has(index) || this.pending.has(index)) return 'checking';
    if (this.left.has(index) || this.leftByOrphan.has(index)) return 'left';
    return this.unchecked.has(index) ? 'unchecked' : undefined;
  }

  /**
   * Whether lookups costing this much can be done at once, within what's left of this turn's
   * budget; if so, they're counted against it.
   */
  private afford(lookups: number): boolean {
    if (this.spent + lookups > LOOKUP_BUDGET) return false;
    this.spent += lookups;
    if (!this.spending) {
      this.spending = true;
      this.later(() => {
        this.spent = 0;
        this.spending = false;
      });
    }
    return true;
  }

  /**
   * Whether looking up every entry not held with `batch` fits this turn's budget, spending it if
   * so. Adding up stops once past the budget, as the answer is then no: working out the rest (a
   * cut end's last run is read back) took most of the time.
   */
  private affordAll(batch: Batch): boolean {
    let total = 0;
    for (const [index, { text }] of this.entries) {
      if (this.held.has(index)) continue;
      total += cost(batch, text);
      if (this.spent + total > LOOKUP_BUDGET) return false;
    }
    return this.afford(total);
  }

  /** Values an entry waits to be looked up for, in slices, after any it waits for already. */
  private wait(index: number, batch: Batch, kind: Waiting['kind']): void {
    this.pending.set(index, [...(this.pending.get(index) ?? []), { batch, kind }]);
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
  put(index: number, text: EntryText, asked: Asked, stream: StreamCovered | undefined, again = false): void {
    this.changes++;
    const tries = this.tries.get(index) ?? 0;
    this.entries.set(index, { text, asked, stream });
    this.held.delete(index);
    this.pending.delete(index);
    this.unchecked.delete(index);
    this.tries.delete(index);
    this.leftByOrphan.delete(index);
    if (again) {
      if (valueLeft(text, this.mark.known)) this.left.add(index);
      else this.left.delete(index);
    }
    if (text.kind !== 'none' && this.orphans) {
      const lookups = cost(this.orphans, text);
      // More than a budget's worth can't be told, so it counts as found.
      if (lookups > LOOKUP_BUDGET) this.leftByOrphan.add(index);
      else if (!this.afford(lookups)) this.wait(index, this.orphans, 'left');
      else if (mayShow(text, this.orphans)) this.leftByOrphan.add(index);
    }
    this.putStream(index, text, tries);
    this.putWindow(index, text, asked);
  }

  /**
   * The stream's part of `put`: an entry masked with another set, or without word of one, is held,
   * and counted as a try that couldn't check it (so a fault can't ask for it for ever); one masked
   * with fewer of the values than the window has is looked up for the rest.
   */
  private putStream(index: number, text: EntryText, tries: number): void {
    if (text.kind === 'none') return;
    const entry = this.entries.get(index)!;
    const mark = this.stream;
    if (!entry.stream || entry.stream.id !== mark.id) {
      this.held.add(index);
      if (tries + 1 >= MAX_TRIES) {
        this.held.delete(index);
        this.unchecked.add(index);
      } else {
        this.tries.set(index, tries + 1);
      }
      return;
    }
    const { covered } = entry.stream;
    if (covered < mark.values.length) {
      const batch = batchOf(mark.values.slice(covered));
      entry.stream = { id: mark.id!, covered: mark.values.length };
      if (!this.afford(cost(batch, text))) this.wait(index, batch, 'hold');
      else if (mayShow(text, batch)) this.held.add(index);
    }
    if (entry.stream.covered < mark.size) this.held.add(index);
  }

  /** The window's part of `put`. */
  private putWindow(index: number, text: EntryText, asked: Asked): void {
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
    if (this.pending.has(index) || !this.afford(cost(batch, text))) this.wait(index, batch, 'hold');
    else if (mayShow(text, batch)) this.held.add(index);
  }

  /** What of the stream's values the window has, to send with an ask. */
  learnAsk(): LearnedSince {
    const { id, values } = this.stream;
    return id === undefined ? { since: values.length } : { id, since: values.length };
  }

  /**
   * The stream's values an answer listed, taken before its entries are put. For the same set, those
   * past what the window has are added; for another set (from position 0), it becomes the window's.
   * Each entry shown is looked up for the values it wasn't masked with: for the same set, those past
   * where it's covered; for another, those the old set lacked. An entry that can't be covered up to
   * the set's size (the list was cut) is held. Whether anything changed.
   */
  learn(learned: StreamLearned | undefined): boolean {
    if (!learned) return false;
    const mark = this.stream;
    const { id, from, values, size } = learned;
    let looked: string[];
    if (id === mark.id) {
      // Values the window has already, or a gap (can't be placed): nothing to add.
      if (from > mark.values.length) return false;
      looked = values.slice(mark.values.length - from);
      for (const value of looked) {
        mark.values.push(value);
        mark.has.add(value);
      }
      mark.size = Math.max(mark.size, size, mark.values.length);
    } else {
      // A set the window had: its positions are behind (or already left).
      if (from !== 0) return false;
      looked = values.filter((value) => !mark.has.has(value));
      this.stream = { id, size: Math.max(size, values.length), values: [...values], has: new Set(values) };
    }
    let changed = looked.length > 0 || id !== mark.id;
    for (const value of looked) this.seen.add(value);
    // Only a new set or new values change what's lacking. An entry noted as left by an orphan is
    // asked for again once any orphan is no longer lacking (orphanize).
    if (changed) this.orphanize();
    const now = this.stream;
    const batch = looked.length > 0 ? batchOf(looked) : undefined;
    // All at once or none: each entry not done at once waits its turn, held meanwhile.
    const atOnce = batch !== undefined && this.affordAll(batch);
    for (const [index, entry] of this.entries) {
      const { text } = entry;
      if (text.kind === 'none' || this.held.has(index)) continue;
      const stream = entry.stream;
      // Masked with another set than the one being left, or none: can't be told. One kept as left
      // or given up as not checked is asked for again only when this answer brings news (a new set
      // or new values), not on every answer.
      if (!stream || (stream.id !== mark.id && stream.id !== now.id)) {
        const parked = this.left.has(index) || this.leftByOrphan.has(index) || this.unchecked.has(index);
        if (!parked || id !== mark.id || looked.length > 0) {
          this.held.add(index);
          changed = true;
        }
        continue;
      }
      if (stream.id === now.id && stream.covered >= now.values.length) {
        // Masked with all of them already (it came in this answer or after it).
      } else if (batch) {
        if (!atOnce || this.pending.has(index)) {
          this.wait(index, batch, 'hold');
          changed = true;
        } else if (mayShow(text, batch)) {
          this.held.add(index);
          changed = true;
          continue;
        }
      }
      entry.stream = {
        id: now.id!,
        covered: Math.max(stream.id === now.id ? stream.covered : 0, now.values.length),
      };
      if (entry.stream.covered < now.size) {
        this.held.add(index);
        changed = true;
      }
    }
    if (changed) this.changes++;
    return changed;
  }

  /**
   * Works out the values seen that the stream's set lacks. If one it lacked before no longer is,
   * entries left only by the orphans are held, to be asked for again: what they show was masked
   * with less, and what's lacking now may not be in them.
   */
  private orphanize(): void {
    const { has } = this.stream;
    const lacking = [...this.seen].filter((value) => !has.has(value));
    const before = this.orphaned;
    // The same: kept as they are (an entry waiting for them is still looked up for them).
    if (lacking.length === before.size && lacking.every((value) => before.has(value))) return;
    this.orphaned = new Set(lacking);
    this.orphans = lacking.length > 0 ? batchOf(lacking) : undefined;
    if (![...before].some((value) => !this.orphaned.has(value))) return;
    for (const index of this.leftByOrphan) {
      if (this.left.has(index)) continue;
      this.leftByOrphan.delete(index);
      // Held already (its set couldn't be told, say): its tries count on.
      if (this.held.has(index)) continue;
      this.held.add(index);
      this.tries.delete(index);
    }
  }

  /**
   * An entry asked for again whose answer hides less than what's shown (the worker lost what its
   * stream taught): what's shown stays, as left, and isn't shown.
   */
  keepLeft(index: number): void {
    this.changes++;
    this.held.delete(index);
    this.pending.delete(index);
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
      this.leftByOrphan.delete(index);
      this.unchecked.delete(index);
      this.tries.delete(index);
      this.pending.delete(index);
    }
  }

  /** Every entry, and the stream's values: nothing shown any more, starting over. */
  clear(): void {
    this.drop([...this.entries.keys()]);
    this.stream = { id: undefined, size: 0, values: [], has: new Set() };
    this.seen.clear();
    this.orphans = undefined;
    this.orphaned = new Set();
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
    const atOnce = this.affordAll(batch);
    let changed = false;
    for (const [index, { text }] of this.entries) {
      if (this.held.has(index)) continue;
      if (!atOnce || this.pending.has(index)) {
        // Held while it waits its turn, with every batch it hasn't been looked up for.
        this.wait(index, batch, 'hold');
        changed = true;
      } else if (mayShow(text, batch)) {
        this.held.add(index);
        changed = true;
      }
    }
    if (changed) this.changes++;
    return changed;
  }

  /**
   * Looks up waiting entries for up to SLICE_MS (not counted against the budget: it runs on its
   * own, between draws); whether any are still waiting. Orphans that changed meanwhile hold the
   * entry, to be asked for again.
   */
  work(): boolean {
    this.changes++;
    const until = this.now() + SLICE_MS;
    for (const [index, waiting] of this.pending) {
      const entry = this.entries.get(index);
      this.pending.delete(index);
      if (entry) {
        for (const { batch, kind } of waiting) {
          if (kind === 'hold') {
            if (mayShow(entry.text, batch)) this.held.add(index);
          } else if (batch !== this.orphans) this.held.add(index);
          else if (mayShow(entry.text, batch)) this.leftByOrphan.add(index);
        }
      }
      if (this.now() >= until) break;
    }
    return this.pending.size > 0;
  }
}
