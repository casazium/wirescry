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
} from '../src/renderer/src/stream-remask';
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
/** Whether a value, learned after an entry was masked, holds it back. */
const holds = (entry: EntryText, value: string): boolean => {
  const m = masking();
  const r = new StreamRemask(m);
  r.put(0, entry, askedNow(m));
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
    expect(holds({ kind: 'bytes', text: `\u0000\u0001${TOKEN}ÿ` }, TOKEN)).toBe(true);
    expect(holds({ kind: 'bytes', text: '\u0000\u0001ÿ' }, TOKEN)).toBe(false);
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
    expect(holds({ kind: 'bytes', text: 'a %41 \\u0061 b' }, TOKEN)).toBe(false);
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
    expect(valueLeft({ kind: 'bytes', text: TOKEN }, known([TOKEN]))).toBe(false);
    expect(valueLeft(text(`${'x '.repeat(70_000)}${TOKEN}`), known([TOKEN]))).toBe(false);
  });
});

describe('StreamRemask', () => {
  it('holds only the entries a new value shows in, and keeps them held until asked for again', () => {
    let m = masking();
    const r = new StreamRemask(m);
    const asked = askedNow(m);
    r.put(1, text(`a ${TOKEN}`), asked);
    r.put(2, text('plain'), asked);
    r.put(3, { kind: 'none' }, asked);
    m = grow(m, [TOKEN]);
    expect(r.advance(m)).toBe(true);
    expect([1, 2, 3].map((i) => r.heldAs(i))).toEqual(['checking', undefined, undefined]);
    expect(r.due(500)).toEqual([1]);
    // Another value, in neither: nothing changes, and 1 stays held.
    expect(r.advance(grow(m, [OTHER]))).toBe(false);
    expect(r.heldAs(1)).toBe('checking');
    // Its answer, masked with the token, lands: shown again.
    r.put(1, text('a [redacted]'), askedNow(m), true);
    expect(r.heldAs(1)).toBeUndefined();
    expect(r.due(500)).toEqual([]);
  });

  it('looks each value up once: an entry held is not looked up again, nor one already checked', () => {
    let m = masking();
    const r = new StreamRemask(m);
    const asked = askedNow(m);
    r.put(1, text(`a ${TOKEN}`), asked);
    m = grow(m, [TOKEN]);
    r.advance(m);
    // The same values again: nothing to do.
    expect(r.advance(m)).toBe(false);
    expect(r.advance({ ...m, version: m.version + 1 })).toBe(false);
  });

  it('looks an entry masked before the mark up for the values between, once it lands', () => {
    let m = masking();
    const r = new StreamRemask(m);
    const before = askedNow(m);
    m = grow(m, [TOKEN]);
    r.advance(m);
    // Asked for before the token was known, landing after: held.
    r.put(5, text(`late ${TOKEN}`), before);
    r.put(6, text('late plain'), before);
    expect(r.heldAs(5)).toBe('checking');
    expect(r.heldAs(6)).toBeUndefined();
    // Asked for after: not looked up for it.
    r.put(7, text(`odd ${TOKEN}`), askedNow(m));
    expect(r.heldAs(7)).toBeUndefined();
  });

  it('looks an entry landing behind more than a page of new values up for all of them', () => {
    let m = masking();
    const r = new StreamRemask(m);
    const before = askedNow(m);
    // Over 1 MB of new values: listed a page at a time.
    const many = Array.from({ length: 3_000 }, (_, i) => `v${i}${'Qw8Zx1Yb6nRt'.repeat(30)}`);
    m = grow(m, many);
    r.advance(m);
    r.put(1, text('plain'), before);
    r.put(2, text(`has the last ${many.at(-1)}`), before);
    expect([r.heldAs(1), r.heldAs(2)]).toEqual([undefined, 'checking']);
  });

  it('doesn’t look a held entry up again for later values', () => {
    let m = masking();
    const r = new StreamRemask(m);
    let reads = 0;
    const counted: EntryText = {
      kind: 'text',
      cut: false,
      get text() {
        reads++;
        return `a ${TOKEN}`;
      },
    };
    r.put(1, counted, askedNow(m));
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
    const r = new StreamRemask(m);
    const other = masking([TOKEN]);
    r.put(1, text('plain'), askedNow(other));
    expect(r.heldAs(1)).toBe('checking');
    r.put(2, { kind: 'none' }, askedNow(other));
    expect(r.heldAs(2)).toBeUndefined();
  });

  it('on a new set, looks up only what the old one lacked or hadn’t looked up', () => {
    let m = masking([TOKEN]);
    const r = new StreamRemask(m);
    const asked = askedNow(m);
    r.put(1, text(`has the old ${TOKEN}`), asked);
    r.put(2, text(`has the new ${OTHER}`), asked);
    r.put(3, text(`has the unchecked ${THIRD}`), asked);
    r.put(4, text('plain'), asked);
    // The old set learns THIRD, not yet looked up; then a rebuild brings a new set with the token and OTHER.
    m.known.add(THIRD);
    m = { known: masking([TOKEN, OTHER]).known, version: 9, covered: true, full: false };
    expect(r.advance(m)).toBe(true);
    expect([1, 2, 3, 4].map((i) => r.heldAs(i))).toEqual([undefined, 'checking', 'checking', undefined]);
  });

  it('looks every entry up for more than a page of new values, and a rebuilt set over a page', () => {
    let m = masking();
    const r = new StreamRemask(m);
    r.put(1, text('plain'), askedNow(m));
    r.put(2, text(`x ${TOKEN}`), askedNow(m));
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
    const r = new StreamRemask(m, () => (clock += 3));
    const asked = askedNow(m);
    // Enough text that one value's lookups are over the budget.
    const big = 'w'.repeat(Math.ceil(LOOKUP_BUDGET / 40));
    for (let i = 0; i < 50; i++) r.put(i, text(i === 7 ? `${big} ${TOKEN}` : big), asked);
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
    const r = new StreamRemask(m);
    const asked = askedNow(m);
    for (const i of [9, 3, 5, 1]) r.put(i, text(`x ${TOKEN}`), asked);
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
    const r = new StreamRemask(m);
    r.put(1, text(`a ${TOKEN}`), askedNow(m));
    r.put(2, text(`b ${TOKEN}`), askedNow(m));
    m = grow(m, [TOKEN]);
    r.advance(m);
    for (let i = 1; i < MAX_TRIES; i++) r.failed([1, 2]);
    expect([r.heldAs(1), r.heldAs(2)]).toEqual(['checking', 'checking']);
    // Entry 2 is answered: its count starts again.
    r.put(2, text('b [redacted]'), askedNow(m), true);
    r.failed([1, 2]);
    expect([r.heldAs(1), r.heldAs(2)]).toEqual(['unchecked', undefined]);
    expect(r.due(500)).toEqual([]);
    // A later answer shows it again.
    r.put(1, text('a [redacted]'), askedNow(m), true);
    expect(r.heldAs(1)).toBeUndefined();
    // Entry 2, held again by a later value, counts its failures from none.
    r.put(2, text(`b ${OTHER}`), askedNow(m), true);
    m = grow(m, [OTHER]);
    r.advance(m);
    r.failed([2]);
    expect(r.heldAs(2)).toBe('checking');
  });

  it('keeps an entry whose answer hid less as left, not asked for again', () => {
    let m = masking();
    const r = new StreamRemask(m);
    r.put(1, text(`a ${TOKEN}`), askedNow(m));
    m = grow(m, [TOKEN]);
    r.advance(m);
    r.keepLeft(1);
    expect(r.heldAs(1)).toBe('left');
    expect(r.due(500)).toEqual([]);
  });

  it('marks an entry asked for again that still holds a known value, until an answer without it', () => {
    let m = masking();
    const r = new StreamRemask(m);
    r.put(1, text(`a ${TOKEN}`), askedNow(m));
    m = grow(m, [TOKEN]);
    r.advance(m);
    // The backend didn't know it: the answer still has it.
    r.put(1, text(`a ${TOKEN}`), askedNow(m), true);
    expect(r.heldAs(1)).toBe('left');
    expect(r.due(500)).toEqual([]);
    r.put(1, text('a [redacted]'), askedNow(m), true);
    expect(r.heldAs(1)).toBeUndefined();
    // Not checked for one that wasn't asked for again.
    r.put(2, text(`b ${TOKEN}`), askedNow(m));
    expect(r.heldAs(2)).toBeUndefined();
  });
});
