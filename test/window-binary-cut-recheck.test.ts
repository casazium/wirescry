/**
 * The window's check of what's already shown, for bytes cut short: the start of a newly learned
 * value at a cut end of a binary message or body, found as the backend's byte check finds it
 * (`startsAtCutEnd`, shared with `secretInBytes`), so the item is held and asked for again. A whole
 * item, or one whose end isn't the start of a value, is as before.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { BodyContent, StreamLearned } from '../src/shared/api';
import { askedNow, newValueShows, shownCut } from '../src/renderer/src/remask';
import type { Masking } from '../src/renderer/src/secrets';
import {
  LOOKUP_BUDGET,
  mayShow,
  StreamRemask,
  valueRuns,
  type EntryText,
  type StreamCovered,
} from '../src/renderer/src/stream-remask';
import { KnownValues, secretInBytes, startsAtCutEnd } from '../src/shared/redact-body';

// Fake tokens, made at run time so the file holds nothing a secret scanner flags.
const TOKEN = 'Zq9x' + 'Tk7Lm2Pw4Rt8Vn6Yb3';
const OTHER = 'Hp3k' + 'Wd8Ns5Qa1Xc7Jv2Mf';
const JUNK = [0x80, 0x81, 0x05];

const bytes = (...parts: Array<number[] | string | Buffer>): Buffer =>
  Buffer.concat(
    parts.map((p) =>
      Buffer.isBuffer(p) ? p : typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p),
    ),
  );
const knowing = (...values: string[]): KnownValues => {
  const known = new KnownValues();
  for (const value of values) known.add(value);
  return known;
};
/** A value with letters windows-1252 has at 0x80 to 0x9F (€, —, ’), which Latin-1 reading gives. */
const CP1252 = 'pass€word—' + 'Zq9x’Tk7Lm2Pw';
const cp1252 = (t: string): Buffer =>
  Buffer.from([...t].map((c) => ({ '€': 0x80, '—': 0x97, '’': 0x92 })[c] ?? c.charCodeAt(0)));

/** Bytes as the window holds a message's: one character each, as `atob` gives them. */
const chars = (b: Uint8Array): string => Buffer.from(b).toString('latin1');

/**
 * The cut-end part of `secretInBytes` as it was before the tail-only helper: the whole printable
 * view and the whole Latin-1 view, read by `cutTail`. The helper must give the same ranges.
 */
function wholeViews(b: Uint8Array, known: KnownValues): Array<[number, number]> {
  if (known.empty) return [];
  const printable: number[] = [];
  const from: number[] = [];
  b.forEach((byte, i) => {
    if (byte === 0) return;
    printable.push((byte >= 0x20 && byte < 0x7f) || byte === 0x09 ? byte : 0x0a);
    from.push(i);
  });
  let half = 0;
  for (let i = b.length - 1; i >= 0 && half < 3; i--) {
    if (b[i] === 0) continue;
    if (b[i]! < 0x80) break;
    half++;
  }
  const n = printable.length - half;
  const strings = Buffer.from(printable.slice(0, n)).toString('latin1');
  const out: Array<[number, number]> = [];
  for (const s of known.cutTail(strings)) out.push([from[s.start]!, from[s.end - 1]! + 1]);
  for (const s of known.cutTail(new TextDecoder('latin1').decode(b))) out.push([s.start, s.end]);
  // As UTF-8: the longest valid end after the last stop byte (or 8,192 bytes back), read by the
  // platform's decoder, the first bytes of a character the cut fell in held back; if it has a
  // letter beyond ASCII.
  let stop = b.length;
  const stops = (x: number) => x < 0x20 || x === 0x7f || ' "\'<>'.includes(String.fromCharCode(x));
  while (stop > 0 && b.length - stop < 8192 && !stops(b[stop - 1]!)) stop--;
  for (let s = stop; s < b.length; s++) {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b.subarray(s), {
        stream: true,
      });
    } catch {
      continue;
    }
    if (text.length >= 8 && /[\u0080-\uffff]/.test(text)) {
      const from: number[] = [];
      let at = s;
      for (const c of text) {
        for (let k = 0; k < c.length; k++) from.push(at);
        at += Buffer.byteLength(c);
      }
      for (const span of known.cutTail(text)) out.push([from[span.start]!, b.length]);
    }
    break;
  }
  return out;
}

