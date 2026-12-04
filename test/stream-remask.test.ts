/**
 * The window's check for entries of a stream a new value may show in (stream-remask.ts): cheap,
 * finding more than the backend would mask but never less, and each value looked up once.
 */
import { describe, expect, it } from 'vitest';
import { askedNow } from '../src/renderer/src/remask';
import type { Masking } from '../src/renderer/src/secrets';
import {
  LOOKUP_BUDGET,
  MAX_TRIES,
  mayShow,
  StreamRemask,
  valueLeft,
  valueRuns,
  type EntryText,
  type StreamCovered,
} from '../src/renderer/src/stream-remask';
import type { StreamLearned } from '../src/shared/api';
import { KnownValues } from '../src/shared/redact-body';

// Fake tokens, made at run time so the file holds nothing a secret scanner flags.
const TOKEN = 'Zq9x' + 'Tk7Lm2Pw4Rt8Vn6Yb3';
const OTHER = 'Hp3k' + 'Wd8Ns5Qa1Xc7Jv2Mf';
const THIRD = 'Jd4f' + 'Gh8Kl1Zx5Cv9Bn3M';

const masking = (values: string[] = []): Masking => {
  const known = new KnownValues();
  for (const v of values) known.add(v);
  return { known, version: 1, covered: true, full: false };
};
const grow = (m: Masking, values: string[]): Masking => {
  for (const v of values) m.known.add(v);
  return { ...m, version: m.version + 1 };
};
const text = (t: string, cut = false): EntryText => ({ kind: 'text', text: t, cut });
/** The stream set every entry here was masked with: one that taught nothing. */
const S: StreamCovered = { id: 's', covered: 0 };
/** A view's StreamRemask, its stream's set known (learn). */
const remaskOf = (m: Masking, now?: () => number): StreamRemask => {
  const r = new StreamRemask(m, now);
  r.learn({ id: 's', from: 0, values: [], size: 0, covered: 0 });
  return r;
};
/** Whether a value, learned after an entry was masked, holds it back. */
const holds = (entry: EntryText, value: string): boolean => {
  const m = masking();
  const r = remaskOf(m);
  r.put(0, entry, askedNow(m), S);
  r.advance(grow(m, [value]));
  return r.heldAs(0) === 'checking';
};

describe('valueRuns', () => {
  it('gives every run of 8 or more, else the longest of 4 or more, else none', () => {
    expect(valueRuns('acct-Zr5Nd3Gb-7Tc1Wq9Xa2')).toEqual(['Zr5Nd3Gb', '7Tc1Wq9Xa2']);
    expect(valueRuns('ab-cdefg-hi')).toEqual(['cdefg']);
    expect(valueRuns('ab-cd-ef')).toBeUndefined();
    expect(valueRuns('')).toBeUndefined();
  });
});

describe('what a new value holds back', () => {
  it('holds an entry it shows in, as is, joined to other text, percent-encoded or in a form', () => {
    expect(holds(text(`hello ${TOKEN}`), TOKEN)).toBe(true);
    expect(holds(text(`id-${TOKEN}-x`), TOKEN)).toBe(true);
    const encoded = 'a/b+c=' + TOKEN;
    expect(holds(text(encodeURIComponent(encoded)), encoded)).toBe(true);
    expect(holds(text(`q=a+b+${TOKEN}`), `a b ${TOKEN}`)).toBe(true);
  });

  it('holds one whose middle was already hidden as another value, by its other runs', () => {
    const value = `acct-${OTHER}-Zr5Nd3Gb7Tc1`;
    expect(holds(text('hello acct-[redacted]-Zr5Nd3Gb7Tc1 bye'), value)).toBe(true);
  });

  it('holds text that escapes a letter or digit, which breaks a run', () => {
    expect(holds(text('a %41 b'), TOKEN)).toBe(true);
    expect(holds(text('a \\u0061 b'), TOKEN)).toBe(true);
    // Escapes of other characters don't.
    expect(holds(text('a %20 %3D \\u0020 b'), TOKEN)).toBe(false);
  });

  it('holds a cut entry ending in the start of a value, and not one that isn’t cut', () => {
    const start = `see ${TOKEN.slice(0, 12)}`;
    expect(holds(text(start, true), TOKEN)).toBe(true);
    expect(holds(text(start, false), TOKEN)).toBe(false);
  });

  it('looks bytes up as they are, and holds what it can’t read', () => {
    expect(holds({ kind: 'bytes', text: `\u0000\u0001${TOKEN}ÿ`, cut: false }, TOKEN)).toBe(true);
    expect(holds({ kind: 'bytes', text: '\u0000\u0001ÿ', cut: false }, TOKEN)).toBe(false);
    expect(holds({ kind: 'unknown' }, TOKEN)).toBe(true);
    expect(holds({ kind: 'none' }, TOKEN)).toBe(false);
  });

  it('leaves an entry the value isn’t in, or is only partly in', () => {
    expect(holds(text('hello there'), TOKEN)).toBe(false);
    expect(holds(text(`hello ${TOKEN.slice(0, 6)} there`), TOKEN)).toBe(false);
    expect(holds(text('hello [redacted]'), TOKEN)).toBe(false);
  });

  it('mayShow is false for no values, and true for a value with no run to look up', () => {
    expect(mayShow(text(TOKEN), { runs: [], set: new KnownValues() })).toBe(false);
    expect(mayShow(text('nothing here'), { runs: [undefined], set: new KnownValues() })).toBe(true);
    expect(mayShow({ kind: 'none' }, { runs: [undefined], set: new KnownValues() })).toBe(false);
  });

  it('doesn’t count an escape in bytes, which show as bytes, not text', () => {
    expect(holds({ kind: 'bytes', text: 'a %41 \\u0061 b', cut: false }, TOKEN)).toBe(false);
  });
});

describe('valueLeft', () => {
  const known = (values: string[]) => masking(values).known;
  it('finds a known value standing alone, and not one hidden or joined to a hidden one', () => {
    expect(valueLeft(text(`a ${TOKEN} b`), known([TOKEN]))).toBe(true);
    expect(valueLeft(text('a [redacted] b'), known([TOKEN]))).toBe(false);
    // A short value standing alone only because a value joined to it was hidden.
    const short = 'Kp4W' + 'n8Rt2';
    expect(valueLeft(text(`[redacted]${short} b`), known([short]))).toBe(false);
    expect(valueLeft(text(`a ${short} b`), known([short]))).toBe(true);
  });
  it('isn’t checked for anything but text, or text over 128 KB', () => {
    expect(valueLeft({ kind: 'bytes', text: TOKEN, cut: false }, known([TOKEN]))).toBe(false);
    expect(valueLeft(text(`${'x '.repeat(70_000)}${TOKEN}`), known([TOKEN]))).toBe(false);
  });
});