describe('startsAtCutEnd', () => {
  const found = (b: Uint8Array, known = knowing(TOKEN)) => startsAtCutEnd(b, known).length > 0;

  it('finds 8, 12 or 20 characters of a known value at the end, not 7, and not with more after', () => {
    for (const n of [8, 12, 20]) expect(found(bytes(JUNK, 'see ', TOKEN.slice(0, n))), `${n}`).toBe(true);
    expect(found(bytes(JUNK, 'see ', TOKEN.slice(0, 7)))).toBe(false);
    expect(found(bytes(JUNK, 'see ', TOKEN.slice(0, 12), ' more'))).toBe(false);
    expect(found(bytes(JUNK, 'see ', TOKEN.slice(0, 12), [0x05]))).toBe(false);
  });

  it('passes over up to 3 trailing high bytes and NULs, not 4, a line break or a control byte', () => {
    const start = bytes(JUNK, 'see ', TOKEN.slice(0, 12));
    for (const tail of [[0xc3], [0xe2, 0x82], [0xf0, 0x9f, 0x98], [0, 0, 0], [0, 0xc3, 0]])
      expect(found(bytes(start, tail)), `${tail}`).toBe(true);
    for (const tail of [[0xf0, 0x9f, 0x98, 0x80], [0x0a], [0x05]])
      expect(found(bytes(start, tail)), `${tail}`).toBe(false);
    // The trim doesn't lower the 8-character floor.
    expect(found(bytes(JUNK, 'see ', TOKEN.slice(0, 7), [0xc3]))).toBe(false);
  });

  it('finds it in UTF-16 cut mid-unit, and a Latin-1 value as Latin-1', () => {
    const le = Buffer.from(`see ${TOKEN.slice(0, 12)}`, 'utf16le');
    // Cut mid-unit: the next character's low byte is left.
    expect(found(bytes([0xff, 0xfe], le, [TOKEN.charCodeAt(12)]))).toBe(true);
    expect(found(bytes(Buffer.from(le).swap16(), [0]))).toBe(true);
    const value = 'pässwörd-' + 'Zq9xTk7Lm2Pw';
    expect(found(bytes(JUNK, ' ', Buffer.from(value.slice(0, 12), 'latin1')), knowing(value))).toBe(true);
  });

  it('finds the start of a long value, up to the longest a value can be', () => {
    const long = 'Qa7' + 'x9Lm2Pw4Rt8Vn6'.repeat(292);
    expect(long.length).toBe(4091);
    for (const n of [80, 1_000, 4_090])
      expect(found(bytes(JUNK, 'see ', long.slice(0, n)), knowing(long)), `${n}`).toBe(true);
    // Its start anywhere but the end isn't.
    expect(found(bytes(JUNK, 'see ', long.slice(0, 1_000), ' x'), knowing(long))).toBe(false);
  });

  it('finds a value with windows-1252 letters sent that way, from bytes and from a string', () => {
    const b = bytes(JUNK, ' ', cp1252(CP1252.slice(0, 12)));
    expect(found(b, knowing(CP1252))).toBe(true);
    expect(startsAtCutEnd(chars(b), knowing(CP1252))).toEqual(startsAtCutEnd(b, knowing(CP1252)));
    expect(startsAtCutEnd(chars(b), knowing(CP1252)).length).toBeGreaterThan(0);
  });

  it('reads back to a tab, quote or bracket, not past it', () => {
    expect(found(bytes(JUNK, '\t', TOKEN.slice(0, 12)))).toBe(true);
    expect(found(bytes(JUNK, '"', TOKEN.slice(0, 12)))).toBe(true);
    // One in the value's start ends it short of 8.
    expect(found(bytes(JUNK, TOKEN.slice(0, 6), '\t', TOKEN.slice(6, 12)))).toBe(false);
    expect(found(bytes(JUNK, TOKEN.slice(0, 6), '<', TOKEN.slice(6, 12)))).toBe(false);
  });

  it('finds a value only a set under this one knows', () => {
    const under = knowing(TOKEN);
    expect(found(bytes(JUNK, 'see ', TOKEN.slice(0, 12)), new KnownValues(under))).toBe(true);
    expect(found(bytes(JUNK, 'see ', TOKEN.slice(0, 12)), new KnownValues(knowing(OTHER)))).toBe(false);
  });

  it('finds nothing with nothing known, or in fewer than 8 bytes', () => {
    expect(found(bytes(JUNK, 'see ', TOKEN.slice(0, 12)), new KnownValues())).toBe(false);
    expect(found(Buffer.from(TOKEN.slice(0, 7)), knowing(TOKEN))).toBe(false);
  });

  it('gives the value’s bytes as ranges: the printable one stops before a half character', () => {
    const b = bytes(JUNK, 'see ', TOKEN.slice(0, 12), [0xc3]);
    const at = b.indexOf(TOKEN.slice(0, 12));
    expect(startsAtCutEnd(b, knowing(TOKEN))).toEqual([[at, at + 12]]);
    const plain = bytes(JUNK, 'see ', TOKEN.slice(0, 12));
    // Both views find it, to the end.
    expect(startsAtCutEnd(plain, knowing(TOKEN))).toEqual([
      [at, plain.length],
      [at, plain.length],
    ]);
  });

  it('reads one character per byte from a string, as from bytes', () => {
    for (const b of [
      bytes(JUNK, 'see ', TOKEN.slice(0, 12)),
      bytes(JUNK, 'see ', TOKEN.slice(0, 12), [0xe2, 0x82]),
      bytes(JUNK, 'see ', TOKEN.slice(0, 12), [0xf0, 0x9f, 0x98, 0x80]),
      bytes([0xff, 0xfe], Buffer.from(`see ${TOKEN.slice(0, 12)}`, 'utf16le')),
    ]) {
      expect(startsAtCutEnd(chars(b), knowing(TOKEN))).toEqual(startsAtCutEnd(b, knowing(TOKEN)));
    }
  });

  it('gives the same ranges as reading the whole views, on random and long bytes', () => {
    const known = knowing(TOKEN, OTHER, 'Mx7' + 'Qa2Lp9Vr4Ks8', 'pässwörd-' + 'Zq9xTk7Lm2Pw', CP1252);
    const pieces = [
      () => randomBytes(1 + (randomBytes(1)[0]! % 40)),
      () => Buffer.from(TOKEN.slice(0, 4 + (randomBytes(1)[0]! % 15)), 'latin1'),
      () => Buffer.from(OTHER.slice(0, 4 + (randomBytes(1)[0]! % 15)), 'latin1'),
      () => Buffer.from('pässwörd-Zq9x', 'latin1'),
      () => cp1252(CP1252.slice(0, 6 + (randomBytes(1)[0]! % 10))),
      () => Buffer.from([[0x09], [0x0b], [0xa0], [0x22], [0x3c], [0x85]][randomBytes(1)[0]! % 6]!),
      () => Buffer.alloc(randomBytes(1)[0]! % 6),
      () =>
        Buffer.from(
          [[0xc3], [0xc3, 0xa9], [0xe2, 0x82], [0xf0, 0x9f, 0x98], [0x80, 0x80, 0x80, 0x80]][
            randomBytes(1)[0]! % 5
          ]!,
        ),
      () => Buffer.from(`see ${TOKEN.slice(0, 10)}`, 'utf16le'),
      () => Buffer.from('pässwörd-Zq9xTk7Lm2Pw'.slice(0, 6 + (randomBytes(1)[0]! % 16)), 'utf8'),
      // Cut at any byte, even inside a character, and byte pairs UTF-8 never uses.
      () => {
        const b = Buffer.from('pässwörd-Zq9xTk7Lm2Pw', 'utf8');
        return b.subarray(0, 6 + (randomBytes(1)[0]! % (b.length - 5)));
      },
      () =>
        Buffer.from(
          [
            [0xe0, 0x80],
            [0xed, 0xa0],
            [0xf0, 0x8f],
            [0xf4, 0x90],
            [0xe0, 0xa0],
            [0xf0, 0x90, 0x80],
          ][randomBytes(1)[0]! % 6]!,
        ),
      () => Buffer.from('w'.repeat(4090 + (randomBytes(1)[0]! % 12)), 'latin1'),
      () => Buffer.alloc(5000, 'x'),
    ];
    let hits = 0;
    for (let round = 0; round < 3_000; round++) {
      const parts: Buffer[] = [];
      for (let i = 0, n = 1 + (randomBytes(1)[0]! % 5); i < n; i++)
        parts.push(pieces[randomBytes(1)[0]! % pieces.length]!());
      const b = Buffer.concat(parts);
      const want = wholeViews(b, known);
      if (want.length > 0) hits++;
      expect(startsAtCutEnd(b, known), b.toString('hex').slice(-80)).toEqual(want);
      // Read the same from a string of the bytes, as a message's are.
      expect(startsAtCutEnd(chars(b), known), b.toString('hex').slice(-80)).toEqual(want);
    }
    // The cases found something often enough to mean something.
    expect(hits).toBeGreaterThan(300);
  });

  it('agrees with secretInBytes: found means secretInBytes finds it cut, and only cut', () => {
    for (let round = 0; round < 500; round++) {
      const b = bytes(randomBytes(randomBytes(1)[0]! % 30), JUNK, 'see ', TOKEN.slice(0, 4 + (round % 15)));
      const known = knowing(TOKEN);
      const here = startsAtCutEnd(b, known).length > 0;
      if (here) expect(secretInBytes(b, known, { cut: true })).toBe(true);
      // Found only by its cut end (not whole, not by the rules): then the helper finds it.
      if (
        secretInBytes(b, known, { cut: true }) &&
        !secretInBytes(b, known, { cut: false }) &&
        !secretInBytes(b, new KnownValues(), { cut: true })
      )
        expect(here).toBe(true);
    }
  });

  it('stays quick on 5 MB, reading only the end', () => {
    const b = bytes(randomBytes(5 * 1024 * 1024), JUNK, 'see ', TOKEN.slice(0, 12));
    const startedAt = performance.now();
    for (let i = 0; i < 20; i++) expect(found(b)).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(200);
  });
});

describe('secretInBytes, as before', () => {
  it('counts a cut end only if what was already hidden doesn’t cover it, half character and all', () => {
    const b = bytes(JUNK, 'see ', TOKEN.slice(0, 12), [0xc3]);
    const at = b.indexOf(TOKEN.slice(0, 12));
    // As maskBytes sets a range running to a cut end: on to the last byte.
    expect(secretInBytes(b, knowing(TOKEN), { cut: true, skip: [[at, b.length]] })).toBe(false);
    expect(secretInBytes(b, knowing(TOKEN), { cut: true, skip: [[at, at + 4]] })).toBe(true);
    expect(secretInBytes(b, knowing(TOKEN), { cut: true })).toBe(true);
    expect(secretInBytes(b, knowing(TOKEN), { cut: false })).toBe(false);
    // Hidden up to the half character only: what's left is that byte, not a value's start.
    expect(secretInBytes(b, knowing(TOKEN), { cut: true, skip: [[at, at + 12]] })).toBe(false);
  });

  it('counts a cut end found only as Latin-1 unless what was hidden covers it', () => {
    const value = 'pässwörd-' + 'Zq9xTk7Lm2Pw';
    const b = bytes(JUNK, ' ', Buffer.from(value.slice(0, 12), 'latin1'));
    const at = b.length - 12;
    expect(secretInBytes(b, knowing(value), { cut: true })).toBe(true);
    expect(secretInBytes(b, knowing(value), { cut: true, skip: [[at, b.length]] })).toBe(false);
    expect(secretInBytes(b, knowing(value), { cut: true, skip: [[at, at + 3]] })).toBe(true);
  });
});