describe('StreamRemask', () => {
  it('holds only the entries a new value shows in, and keeps them held until asked for again', () => {
    let m = masking();
    const r = remaskOf(m);
    const asked = askedNow(m);
    r.put(1, text(`a ${TOKEN}`), asked, S);
    r.put(2, text('plain'), asked, S);
    r.put(3, { kind: 'none' }, asked, S);
    m = grow(m, [TOKEN]);
    expect(r.advance(m)).toBe(true);
    expect([1, 2, 3].map((i) => r.heldAs(i))).toEqual(['checking', undefined, undefined]);
    expect(r.due(500)).toEqual([1]);
    // Another value, in neither: nothing changes, and 1 stays held.
    expect(r.advance(grow(m, [OTHER]))).toBe(false);
    expect(r.heldAs(1)).toBe('checking');
    // Its answer, masked with the token, lands: shown again.
    r.put(1, text('a [redacted]'), askedNow(m), S, true);
    expect(r.heldAs(1)).toBeUndefined();
    expect(r.due(500)).toEqual([]);
  });

  it('looks each value up once: an entry held is not looked up again, nor one already checked', () => {
    let m = masking();
    const r = remaskOf(m);
    const asked = askedNow(m);
    r.put(1, text(`a ${TOKEN}`), asked, S);
    m = grow(m, [TOKEN]);
    r.advance(m);
    // The same values again: nothing to do.
    expect(r.advance(m)).toBe(false);
    expect(r.advance({ ...m, version: m.version + 1 })).toBe(false);
  });

  it('looks an entry masked before the mark up for the values between, once it lands', () => {
    let m = masking();
    const r = remaskOf(m);
    const before = askedNow(m);
    m = grow(m, [TOKEN]);
    r.advance(m);
    // Asked for before the token was known, landing after: held.
    r.put(5, text(`late ${TOKEN}`), before, S);
    r.put(6, text('late plain'), before, S);
    expect(r.heldAs(5)).toBe('checking');
    expect(r.heldAs(6)).toBeUndefined();
    // Asked for after: not looked up for it.
    r.put(7, text(`odd ${TOKEN}`), askedNow(m), S);
    expect(r.heldAs(7)).toBeUndefined();
  });

  it('looks an entry landing behind more than a page of new values up for all of them', () => {
    let m = masking();
    const r = remaskOf(m);
    const before = askedNow(m);
    // Over 1 MB of new values: listed a page at a time.
    const many = Array.from({ length: 3_000 }, (_, i) => `v${i}${'Qw8Zx1Yb6nRt'.repeat(30)}`);
    m = grow(m, many);
    r.advance(m);
    r.put(1, text('plain'), before, S);
    r.put(2, text(`has the last ${many.at(-1)}`), before, S);
    expect([r.heldAs(1), r.heldAs(2)]).toEqual([undefined, 'checking']);
  });

  it('doesn’t look a held entry up again for later values', () => {
    let m = masking();
    const r = remaskOf(m);
    let reads = 0;
    const counted: EntryText = {
      kind: 'text',
      cut: false,
      get text() {
        reads++;
        return `a ${TOKEN}`;
      },
    };
    r.put(1, counted, askedNow(m), S);
    m = grow(m, [TOKEN]);
    r.advance(m);
    expect(r.heldAs(1)).toBe('checking');
    const after = reads;
    r.advance(grow(m, [OTHER]));
    r.advance(grow(m, [THIRD]));
    expect(reads).toBe(after);
  });

  it('holds an entry masked with another set, and holds everything when it can’t list what’s new', () => {
    const m = masking();
    const r = remaskOf(m);
    const other = masking([TOKEN]);
    r.put(1, text('plain'), askedNow(other), S);
    expect(r.heldAs(1)).toBe('checking');
    r.put(2, { kind: 'none' }, askedNow(other), S);
    expect(r.heldAs(2)).toBeUndefined();
  });

  it('on a new set, looks up only what the old one lacked or hadn’t looked up', () => {
    let m = masking([TOKEN]);
    const r = remaskOf(m);
    const asked = askedNow(m);
    r.put(1, text(`has the old ${TOKEN}`), asked, S);
    r.put(2, text(`has the new ${OTHER}`), asked, S);
    r.put(3, text(`has the unchecked ${THIRD}`), asked, S);
    r.put(4, text('plain'), asked, S);
    // The old set learns THIRD, not yet looked up; then a rebuild brings a new set with the token and OTHER.
    m.known.add(THIRD);
    m = { known: masking([TOKEN, OTHER]).known, version: 9, covered: true, full: false };
    expect(r.advance(m)).toBe(true);
    expect([1, 2, 3, 4].map((i) => r.heldAs(i))).toEqual([undefined, 'checking', 'checking', undefined]);
  });

  it('looks every entry up for more than a page of new values, and a rebuilt set over a page', () => {
    let m = masking();
    const r = remaskOf(m);
    r.put(1, text('plain'), askedNow(m), S);
    r.put(2, text(`x ${TOKEN}`), askedNow(m), S);
    const many = Array.from({ length: 3_000 }, (_, i) => `v${i}${'Qw8Zx1Yb6nRt'.repeat(30)}`);
    m = grow(m, many);
    r.advance(m);
    expect([r.heldAs(1), r.heldAs(2)]).toEqual([undefined, undefined]);
    // A rebuild: the same 1.2 MB plus the token. Only the entry holding it is held.
    const rebuilt = masking([...many, TOKEN]);
    r.advance(rebuilt);
    expect([r.heldAs(1), r.heldAs(2)]).toEqual([undefined, 'checking']);
  });

  it('works through too many lookups in slices, holding each until its turn, and releases misses', () => {
    let m = masking();
    // Each look at the clock moves it 3 ms, as each lookup takes time.
    let clock = 0;
    const r = remaskOf(m, () => (clock += 3));
    const asked = askedNow(m);
    // Enough text that one value's lookups are over the budget.
    const big = 'w'.repeat(Math.ceil(LOOKUP_BUDGET / 40));
    for (let i = 0; i < 50; i++) r.put(i, text(i === 7 ? `${big} ${TOKEN}` : big), asked, S);
    m = grow(m, [TOKEN]);
    expect(r.advance(m)).toBe(true);
    expect(r.working).toBe(true);
    expect(r.heldAs(3)).toBe('checking');
    // Not asked for again while waiting its turn.
    expect(r.due(500)).toEqual([]);
    // Each slice stops once its 8 ms are up.
    let slices = 0;
    while (r.working) {
      r.work();
      slices++;
    }
    expect(slices).toBeGreaterThan(10);
    expect(r.heldAs(3)).toBeUndefined();
    expect(r.heldAs(7)).toBe('checking');
    expect(r.due(500)).toEqual([7]);
  });

  it('asks for at most `max` held entries, lowest first, and forgets dropped ones', () => {
    let m = masking();
    const r = remaskOf(m);
    const asked = askedNow(m);
    for (const i of [9, 3, 5, 1]) r.put(i, text(`x ${TOKEN}`), asked, S);
    m = grow(m, [TOKEN]);
    r.advance(m);
    expect(r.due(2)).toEqual([1, 3]);
    r.drop([1, 9]);
    expect(r.due(500)).toEqual([3, 5]);
    expect(r.heldAs(1)).toBeUndefined();
    r.clear();
    expect(r.due(500)).toEqual([]);
  });

  it('shows an entry as not checked after MAX_TRIES failed asks in a row, and an answer clears it', () => {
    let m = masking();
    const r = remaskOf(m);
    r.put(1, text(`a ${TOKEN}`), askedNow(m), S);
    r.put(2, text(`b ${TOKEN}`), askedNow(m), S);
    m = grow(m, [TOKEN]);
    r.advance(m);
    for (let i = 1; i < MAX_TRIES; i++) r.failed([1, 2]);
    expect([r.heldAs(1), r.heldAs(2)]).toEqual(['checking', 'checking']);
    // Entry 2 is answered: its count starts again.
    r.put(2, text('b [redacted]'), askedNow(m), S, true);
    r.failed([1, 2]);
    expect([r.heldAs(1), r.heldAs(2)]).toEqual(['unchecked', undefined]);
    expect(r.due(500)).toEqual([]);
    // A later answer shows it again.
    r.put(1, text('a [redacted]'), askedNow(m), S, true);
    expect(r.heldAs(1)).toBeUndefined();
    // Entry 2, held again by a later value, counts its failures from none.
    r.put(2, text(`b ${OTHER}`), askedNow(m), S, true);
    m = grow(m, [OTHER]);
    r.advance(m);
    r.failed([2]);
    expect(r.heldAs(2)).toBe('checking');
  });

  it('keeps an entry whose answer hid less as left, not asked for again', () => {
    let m = masking();
    const r = remaskOf(m);
    r.put(1, text(`a ${TOKEN}`), askedNow(m), S);
    m = grow(m, [TOKEN]);
    r.advance(m);
    r.keepLeft(1);
    expect(r.heldAs(1)).toBe('left');
    expect(r.due(500)).toEqual([]);
  });

  it('marks an entry asked for again that still holds a known value, until an answer without it', () => {
    let m = masking();
    const r = remaskOf(m);
    r.put(1, text(`a ${TOKEN}`), askedNow(m), S);
    m = grow(m, [TOKEN]);
    r.advance(m);
    // The backend didn't know it: the answer still has it.
    r.put(1, text(`a ${TOKEN}`), askedNow(m), S, true);
    expect(r.heldAs(1)).toBe('left');
    expect(r.due(500)).toEqual([]);
    r.put(1, text('a [redacted]'), askedNow(m), S, true);
    expect(r.heldAs(1)).toBeUndefined();
    // Not checked for one that wasn't asked for again.
    r.put(2, text(`b ${TOKEN}`), askedNow(m), S);
    expect(r.heldAs(2)).toBeUndefined();
  });
});