// The window's check of a stream's entries.

const masking = (values: string[] = []): Masking => {
  const known = new KnownValues();
  for (const v of values) known.add(v);
  return { known, version: 1, covered: true, full: false };
};
const grow = (m: Masking, values: string[]): Masking => {
  for (const v of values) m.known.add(v);
  return { ...m, version: m.version + 1 };
};
const S: StreamCovered = { id: 's', covered: 0 };
const remaskOf = (m: Masking, now?: () => number): StreamRemask => {
  const r = new StreamRemask(m, now);
  r.learn({ id: 's', from: 0, values: [], size: 0, covered: 0 });
  return r;
};
const entry = (b: Uint8Array, cut: boolean): EntryText => ({ kind: 'bytes', text: chars(b), cut });
const holds = (e: EntryText, value = TOKEN): boolean => {
  const m = masking();
  const r = remaskOf(m);
  r.put(0, e, askedNow(m), S);
  r.advance(grow(m, [value]));
  return r.heldAs(0) === 'checking';
};
const batch = (...values: string[]) => ({ runs: values.map(valueRuns), set: knowing(...values) });

describe('a stream’s binary entries', () => {
  const ending = bytes(JUNK, 'see ', TOKEN.slice(0, 12));

  it('holds a cut entry ending in a new value’s start, not a whole one, 7 characters, or more after', () => {
    expect(holds(entry(ending, true))).toBe(true);
    expect(holds(entry(ending, false))).toBe(false);
    expect(holds(entry(bytes(JUNK, 'see ', TOKEN.slice(0, 7)), true))).toBe(false);
    expect(holds(entry(bytes(ending, ' more'), true))).toBe(false);
  });

  it('reads the entry one byte per character: high bytes before, a half character after', () => {
    const high = bytes([0xc3, 0xa9, 0xff, 0x80], 'see ', TOKEN.slice(0, 12));
    expect(holds(entry(bytes(high, [0xc3]), true))).toBe(true);
    expect(holds(entry(bytes(high, [0xf0, 0x9f, 0x98]), true))).toBe(true);
    expect(holds(entry(bytes(high, [0xf0, 0x9f, 0x98, 0x80]), true))).toBe(false);
    expect(holds(entry(bytes(high, [0x05]), true))).toBe(false);
  });

  it('holds UTF-16 in binary: a cut end, and a whole value with NULs dropped', () => {
    const utf16 = (t: string) => Buffer.from(t, 'utf16le');
    expect(holds(entry(bytes([0x01, 0x00], utf16(`see ${TOKEN.slice(0, 12)}`)), true))).toBe(true);
    expect(holds(entry(bytes([0x01, 0x00], utf16(`see ${TOKEN.slice(0, 12)}`)), false))).toBe(false);
    expect(holds(entry(bytes([0x01, 0x00], utf16(`a ${TOKEN} b`)), false))).toBe(true);
    expect(holds(entry(bytes([0x01, 0x00], utf16('a plain b')), false))).toBe(false);
  });

  it('holds text read as Latin-1 by its end, and not an end already hidden as stars', () => {
    expect(holds(entry(bytes('caf', [0xe9], ' see ', TOKEN.slice(0, 12)), true))).toBe(true);
    expect(holds(entry(bytes('caf', [0xe9], ' see ', '*'.repeat(12)), true))).toBe(false);
  });

  it('mayShow: by the batch’s set, false with nothing new', () => {
    expect(mayShow(entry(ending, true), batch(TOKEN))).toBe(true);
    expect(mayShow(entry(ending, true), batch(OTHER))).toBe(false);
    expect(mayShow(entry(ending, true), { runs: [], set: new KnownValues() })).toBe(false);
  });

  it('holds one by a value the stream itself taught, and leaves the page that taught it', () => {
    const m = masking();
    const r = new StreamRemask(m);
    const L = (values: string[]): StreamLearned => ({
      id: 'A',
      from: 0,
      values,
      size: values.length,
      covered: values.length,
    });
    r.learn(L([]));
    const asked = askedNow(m);
    r.put(1, entry(ending, true), asked, { id: 'A', covered: 0 });
    r.put(2, entry(ending, false), asked, { id: 'A', covered: 0 });
    expect(r.learn(L([TOKEN]))).toBe(true);
    r.put(3, entry(ending, true), asked, { id: 'A', covered: 1 });
    expect([1, 2, 3].map((i) => r.heldAs(i))).toEqual(['checking', undefined, undefined]);
  });

  it('holds an entry that lands behind a value learned since it was asked for', () => {
    const m = masking();
    const r = remaskOf(m);
    const before = askedNow(m);
    const now = grow(m, [TOKEN]);
    r.advance(now);
    r.put(1, entry(ending, true), before, S);
    r.put(2, entry(ending, false), before, S);
    expect([r.heldAs(1), r.heldAs(2)]).toEqual(['checking', undefined]);
  });

  it('works through slices over the budget, holding only the cut one at the end', () => {
    let m = masking();
    let clock = 0;
    const r = remaskOf(m, () => (clock += 3));
    const asked = askedNow(m);
    const big = Buffer.alloc(Math.ceil(LOOKUP_BUDGET / 40), 0x77);
    for (let i = 0; i < 50; i++)
      r.put(i, entry(i === 7 ? bytes(big, ' see ', TOKEN.slice(0, 12)) : big, true), asked, S);
    m = grow(m, [TOKEN]);
    expect(r.advance(m)).toBe(true);
    expect(r.working).toBe(true);
    while (r.working) r.work();
    expect(r.heldAs(3)).toBeUndefined();
    expect(r.heldAs(7)).toBe('checking');
  });

  it('stays quick on 2,000 cut 64 KB entries of random bytes: quicker than reading 300 of them whole', () => {
    let m = masking();
    const r = remaskOf(m);
    const asked = askedNow(m);
    const all = Array.from({ length: 2_000 }, () => randomBytes(64 * 1024));
    all.forEach((b, i) => r.put(i, entry(b, true), asked, S));
    m = grow(m, [TOKEN]);
    let startedAt = performance.now();
    r.advance(m);
    while (r.working) r.work();
    const rechecked = performance.now() - startedAt;
    // Measured against the old way, reading each entry whole, timed here too, so a busy machine
    // slows both: reading all 2,000 whole takes about 30 times as long as the re-check.
    const known = knowing(TOKEN);
    startedAt = performance.now();
    for (let i = 0; i < 300; i++) wholeViews(all[i]!, known);
    expect(rechecked).toBeLessThan(performance.now() - startedAt);
  });

  it('works through cut entries that end in a long run in slices, each short', () => {
    let m = masking();
    // The slice looks at the clock once to start and once after each entry it looks up.
    let looks = 0;
    const r = remaskOf(m, () => {
      looks++;
      return performance.now();
    });
    const asked = askedNow(m);
    const run = bytes(randomBytes(60 * 1024), ' ', 'w'.repeat(4_200));
    for (let i = 0; i < 2_000; i++) r.put(i, entry(run, true), asked, S);
    m = grow(m, [TOKEN]);
    let startedAt = performance.now();
    r.advance(m);
    // Too much to do at once: everything waits its turn.
    expect(performance.now() - startedAt).toBeLessThan(100);
    expect(r.working).toBe(true);
    const slices: number[] = [];
    const lookedUp: number[] = [];
    while (r.working) {
      looks = 0;
      startedAt = performance.now();
      r.work();
      slices.push(performance.now() - startedAt);
      lookedUp.push(looks - 1);
    }
    // A slice runs about 8 ms, and stops just after: the middle one must be short. A busy machine
    // stalls a few (CI saw 120 ms; two suites at once here put one in ten over 25 ms), not half.
    expect(slices.length).toBeGreaterThan(10);
    const middle = (all: number[]) => all.sort((a, b) => a - b)[Math.floor(all.length / 2)]!;
    expect(middle(slices)).toBeLessThan(20);
    // And it fits several look-ups (about 18 here), so each is well under the slice: a stall
    // shortens only the slice it hits, and a slow machine slows every look-up alike.
    expect(middle(lookedUp)).toBeGreaterThanOrEqual(3);
    expect(r.heldAs(0)).toBeUndefined();
  });

  it('counts a cut end’s long run toward the budget, and not a whole entry’s', () => {
    // Little to look through, but a long run to read back at each cut end.
    const put = (cut: boolean) => {
      let m = masking();
      const r = remaskOf(m);
      const asked = askedNow(m);
      for (let i = 0; i < 10; i++) r.put(i, entry(Buffer.alloc(4_200, 0x77), cut), asked, S);
      m = grow(m, [TOKEN]);
      r.advance(m);
      return r.working;
    };
    expect(put(true)).toBe(true);
    expect(put(false)).toBe(false);
  });

  it('counts a NUL entry’s extra passes toward the budget', () => {
    let m = masking();
    const r = remaskOf(m);
    const asked = askedNow(m);
    // One run: within the budget looked up once, over it in three passes.
    const length = Math.ceil(LOOKUP_BUDGET / 2);
    r.put(0, entry(bytes(Buffer.alloc(length - 1, 0x77), [0]), false), asked, S);
    m = grow(m, [TOKEN]);
    r.advance(m);
    expect(r.working).toBe(true);
    const plain = masking();
    const r2 = remaskOf(plain);
    r2.put(0, entry(Buffer.alloc(length, 0x77), false), askedNow(plain), S);
    r2.advance(grow(plain, [TOKEN]));
    expect(r2.working).toBe(false);
  });
});