describe('values the stream itself taught', () => {
  /** An answer's list of the stream's values. */
  const L = (id: string, from: number, values: string[], size = from + values.length): StreamLearned => ({
    id,
    from,
    values,
    size,
    covered: size,
  });
  const at = (id: string, covered: number): StreamCovered => ({ id, covered });
  /** A view on set `id`, which has taught `values`. */
  const viewOn = (id: string, values: string[] = []) => {
    const m = masking();
    const r = new StreamRemask(m);
    r.learn(L(id, 0, values));
    return { m, r, asked: askedNow(m) };
  };

  it('holds only an entry shown before a later page taught a value in it, not the page’s own', () => {
    const { r, asked } = viewOn('A');
    r.put(1, text(`hello ${TOKEN}`), asked, at('A', 0));
    r.put(2, text('plain'), asked, at('A', 0));
    r.put(3, { kind: 'none' }, asked, at('A', 0));
    expect(r.learn(L('A', 0, [TOKEN]))).toBe(true);
    r.put(4, text('{"token":"[redacted]"}'), asked, at('A', 1));
    expect([1, 2, 3, 4].map((i) => r.heldAs(i))).toEqual(['checking', undefined, undefined, undefined]);
    expect(r.due(10)).toEqual([1]);
    expect(r.learnAsk()).toEqual({ id: 'A', since: 1 });
    // Asked for again: masked with it, shown.
    r.put(1, text('hello [redacted]'), asked, at('A', 1), true);
    expect(r.heldAs(1)).toBeUndefined();
  });

  it('holds nothing for a value in no entry, and never looks a value up twice', () => {
    const { r, asked } = viewOn('A');
    let reads = 0;
    const counted: EntryText = {
      kind: 'text',
      cut: false,
      get text() {
        reads++;
        return 'plain words';
      },
    };
    r.put(1, counted, asked, at('A', 0));
    r.learn(L('A', 0, [TOKEN]));
    expect(r.heldAs(1)).toBeUndefined();
    expect(r.due(10)).toEqual([]);
    const after = reads;
    // The same list again (another answer sent from the same place): nothing new to look up.
    expect(r.learn(L('A', 0, [TOKEN]))).toBe(false);
    expect(reads).toBe(after);
    expect(r.learnAsk()).toEqual({ id: 'A', since: 1 });
    r.learn(L('A', 1, [OTHER]));
    expect(reads).toBeGreaterThan(after);
    const twice = reads;
    r.learn(L('A', 1, [OTHER]));
    expect(reads).toBe(twice);
  });

  it('places values by where they start: a gap or an overlap adds only what’s new', () => {
    const { r } = viewOn('A', [TOKEN]);
    expect(r.learn(L('A', 3, [THIRD]))).toBe(false);
    expect(r.learnAsk()).toEqual({ id: 'A', since: 1 });
    r.learn(L('A', 0, [TOKEN, OTHER]));
    expect(r.learnAsk()).toEqual({ id: 'A', since: 2 });
  });

  it('looks an entry up for a value the new set learns later, whatever the old set’s size (B1)', () => {
    const { r, asked } = viewOn('A', ['Aa1Bb2Cc3Dd4', 'Ee5Ff6Gg7Hh8', 'Ii9Jj0Kk1Ll2']);
    r.put(1, text(`hello ${TOKEN}`), asked, at('A', 3));
    r.put(2, text('plain'), asked, at('A', 3));
    // Taught again with less: a smaller set, under a new id.
    r.learn(L('B', 0, ['Mm3Nn4Oo5Pp6', 'Qq7Rr8Ss9Tt0']));
    expect([r.heldAs(1), r.heldAs(2)]).toEqual([undefined, undefined]);
    // Its position 2: below the old set's size.
    r.learn(L('B', 2, [TOKEN]));
    expect([r.heldAs(1), r.heldAs(2)]).toEqual(['checking', undefined]);
  });

  it('holds every earlier entry when a new set’s list is cut, and they come back shown once caught up', () => {
    const { r, asked } = viewOn('A', [OTHER]);
    r.put(1, text('plain'), asked, at('A', 1));
    r.put(2, text('words'), asked, at('A', 1));
    r.learn(L('B', 0, [OTHER], 3));
    expect([r.heldAs(1), r.heldAs(2)]).toEqual(['checking', 'checking']);
    expect(r.learnAsk()).toEqual({ id: 'B', since: 1 });
    // The ask again catches up, and its answers were masked with all of them.
    r.learn(L('B', 1, [TOKEN, THIRD]));
    r.put(1, text('plain'), asked, at('B', 3), true);
    r.put(2, text('words'), asked, at('B', 3), true);
    expect([r.heldAs(1), r.heldAs(2)]).toEqual([undefined, undefined]);
    expect(r.due(10)).toEqual([]);
  });

  it('holds an entry that arrives behind, and shows it once the window has every value', () => {
    const { r, asked } = viewOn('A');
    r.learn(L('A', 0, [OTHER], 2));
    r.put(1, text('plain'), asked, at('A', 1));
    expect(r.heldAs(1)).toBe('checking');
    r.learn(L('A', 1, [TOKEN]));
    r.put(1, text('plain'), asked, at('A', 2), true);
    expect(r.heldAs(1)).toBeUndefined();
  });

  it('looks up values a new set has that the one being left lacked, not those seen before (B2)', () => {
    const { r, asked } = viewOn('A', [TOKEN]);
    r.put(1, text('plain'), asked, at('A', 1));
    // Lost, taught again without the token.
    r.learn(L('B', 0, []));
    r.put(2, text(`hello ${TOKEN}`), asked, at('B', 0));
    // Seen before but not in this set: it can't be hidden by asking again, so noted as left.
    expect(r.heldAs(2)).toBe('left');
    // Lost again, taught everything kept: the token is back. Looked up, though seen before.
    r.learn(L('C', 0, [TOKEN]));
    expect(r.heldAs(2)).toBe('checking');
    expect(r.heldAs(1)).toBeUndefined();
  });

  it('is sound when an answer from a set already left arrives late, from the start', () => {
    const { r, asked } = viewOn('B', [TOKEN]);
    r.put(1, text('plain'), asked, at('B', 1));
    r.learn(L('A', 0, []));
    r.put(2, text(`hi ${TOKEN}`), asked, at('A', 0));
    expect(r.heldAs(2)).toBe('left');
    r.learn(L('B', 0, [TOKEN]));
    expect(r.heldAs(2)).toBe('checking');
    expect(r.heldAs(1)).toBeUndefined();
  });

  it('ignores a set it left that answers from partway, holding its entries', () => {
    const { r, asked } = viewOn('A', [TOKEN]);
    r.learn(L('B', 0, [TOKEN]));
    expect(r.learn(L('A', 1, [OTHER]))).toBe(false);
    expect(r.learnAsk()).toEqual({ id: 'B', since: 1 });
    r.put(1, text('plain'), asked, at('A', 2));
    expect(r.heldAs(1)).toBe('checking');
  });

  it('looks up an entry masked before part of its answer’s list was learned', () => {
    const { r, asked } = viewOn('A', [OTHER, TOKEN]);
    r.put(1, text(`hi ${TOKEN}`), asked, at('A', 1));
    r.put(2, text('plain'), asked, at('A', 1));
    expect([r.heldAs(1), r.heldAs(2)]).toEqual(['checking', undefined]);
  });

  it('looks the stream’s values up whatever the window’s check decides, and in an entry waiting its turn (S3)', () => {
    let m = masking();
    const r = new StreamRemask(m);
    r.learn(L('A', 0, []));
    const asked = askedNow(m);
    const big = 'w'.repeat(Math.ceil(LOOKUP_BUDGET / 40));
    // Enough entries that the window's one value is over the budget.
    const texts = (i: number): string => (i === 1 ? `${big} ${OTHER}` : i === 3 ? `${big} ${TOKEN}` : big);
    for (let i = 1; i <= 50; i++) r.put(i, text(texts(i)), asked, at('A', 0));
    // The window learns a value: too many lookups, so all wait their turn.
    m = grow(m, [TOKEN]);
    r.advance(m);
    expect(r.working).toBe(true);
    // Meanwhile the stream teaches another: added to what each waits for, not in place of it.
    r.learn(L('A', 0, [OTHER]));
    while (r.working) r.work();
    expect([r.heldAs(1), r.heldAs(2), r.heldAs(3)]).toEqual(['checking', undefined, 'checking']);
  });

  it('looks the stream’s values up in slices when there are too many lookups at once', () => {
    const { r, asked } = viewOn('A');
    const big = 'w'.repeat(Math.ceil(LOOKUP_BUDGET / 40));
    for (let i = 1; i <= 50; i++) r.put(i, text(i === 4 ? `${big} ${TOKEN}` : big), asked, at('A', 0));
    r.learn(L('A', 0, [TOKEN]));
    expect(r.working).toBe(true);
    expect(r.heldAs(2)).toBe('checking');
    while (r.working) r.work();
    expect([r.heldAs(2), r.heldAs(4)]).toEqual([undefined, 'checking']);
  });

  it('looks an entry up for both the stream’s values and the window’s when each is too many at once', () => {
    let m = masking();
    const r = new StreamRemask(m);
    r.learn(L('A', 0, [OTHER]));
    const before = askedNow(m);
    m = grow(m, [TOKEN]);
    r.advance(m);
    // One entry with more text than the budget, masked before either value.
    const big = 'w'.repeat(LOOKUP_BUDGET + 10);
    r.put(1, text(`${big} ${OTHER}`), before, at('A', 0));
    expect(r.working).toBe(true);
    while (r.working) r.work();
    expect(r.heldAs(1)).toBe('checking');
  });

  it('holds an entry from an answer without word of its set, then after a few gives up as not checked (S4)', () => {
    const { r, asked } = viewOn('A');
    for (let i = 1; i < MAX_TRIES; i++) {
      r.put(1, text('plain'), asked, undefined, true);
      expect(r.heldAs(1)).toBe('checking');
    }
    r.put(1, text('plain'), asked, undefined, true);
    expect(r.heldAs(1)).toBe('unchecked');
    expect(r.due(10)).toEqual([]);
    // A hidden entry needs no word.
    r.put(2, { kind: 'none' }, asked, undefined);
    expect(r.heldAs(2)).toBeUndefined();
  });

  it('holds every entry with text when it doesn’t know the set yet, and starts over on clear', () => {
    const m = masking();
    const r = new StreamRemask(m);
    expect(r.learnAsk()).toEqual({ since: 0 });
    r.put(1, text('plain'), askedNow(m), at('A', 0));
    expect(r.heldAs(1)).toBe('checking');
    r.learn(L('A', 0, [TOKEN]));
    expect(r.learnAsk()).toEqual({ id: 'A', since: 1 });
    r.clear();
    expect(r.learnAsk()).toEqual({ since: 0 });
    // Seen values go with it: no longer a reason to note an entry as left.
    r.learn(L('B', 0, []));
    r.put(2, text(`hi ${TOKEN}`), askedNow(m), at('B', 0));
    expect(r.heldAs(2)).toBeUndefined();
  });

  it('doesn’t ask again for an entry kept as left across a new set until the set has news', () => {
    const { r, asked } = viewOn('A', [TOKEN]);
    r.put(5, text(`has ${TOKEN}`), asked, at('A', 0));
    expect(r.heldAs(5)).toBe('checking');
    // Lost and made again while it was asked for; the answer hid less.
    r.learn(L('B', 0, []));
    r.keepLeft(5);
    for (let i = 0; i < 5; i++) r.learn(L('B', 0, []));
    expect(r.due(10)).toEqual([]);
    expect(r.heldAs(5)).toBe('left');
    // The set has the value again: asked for once more.
    r.learn(L('B', 0, [TOKEN]));
    expect(r.due(10)).toEqual([5]);
  });

  it('doesn’t ask again for an entry given up as not checked until the set has news', () => {
    const { r, asked } = viewOn('A');
    for (let i = 0; i < MAX_TRIES; i++) r.put(1, text('plain'), asked, undefined, true);
    expect(r.heldAs(1)).toBe('unchecked');
    for (let i = 0; i < 5; i++) r.learn(L('A', 0, []));
    expect(r.due(10)).toEqual([]);
    r.learn(L('A', 0, [TOKEN]));
    expect(r.due(10)).toEqual([1]);
  });

  it('notes an entry with a seen value the set lacks as left, however long or joined (S1)', () => {
    const { r, asked } = viewOn('A', [TOKEN]);
    r.learn(L('B', 0, []));
    const long = 'x'.repeat(200 * 1024);
    r.put(1, text(`${long} ${TOKEN}`), asked, at('B', 0), true);
    r.put(2, text(`[redacted]${TOKEN}`), asked, at('B', 0), true);
    r.put(3, text('plain'), asked, at('B', 0), true);
    expect([r.heldAs(1), r.heldAs(2), r.heldAs(3)]).toEqual(['left', 'left', undefined]);
  });
});

describe('one lookup budget until the window draws', () => {
  /** Values made at run time, each one run of letters and digits. */
  const values = (n: number, tag: string): string[] =>
    Array.from({ length: n }, (_, i) => `${tag}${i.toString(36).padStart(4, '0')}Qx7Lw2Mz9`);
  // 600 values looked up in 30,000 characters: 60% of the budget.
  const MANY = values(600, 'Vb');
  const SIZE = Math.ceil((LOOKUP_BUDGET * 0.6) / MANY.length);
  const filler = (tail = ''): EntryText => text(`${'w'.repeat(SIZE - tail.length - 1)} ${tail}`);
  const L = (id: string, from: number, vals: string[], size = from + vals.length): StreamLearned => ({
    id,
    from,
    values: vals,
    size,
    covered: size,
  });
  /** A StreamRemask whose budget starts again only when the test ends the turn. */
  const turns = (m: Masking) => {
    const queued: Array<() => void> = [];
    const r = new StreamRemask(m, undefined, (fn) => queued.push(fn));
    r.learn(L('A', 0, []));
    return { r, end: () => queued.splice(0).forEach((fn) => fn()) };
  };

  it('shares one budget across a page of entries: the rest wait their turn, held, then misses are shown', () => {
    const m = masking();
    const before = askedNow(m);
    const { r } = turns(m);
    r.advance(grow(m, MANY));
    // Each was masked before the window learned them: 60% of the budget each.
    r.put(1, filler(), before, { id: 'A', covered: 0 });
    expect(r.working).toBe(false);
    r.put(2, filler(MANY[7]), before, { id: 'A', covered: 0 });
    r.put(3, filler(), before, { id: 'A', covered: 0 });
    expect(r.working).toBe(true);
    expect([r.heldAs(1), r.heldAs(2), r.heldAs(3)]).toEqual([undefined, 'checking', 'checking']);
    while (r.working) r.work();
    expect([r.heldAs(2), r.heldAs(3)]).toEqual(['checking', undefined]);
  });

  it('gives each turn a budget of its own', () => {
    const m = masking();
    const before = askedNow(m);
    const { r, end } = turns(m);
    r.advance(grow(m, MANY));
    for (let i = 1; i <= 3; i++) {
      r.put(i, filler(), before, { id: 'A', covered: 0 });
      end();
    }
    expect(r.working).toBe(false);
    expect([r.heldAs(1), r.heldAs(2), r.heldAs(3)]).toEqual([undefined, undefined, undefined]);
  });

  it('starts the budget again once the window has had a chance to draw, by default', async () => {
    const m = masking();
    const before = askedNow(m);
    const r = new StreamRemask(m);
    r.learn(L('A', 0, []));
    r.advance(grow(m, MANY));
    r.put(1, filler(), before, { id: 'A', covered: 0 });
    r.put(2, filler(), before, { id: 'A', covered: 0 });
    expect(r.heldAs(2)).toBe('checking');
    await new Promise((resolve) => setTimeout(resolve, 0));
    r.put(3, filler(), before, { id: 'A', covered: 0 });
    expect(r.heldAs(3)).toBeUndefined();
  });

  it('shares it between the window’s values, the stream’s and each entry', () => {
    const m = masking();
    const { r, end } = turns(m);
    const asked = askedNow(m);
    r.put(1, filler(), asked, { id: 'A', covered: 0 });
    r.put(2, filler(), asked, { id: 'A', covered: 0 });
    end();
    // The window learns values: 2 × 60% at once is over the budget, so both wait.
    r.advance(grow(m, MANY));
    expect([r.heldAs(1), r.heldAs(2)]).toEqual(['checking', 'checking']);
    while (r.working) r.work();
    end();
    // The stream's own values: 2 × 40% at once, then one more entry behind them, 40% more.
    r.learn(L('A', 0, MANY.slice(0, 400)));
    expect(r.working).toBe(false);
    r.put(3, filler(), askedNow(m), { id: 'A', covered: 0 });
    expect(r.working).toBe(true);
    expect(r.heldAs(3)).toBe('checking');
  });

  it('doesn’t count lookups done in slices against the budget', () => {
    const m = masking();
    const before = askedNow(m);
    const { r, end } = turns(m);
    r.advance(grow(m, MANY));
    for (let i = 1; i <= 4; i++) r.put(i, filler(), before, { id: 'A', covered: 0 });
    end();
    while (r.working) r.work();
    r.put(5, filler(), before, { id: 'A', covered: 0 });
    expect(r.working).toBe(false);
    expect(r.heldAs(5)).toBeUndefined();
  });

  it('looks a seen value the set lacks up in slices past the budget: held meanwhile, never noted as left unfound', () => {
    const m = masking();
    const { r } = turns(m);
    const asked = askedNow(m);
    // Seen, then a new set without them: 600 orphans.
    r.learn(L('B', 0, MANY));
    r.learn(L('C', 0, []));
    r.put(1, filler(), asked, { id: 'C', covered: 0 });
    r.put(2, filler(), asked, { id: 'C', covered: 0 });
    r.put(3, filler(MANY[5]), asked, { id: 'C', covered: 0 });
    expect([r.heldAs(1), r.heldAs(2), r.heldAs(3)]).toEqual([undefined, 'checking', 'checking']);
    while (r.working) r.work();
    expect([r.heldAs(2), r.heldAs(3)]).toEqual([undefined, 'left']);
    expect(r.due(10)).toEqual([]);
  });

  it('counts the window’s values learned after a page against the same turn’s budget', () => {
    const m = masking();
    const { r, end } = turns(m);
    const asked = askedNow(m);
    r.put(1, filler(), asked, { id: 'A', covered: 0 });
    end();
    // The stream's own values: 60% at once, then the window's, 60% more, in the same turn.
    r.learn(L('A', 0, MANY));
    expect(r.working).toBe(false);
    r.advance(grow(m, values(600, 'Kc')));
    expect(r.working).toBe(true);
    expect(r.heldAs(1)).toBe('checking');
    while (r.working) r.work();
    expect(r.heldAs(1)).toBeUndefined();
  });

  it('keeps an entry waiting for orphans as it was when they didn’t change: not asked for again on a miss', () => {
    const m = masking();
    const { r } = turns(m);
    const asked = askedNow(m);
    r.learn(L('B', 0, MANY));
    r.learn(L('C', 0, []));
    r.put(1, filler(), asked, { id: 'C', covered: 0 });
    r.put(2, filler(), asked, { id: 'C', covered: 0 });
    expect(r.working).toBe(true);
    // The set learns another value: the orphans are the same.
    r.learn(L('C', 0, [THIRD]));
    while (r.working) r.work();
    expect(r.heldAs(2)).toBeUndefined();
    expect(r.due(10)).toEqual([]);
  });

  it('notes an entry left at once when its orphans alone are more than the whole budget', () => {
    const m = masking();
    const { r } = turns(m);
    const asked = askedNow(m);
    r.learn(L('B', 0, MANY));
    r.learn(L('C', 0, []));
    // 600 orphans in 60,000 characters: 120% of the budget, so it can't be told.
    r.put(1, text('w'.repeat(SIZE * 2)), asked, { id: 'C', covered: 0 });
    expect(r.working).toBe(false);
    expect(r.heldAs(1)).toBe('left');
  });

  it('notes an entry left when it’s waiting its turn and an answer hides less', () => {
    const m = masking();
    const before = askedNow(m);
    const { r } = turns(m);
    r.advance(grow(m, MANY));
    r.put(1, filler(), before, { id: 'A', covered: 0 });
    r.put(2, filler(), before, { id: 'A', covered: 0 });
    expect(r.heldAs(2)).toBe('checking');
    r.keepLeft(2);
    expect(r.heldAs(2)).toBe('left');
    while (r.working) r.work();
    expect(r.heldAs(2)).toBe('left');
    expect(r.due(10)).toEqual([]);
  });

  it('shares the budget between an entry’s own lookups: orphans at once, the window’s values after', () => {
    const m = masking();
    const before = askedNow(m);
    const { r } = turns(m);
    r.learn(L('B', 0, MANY));
    r.learn(L('C', 0, []));
    r.advance(grow(m, values(600, 'Kc')));
    // One entry: 60% for the orphans, then 60% for the window's values, past the budget.
    r.put(1, filler(), before, { id: 'C', covered: 0 });
    expect(r.working).toBe(true);
    expect(r.heldAs(1)).toBe('checking');
    while (r.working) r.work();
    expect(r.heldAs(1)).toBeUndefined();
  });

  it('works an entry waiting for both kinds: a window value found holds it, an orphan found notes it left', () => {
    const m = masking();
    const before = askedNow(m);
    const { r } = turns(m);
    const window = values(600, 'Kc');
    r.learn(L('B', 0, MANY));
    r.learn(L('C', 0, []));
    r.advance(grow(m, window));
    r.put(9, filler(), before, { id: 'C', covered: 0 });
    // Past the budget: each waits for the orphans and the window's values.
    r.put(1, filler(window[3]), before, { id: 'C', covered: 0 });
    r.put(2, filler(MANY[3]), before, { id: 'C', covered: 0 });
    expect([r.heldAs(1), r.heldAs(2)]).toEqual(['checking', 'checking']);
    while (r.working) r.work();
    expect([r.heldAs(1), r.heldAs(2)]).toEqual(['checking', 'left']);
    expect(r.due(10)).toEqual([1]);
  });

  it('holds an entry waiting for orphans that are all gone meanwhile, to be asked for again', () => {
    const m = masking();
    const { r } = turns(m);
    const asked = askedNow(m);
    r.learn(L('B', 0, MANY));
    r.learn(L('C', 0, []));
    r.put(1, filler(), asked, { id: 'C', covered: 0 });
    r.put(2, filler(), asked, { id: 'C', covered: 0 });
    // The set is taught every one of them again: none lacking.
    r.learn(L('C', 0, MANY));
    while (r.working) r.work();
    expect(r.heldAs(2)).toBe('checking');
    expect(r.due(10)).toContain(2);
  });

  it('looks an entry put again afresh, not for what it waited for before', () => {
    const m = masking();
    const { r, end } = turns(m);
    const asked = askedNow(m);
    r.learn(L('B', 0, MANY));
    r.learn(L('C', 0, []));
    r.put(1, filler(), asked, { id: 'C', covered: 0 });
    r.put(2, filler(MANY[1]), asked, { id: 'C', covered: 0 });
    expect(r.heldAs(2)).toBe('checking');
    end();
    // Its answer, asked for again: masked, the orphan gone from it.
    r.put(2, text('hello [redacted]'), asked, { id: 'C', covered: 0 }, true);
    expect(r.working).toBe(false);
    expect(r.heldAs(2)).toBeUndefined();
  });

  it('holds an entry waiting for orphans that changed meanwhile, to be asked for again', () => {
    const m = masking();
    const { r } = turns(m);
    const asked = askedNow(m);
    r.learn(L('B', 0, MANY));
    r.learn(L('C', 0, []));
    r.put(1, filler(), asked, { id: 'C', covered: 0 });
    r.put(2, filler(), asked, { id: 'C', covered: 0 });
    expect(r.working).toBe(true);
    // The set is taught one of them again before the slice runs.
    r.learn(L('C', 0, [MANY[0]!]));
    while (r.working) r.work();
    expect(r.heldAs(2)).toBe('checking');
    expect(r.due(10)).toContain(2);
  });
});