// The window's check of a shown body.

const binaryBody = (b: Uint8Array, extra: Partial<BodyContent> = {}): BodyContent => ({
  base64: Buffer.from(b).toString('base64'),
  size: b.length,
  truncated: false,
  contentType: 'application/octet-stream',
  masked: { ranges: [], binary: true },
  ...extra,
});

describe('a shown binary body', () => {
  const ending = bytes(JUNK, 'see ', TOKEN.slice(0, 12));
  const shows = (body: BodyContent, cut: boolean, before: string[] = []) => {
    const m = masking(before);
    const asked = askedNow(m);
    return newValueShows(body, asked, grow(m, [TOKEN]), cut);
  };

  it('finds a new value’s start at its cut end, and not when whole', () => {
    expect(shows(binaryBody(ending), true)).toBe(true);
    expect(shows(binaryBody(ending), false)).toBe(false);
    expect(shows(binaryBody(bytes(JUNK, 'see ', TOKEN.slice(0, 7))), true)).toBe(false);
    expect(shows(binaryBody(bytes(ending, ' more')), true)).toBe(false);
  });

  it('doesn’t count a value learned before the body was asked for', () => {
    const m = masking([TOKEN]);
    const asked = askedNow(m);
    expect(newValueShows(binaryBody(ending), asked, grow(m, [OTHER]), true)).toBe(false);
  });

  it('finds a new value in UTF-16 in binary with NULs dropped, and not one that isn’t there', () => {
    expect(shows(binaryBody(bytes([1, 0], Buffer.from(`a ${TOKEN} b`, 'utf16le'))), false)).toBe(true);
    expect(shows(binaryBody(bytes([1, 0], Buffer.from('a plain b', 'utf16le'))), false)).toBe(false);
  });

  it('finds the end of text read as Latin-1, cut', () => {
    const latin = bytes('caf', [0xe9], ' see ', TOKEN.slice(0, 12));
    const body = binaryBody(latin, { contentType: 'text/plain; charset=iso-8859-1', masked: { ranges: [] } });
    expect(shows(body, true)).toBe(true);
    expect(shows(body, false)).toBe(false);
  });

  it('counts text with a NUL in it as found, and not text without one', () => {
    const text = (t: string): BodyContent => ({
      base64: Buffer.from(t).toString('base64'),
      size: t.length,
      truncated: false,
      contentType: 'text/plain',
      masked: { text: t, ranges: [] },
    });
    expect(shows(text('a\u0000b plain'), false)).toBe(true);
    expect(shows(text('ab plain'), false)).toBe(false);
  });

  it('stays quick on a 5 MB cut body: about as quick as on the same body not cut', () => {
    const body = binaryBody(
      bytes(Buffer.from(randomBytes(5 * 1024 * 1024).map((x) => (x === 0 ? 1 : x))), ending),
    );
    // Both timed here, the best of three each, so a busy machine or one stall doesn't decide it.
    // The cut end adds about a tenth; reading the whole body again for it would add more than half.
    let cut = Infinity;
    let whole = Infinity;
    for (let i = 0; i < 3; i++) {
      let startedAt = performance.now();
      expect(shows(body, true)).toBe(true);
      cut = Math.min(cut, performance.now() - startedAt);
      startedAt = performance.now();
      expect(shows(body, false)).toBe(false);
      whole = Math.min(whole, performance.now() - startedAt);
    }
    expect(cut).toBeLessThan(whole * 1.6);
  });

  it('is cut when an imported file says so, as the backend counts it', () => {
    const body = binaryBody(ending);
    expect(shownCut(body, { size: 20, stored: 20, cut: true })).toBe(true);
    expect(shownCut(body, { size: 20, stored: 20, cut: false })).toBe(false);
    expect(shownCut(body, { size: 20, stored: 20 })).toBe(false);
  });
});