describe('an entry noted as left by a value the set lacked', () => {
  const L = (id: string, from: number, vals: string[], size = from + vals.length): StreamLearned => ({
    id,
    from,
    values: vals,
    size,
    covered: size,
  });
  /** Entry 2 masked when the set's list was cut before a value it had seen: noted as left. */
  const leftEntry = () => {
    const m = masking();
    const r = new StreamRemask(m);
    const asked = askedNow(m);
    r.learn(L('A', 0, [TOKEN]));
    // Lost, taught again: its list cut before the token.
    r.learn(L('B', 0, [], 1));
    r.put(2, text(`hello ${TOKEN}`), asked, { id: 'B', covered: 1 });
    expect(r.heldAs(2)).toBe('left');
    return { r, asked };
  };

  it('is asked for again once the set catches up, and shown when its answer is masked', () => {
    const { r, asked } = leftEntry();
    r.learn(L('B', 0, [TOKEN]));
    expect(r.heldAs(2)).toBe('checking');
    expect(r.due(10)).toEqual([2]);
    r.put(2, text('hello [redacted]'), asked, { id: 'B', covered: 1 }, true);
    expect(r.heldAs(2)).toBeUndefined();
  });

  it('is asked for again when a new set has the value back', () => {
    const { r } = leftEntry();
    r.learn(L('C', 0, [TOKEN]));
    expect(r.heldAs(2)).toBe('checking');
  });

  it('stays left while the set still lacks it: other values, or more lacking, don’t release it', () => {
    const { r } = leftEntry();
    r.learn(L('B', 0, [OTHER]));
    expect(r.heldAs(2)).toBe('left');
    // A new set lacking both: more orphans, none gone.
    r.learn(L('C', 0, []));
    expect(r.heldAs(2)).toBe('left');
    expect(r.due(10)).toEqual([]);
  });

  it('stays left while another value it holds is still lacking... once one goes, it’s asked again', () => {
    const m = masking();
    const r = new StreamRemask(m);
    const asked = askedNow(m);
    r.learn(L('A', 0, [TOKEN, OTHER]));
    r.learn(L('B', 0, [], 2));
    r.put(2, text(`hello ${TOKEN} ${OTHER}`), asked, { id: 'B', covered: 2 });
    expect(r.heldAs(2)).toBe('left');
    r.learn(L('B', 0, [TOKEN]));
    // One is back: asked for again; the answer still shows the other, so it's noted left again.
    expect(r.heldAs(2)).toBe('checking');
    r.put(2, text(`hello [redacted] ${OTHER}`), asked, { id: 'B', covered: 2 }, true);
    expect(r.heldAs(2)).toBe('left');
    r.learn(L('B', 1, [OTHER]));
    expect(r.heldAs(2)).toBe('checking');
  });

  it('isn’t released when an answer kept it as left as well', () => {
    const { r } = leftEntry();
    r.keepLeft(2);
    r.learn(L('B', 0, [TOKEN]));
    expect(r.heldAs(2)).toBe('left');
    expect(r.due(10)).toEqual([]);
  });

  it('stays left when the answer asked for again hides less', () => {
    const { r } = leftEntry();
    r.learn(L('B', 0, [TOKEN]));
    expect(r.heldAs(2)).toBe('checking');
    r.keepLeft(2);
    expect(r.heldAs(2)).toBe('left');
    r.learn(L('B', 1, [THIRD]));
    expect(r.heldAs(2)).toBe('left');
  });

  it('is shown once an answer asked for again for another reason no longer holds the value', () => {
    const { r, asked } = leftEntry();
    // Asked for again (the window learned something, say) while the set still lacks the token.
    r.put(2, text('hello [redacted]'), asked, { id: 'B', covered: 1 }, true);
    expect(r.heldAs(2)).toBeUndefined();
  });

  it('notes the same value left again after a clear, when the set lacks it once more', () => {
    const { r, asked } = leftEntry();
    r.clear();
    r.learn(L('D', 0, [TOKEN]));
    r.learn(L('E', 0, []));
    r.put(4, text(`again ${TOKEN}`), asked, { id: 'E', covered: 0 });
    expect(r.heldAs(4)).toBe('left');
  });

  it('forgets why when dropped: a value back later asks for nothing', () => {
    const { r } = leftEntry();
    r.drop([2]);
    expect(r.heldAs(2)).toBeUndefined();
    r.learn(L('B', 0, [TOKEN]));
    expect(r.heldAs(2)).toBeUndefined();
    expect(r.due(10)).toEqual([]);
  });

  it('keeps counting the tries of an entry already held when it’s released', () => {
    const m = masking();
    const r = new StreamRemask(m);
    const asked = askedNow(m);
    r.learn(L('A', 0, [TOKEN]));
    r.learn(L('B', 0, []));
    // From a set the window doesn't know: held, one try counted; and the token lacking: left.
    r.put(2, text(`hello ${TOKEN}`), asked, { id: 'Z', covered: 0 });
    expect(r.heldAs(2)).toBe('checking');
    r.learn(L('B', 0, [TOKEN]));
    expect(r.heldAs(2)).toBe('checking');
    // Two more asks that couldn't check it make three: given up.
    r.failed([2]);
    r.failed([2]);
    expect(r.heldAs(2)).toBe('unchecked');
  });

  it('asks again for an entry given up as not checked, and left, once its orphan is back', () => {
    const m = masking();
    const r = new StreamRemask(m);
    const asked = askedNow(m);
    r.learn(L('A', 0, [TOKEN]));
    r.learn(L('B', 0, []));
    for (let i = 0; i < MAX_TRIES; i++) r.put(2, text(`hello ${TOKEN}`), asked, undefined);
    // Given up, and left: it says left.
    expect(r.heldAs(2)).toBe('left');
    expect(r.due(10)).toEqual([]);
    r.learn(L('B', 0, [TOKEN]));
    expect(r.due(10)).toEqual([2]);
  });
});

describe('adding up the lookups stops once past the budget', () => {
  const L = (id: string, from: number, vals: string[], size = from + vals.length): StreamLearned => ({
    id,
    from,
    values: vals,
    size,
    covered: size,
  });
  const at = (id: string, covered: number): StreamCovered => ({ id, covered });
  /** A cut text entry that notes in `read` when its text is read. */
  const watched = (index: number, t: string, read: Set<number>): EntryText =>
    ({
      kind: 'text',
      cut: true,
      get text() {
        read.add(index);
        return t;
      },
    }) as EntryText;
  // A cut end of 4,000 characters costs 4,004,000 lookups: 7 fit the budget, the 8th passes it.
  const end = 'w'.repeat(4_000);
  const firstEight = [0, 1, 2, 3, 4, 5, 6, 7];
  /** Entry `found` holds the value; entries before `held` are masked with no word of a set, so held. */
  type Setup = { count: number; found: number; held?: number };
  const texts = (found: number) => (i: number) => (i === found ? `${TOKEN} ${end}` : end);
  // Each set the values come from: the window's (advance) and the stream's own (learn).
  const ways = {
    advance: ({ count, found, held = 0 }: Setup, read: Set<number>) => {
      let m = masking();
      const r = remaskOf(m);
      const asked = askedNow(m);
      const t = texts(found);
      for (let i = 0; i < count; i++) r.put(i, watched(i, t(i), read), asked, i < held ? undefined : S);
      read.clear();
      m = grow(m, [TOKEN]);
      r.advance(m);
      return r;
    },
    learn: ({ count, found, held = 0 }: Setup, read: Set<number>) => {
      const m = masking();
      const r = new StreamRemask(m);
      r.learn(L('A', 0, []));
      const asked = askedNow(m);
      const t = texts(found);
      for (let i = 0; i < count; i++)
        r.put(i, watched(i, t(i), read), asked, i < held ? undefined : at('A', 0));
      read.clear();
      r.learn(L('A', 0, [TOKEN]));
      return r;
    },
  };

  for (const [way, run] of Object.entries(ways)) {
    it(`reads only the entries it needs to tell that 2,000 are too many at once (${way})`, () => {
      const read = new Set<number>();
      const r = run({ count: 2_000, found: 1_500 }, read);
      expect(r.working).toBe(true);
      expect([...read]).toEqual(firstEight);
      // Every entry is still looked up, in slices.
      while (r.working) r.work();
      expect(r.heldAs(1_500)).toBe('checking');
      expect(r.heldAs(1_501)).toBeUndefined();
      expect(r.heldAs(0)).toBeUndefined();
    });

    it(`neither reads nor counts entries held already (${way})`, () => {
      const read = new Set<number>();
      // 50 held first, then 2,000 more: the eight read are the first eight not held.
      const r = run({ count: 2_050, found: 1_500, held: 50 }, read);
      expect(r.working).toBe(true);
      expect([...read]).toEqual(firstEight.map((i) => i + 50));
    });

    it(`reads every entry, and looks each up at once, when all fit (${way})`, () => {
      const read = new Set<number>();
      const r = run({ count: 6, found: 3 }, read);
      expect(r.working).toBe(false);
      expect(read.size).toBe(6);
      // Found straight away, not in slices.
      expect(r.heldAs(3)).toBe('checking');
      expect(r.heldAs(2)).toBeUndefined();
    });
  }

  it('counts what this turn has spent already, reading one entry to tell that more won’t fit', () => {
    let m = masking();
    const r = remaskOf(m);
    const asked = askedNow(m);
    const read = new Set<number>();
    // Seven fit: the first value spends 28,028,000 of the budget.
    for (let i = 0; i < 7; i++) r.put(i, watched(i, end, read), asked, S);
    m = grow(m, [TOKEN]);
    r.advance(m);
    expect(r.working).toBe(false);
    // Another value in the same turn: the first entry's lookups pass what's left.
    read.clear();
    m = grow(m, [OTHER]);
    r.advance(m);
    expect(r.working).toBe(true);
    expect([...read]).toEqual([0]);
  });

  // Each value here is one run, so an uncut entry's lookups are its length.
  const half = LOOKUP_BUDGET / 2;
  const halfText = text('w'.repeat(half));
  const overHalf = text('w'.repeat(half + 1));
  const over = text('w'.repeat(LOOKUP_BUDGET + 1));
  const exactly = {
    advance: (entries: EntryText[]) => {
      let m = masking();
      const r = remaskOf(m);
      const asked = askedNow(m);
      entries.forEach((e, i) => r.put(i, e, asked, S));
      m = grow(m, [TOKEN]);
      r.advance(m);
      return r.working;
    },
    learn: (entries: EntryText[]) => {
      const m = masking();
      const r = new StreamRemask(m);
      r.learn(L('A', 0, []));
      const asked = askedNow(m);
      entries.forEach((e, i) => r.put(i, e, asked, at('A', 0)));
      r.learn(L('A', 0, [TOKEN]));
      return r.working;
    },
  };
  for (const [way, waits] of Object.entries(exactly)) {
    it(`looks up at once what costs exactly the budget, and not one lookup more (${way})`, () => {
      expect(valueRuns(TOKEN)).toHaveLength(1);
      expect(Number.isInteger(half)).toBe(true);
      expect(waits([halfText, halfText])).toBe(false);
      expect(waits([halfText, overHalf])).toBe(true);
      // Past the budget at the first entry.
      expect(waits([over, halfText])).toBe(true);
    });
  }
});
