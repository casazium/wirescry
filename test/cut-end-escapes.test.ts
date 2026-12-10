/**
 * The start of a known secret at the cut end of a body or message, written with its escapes
 * (percent-encoded, JSON's `\/` and `\uXXXX`) or, in bytes, as UTF-8 with letters beyond ASCII:
 * found as the plain form is (`KnownValues.cutTail`, `startsAtCutEnd`), so the window masks or
 * hides it and a redacted HAR leaves it out. A start that isn't at the end, a whole item, or 7
 * characters, are as before.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { collectKnown, redactHarEntry } from '../src/backend/har-redact';
import { HIDDEN_BINARY, maskBytes, maskMessages } from '../src/backend/mask-body';
import type { BodyContent } from '../src/shared/api';
import { askedNow, newValueShows } from '../src/renderer/src/remask';
import type { Masking } from '../src/renderer/src/secrets';
import { LOOKUP_BUDGET, mayShow, StreamRemask, valueRuns } from '../src/renderer/src/stream-remask';
import { KnownValues, redactBody, secretInBytes, startsAtCutEnd } from '../src/shared/redact-body';

// Fake tokens, made at run time so the file holds nothing a secret scanner flags.
const SLASHED = 'Zq9x' + '/Tk7Lm2Pw4Rt8Vn6Yb3Hc5';
const OTHER = 'Hp3k' + 'Wd8Ns5Qa1Xc7Jv2Mf';
const ACCENTED = 'Zq9xTk7L' + 'é' + 'm2Pw4Rt8Vn6';
/** Letters beyond ASCII in its first 8: only the UTF-8 view reads them. */
const EARLY = 'päss' + 'wörd-Zq9xTk7Lm2Pw';
const EMOJI = 'Zq9xTk7L' + '😀' + 'm2Pw4Rt8Vn6';
const JUNK = [0x80, 0x81, 0x05];
const TYPES = ['text/plain', 'application/json', 'application/x-www-form-urlencoded'];

const knowing = (...values: string[]): KnownValues => {
  const known = new KnownValues();
  for (const value of values) known.add(value);
  return known;
};
const bytes = (...parts: Array<number[] | string | Buffer>): Buffer =>
  Buffer.concat(
    parts.map((p) =>
      Buffer.isBuffer(p) ? p : typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p),
    ),
  );
const utf8 = (t: string) => Buffer.from(t, 'utf8');
/** What a cut text body shows of `tail`, by type: the text after the first span, or undefined. */
const hidden = (text: string, known: KnownValues, type = 'text/plain', cut = true): string | undefined => {
  const spans = redactBody(text, type, known, { cut }).spans;
  return spans.length > 0 ? text.slice(spans.at(-1)!.start, spans.at(-1)!.end) : undefined;
};
const percent = (t: string) => encodeURIComponent(t);
/** JSON's escapes for `/` and for every letter beyond ASCII. */
const json = (t: string, slash = '\\/') =>
  t
    .replaceAll('/', slash)
    .replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

describe('a cut text body', () => {
  it('hides a percent-encoded start at the end, from where it starts, in every type', () => {
    for (const type of TYPES) {
      const tail = percent(SLASHED.slice(0, 12));
      expect(hidden(`see ${tail}`, knowing(SLASHED), type), type).toBe(tail);
    }
  });

  it('hides a JSON-escaped start, `\\/` or `\\u002f`, in every type', () => {
    for (const type of TYPES) {
      for (const slash of ['\\/', '\\u002f', '\\u002F']) {
        const tail = json(SLASHED.slice(0, 12), slash);
        expect(hidden(`{"a":"${tail}`, knowing(SLASHED), type), `${type} ${slash}`).toBe(tail);
      }
    }
  });

  it('hides a letter beyond ASCII written `\\u00e9` or `%C3%A9`, and a pair of surrogates', () => {
    expect(hidden(`{"a":"${json(ACCENTED.slice(0, 11))}`, knowing(ACCENTED))).toBeDefined();
    expect(hidden(`x=${percent(ACCENTED.slice(0, 11))}`, knowing(ACCENTED))).toBeDefined();
    expect(hidden(`{"a":"${json(EMOJI.slice(0, 12))}`, knowing(EMOJI))).toBeDefined();
    expect(hidden(`x=${percent(EMOJI.slice(0, 12))}`, knowing(EMOJI))).toBeDefined();
  });

  it('doesn’t hide 7 decoded characters, more after the start, or the same text whole', () => {
    const slashed = knowing(SLASHED);
    expect(hidden(`see ${percent(SLASHED.slice(0, 7))}`, slashed)).toBeUndefined();
    expect(hidden(`{"a":"${json(SLASHED.slice(0, 7))}`, slashed)).toBeUndefined();
    expect(hidden(`see ${percent(SLASHED.slice(0, 12))} more`, slashed)).toBeUndefined();
    expect(hidden(`see ${percent(SLASHED.slice(0, 12))}`, slashed, 'text/plain', false)).toBeUndefined();
    // Another value with the same first 8, decoded, isn't taken for it.
    expect(hidden(`see ${percent(SLASHED.slice(0, 8) + 'XX')}`, slashed)).toBeUndefined();
    expect(hidden(`see ${percent(SLASHED.slice(0, 12))}`, knowing(OTHER))).toBeUndefined();
  });

  it('counts 8 decoded characters before an escape the cut fell in', () => {
    const value = 'Zq9xTk7L' + 'é' + 'ü' + 'm2Pw4Rt8';
    const known = knowing(value);
    // é and ü as escapes, ü cut after one, two or none of its hex digits or bytes.
    const head = percent(value.slice(0, 9));
    for (const end of ['%', '%C', '%C3', '%C3%', '%C3%B']) {
      expect(hidden(`see ${head}${end}`, known), end).toBe(`${head}${end}`);
    }
    const cjk = 'Zq9xTk7L' + '你好' + 'm2Pw';
    expect(hidden(`see ${percent(cjk.slice(0, 9))}%E5%A5`, knowing(cjk))).toBeDefined();
    const jsonHead = json(value.slice(0, 9));
    for (const end of ['\\', '\\u', '\\u0', '\\u00', '\\u00f']) {
      expect(hidden(`{"a":"${jsonHead}${end}`, known), end).toBe(`${jsonHead}${end}`);
    }
    // A lone high surrogate at the end is the value's own first half.
    expect(hidden(`{"a":"${json(EMOJI.slice(0, 8))}\\ud83d`, knowing(EMOJI))).toBeDefined();
  });

  it('reads an escaped backslash before `u00` as a backslash, not a cut escape', () => {
    const value = 'Zq9xT\\u00' + 'Lm2Pw4Rt8';
    // `\\u00` in JSON is a backslash and "u00": 9 characters, not 5.
    expect(hidden(`{"a":"Zq9xT\\\\u00`, knowing(value))).toBe('Zq9xT\\\\u00');
  });

  it('keeps an escape it doesn’t know as written', () => {
    const value = 'Zq9x\\q' + '/Tk7Lm2Pw4';
    expect(hidden(`{"a":"Zq9x\\q\\/Tk7L`, knowing(value))).toBeDefined();
    const pct = 'Zq9x%zz' + '/Tk7Lm2Pw4';
    expect(hidden(`see Zq9x%zz%2FTk7L`, knowing(pct))).toBeDefined();
  });

  it('decodes once: `%252F` is `%2F`, not `/`', () => {
    const literal = 'Zq9x%2F' + 'Tk7Lm2Pw4Rt8';
    expect(hidden(`see Zq9x%252FTk7Lm`, knowing(literal))).toBeDefined();
    expect(hidden(`see Zq9x%252FTk7Lm`, knowing(SLASHED))).toBeUndefined();
  });

  it('reads lowercase escapes, a start inside a run of escapes, and one after a decoded quote', () => {
    expect(hidden(`see Zq9x%2fTk7Lm`, knowing(SLASHED))).toBe('Zq9x%2fTk7Lm');
    // `%5A` is Z: the start falls inside the run `%41%5A`, and is hidden from that run's start.
    expect(hidden(`x%41%5Aq9x%2FTk7L`, knowing(SLASHED))).toBe('%41%5Aq9x%2FTk7L');
    // A quote written `%22` doesn't end the run, but the value is found after it.
    expect(hidden(`abc%22Zq9x%2FTk7L`, knowing(SLASHED))).toBe('Zq9x%2FTk7L');
    // After `%41` (3 characters for 1), the start maps back to where it's written.
    expect(hidden(`%41Zq9x%2FTk7L`, knowing(SLASHED))).toBe('Zq9x%2FTk7L');
  });

  it('reads a `+` as a space at a form body’s cut end, and only there', () => {
    const spaced = 'Zq9xTk7L ' + 'm2Pw4Rt8Vn6';
    const tail = spaced.slice(0, 13).replace(' ', '+');
    expect(hidden(`a=${tail}`, knowing(spaced), 'application/x-www-form-urlencoded')).toBe(tail);
    expect(hidden(`a=${tail}`, knowing(spaced), 'text/plain')).toBeUndefined();
  });

  it('reads percent and JSON’s escapes in one start, and each on its own', () => {
    // Both views find their own.
    expect(hidden(`see Zq9x%2FTk7L`, knowing(SLASHED))).toBeDefined();
    expect(hidden(`see Zq9x\\/Tk7L`, knowing(SLASHED))).toBeDefined();
    // The two mixed: read with both undone.
    expect(hidden(`see Zq9x\\/Tk7%4Cm2P`, knowing(SLASHED))).toBe('Zq9x\\/Tk7%4Cm2P');
  });

  it('reads a decoded run whole: a value with `%20` for a space, past its first word', () => {
    const spaced = 'Zq9xTk7L ' + 'm2Pw4Rt8Vn6';
    expect(hidden(`x=${percent(spaced.slice(0, 13))}`, knowing(spaced))).toBeDefined();
    // Written with a space, the run starts after it, as before: 4 characters aren't enough.
    expect(hidden(`x ${spaced.slice(0, 13)}`, knowing(spaced))).toBeUndefined();
  });

  it('hides from the earliest start any set finds, in any view', () => {
    // The set under this one knows a value starting earlier in the tail than this set's does.
    const known = new KnownValues(knowing(SLASHED));
    known.add('Tk7Lm2Pw' + 'QQQQQQQQ');
    const tail = `${percent('Zq9x/')}Tk7Lm2Pw`;
    expect(hidden(`see ${tail}`, known)).toBe(tail);
    // On its own, this set's value is found from where it starts.
    expect(hidden(`see ${tail}`, knowing('Tk7Lm2Pw' + 'QQQQQQQQ'))).toBe('Tk7Lm2Pw');
  });

  it('stays quick on a long escaped run of shared starts', () => {
    const head = 'Zq9x/Tk7Lm2Pw4Rt';
    const known = new KnownValues();
    for (let i = 0; i < 2_000; i++) known.add(head + 'Z'.repeat(8) + String(i).padStart(6, '0'));
    const text = `see ${percent(head)}${'Z'.repeat(7)}`;
    const startedAt = performance.now();
    expect(hidden(text, known)).toBeDefined();
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });
});

describe('cut bytes', () => {
  const cutCheck = (b: Uint8Array, known: KnownValues, skip?: Array<[number, number]>) =>
    secretInBytes(b, known, { cut: true, ...(skip ? { skip } : {}) });

  it('finds percent-encoded and JSON-escaped starts after binary bytes', () => {
    expect(cutCheck(bytes(JUNK, 'see ', percent(SLASHED.slice(0, 12))), knowing(SLASHED))).toBe(true);
    expect(cutCheck(bytes(JUNK, '"', json(SLASHED.slice(0, 12))), knowing(SLASHED))).toBe(true);
    expect(cutCheck(bytes(JUNK, 'see ', percent(SLASHED.slice(0, 7))), knowing(SLASHED))).toBe(false);
  });

  it('finds a value sent as UTF-8 with letters beyond ASCII, cut after or inside one', () => {
    expect(cutCheck(bytes(JUNK, ' ', utf8(ACCENTED.slice(0, 12))), knowing(ACCENTED))).toBe(true);
    expect(cutCheck(bytes(JUNK, ' ', utf8(EARLY.slice(0, 10))), knowing(EARLY))).toBe(true);
    // Inside ö: its first byte only.
    expect(cutCheck(bytes(JUNK, ' ', utf8(EARLY.slice(0, 5)), [0xc3]), knowing(EARLY + 'x'))).toBe(false);
    const nine = utf8(EARLY.slice(0, 9));
    expect(cutCheck(bytes(JUNK, ' ', nine, [0xc3]), knowing(EARLY))).toBe(true);
    expect(cutCheck(bytes(JUNK, ' ', utf8(EMOJI.slice(0, 12))), knowing(EMOJI))).toBe(true);
    // à is C3 A0: the A0 doesn't end the run.
    const grave = 'Zq9xTk7L' + 'à' + 'm2Pw4Rt8Vn6';
    expect(cutCheck(bytes(JUNK, ' ', utf8(grave.slice(0, 12))), knowing(grave))).toBe(true);
  });

  it('doesn’t find 7 characters, more after, or the bytes whole', () => {
    expect(cutCheck(bytes(JUNK, ' ', utf8(EARLY.slice(0, 7))), knowing(EARLY))).toBe(false);
    expect(cutCheck(bytes(JUNK, ' ', utf8(EARLY.slice(0, 12)), ' x'), knowing(EARLY))).toBe(false);
    expect(secretInBytes(bytes(JUNK, ' ', utf8(EARLY.slice(0, 12))), knowing(EARLY))).toBe(false);
  });

  it('stops at bytes that aren’t UTF-8 or are control bytes inside the start', () => {
    const [a, b] = [utf8(EARLY.slice(0, 4)), utf8(EARLY.slice(4, 12))];
    for (const [label, mid] of [
      ['stray continuation', [0x80]],
      ['overlong /', [0xc0, 0xaf]],
      ['a surrogate', [0xed, 0xa0, 0x80]],
      ['0xff', [0xff]],
      ['a control byte', [0x05]],
    ] as const) {
      expect(cutCheck(bytes(JUNK, ' ', a, [...mid], b), knowing(EARLY)), label).toBe(false);
    }
  });

  it('doesn’t read an overlong form or an encoded surrogate as a character', () => {
    // `/` written in three bytes (E0 80 AF), which UTF-8 doesn't allow: not the value's `/`.
    const slashed = 'Zq9xTk7L' + 'é/' + 'm2Pw4Rt8';
    expect(cutCheck(bytes(JUNK, ' ', utf8('Zq9xTk7Lé'), [0xe0, 0x80, 0xaf], 'm2P'), knowing(slashed))).toBe(
      false,
    );
    expect(cutCheck(bytes(JUNK, ' ', utf8('Zq9xTk7Lé/m2P')), knowing(slashed))).toBe(true);
    // A surrogate's three bytes (ED A0 80) aren't the lone surrogate JSON can teach.
    const lone = 'Zq9xTk7L' + '\ud800' + 'm2Pw4Rt8';
    expect(cutCheck(bytes(JUNK, ' ', 'Zq9xTk7L', [0xed, 0xa0, 0x80], 'm2P'), knowing(lone))).toBe(false);
  });

  it('holds back only the first bytes of a real character at the end, not bytes UTF-8 never uses', () => {
    const start = bytes(JUNK, ' ', utf8(EARLY.slice(0, 12)));
    // F0 and C3 begin characters; F8 and C0 begin none, so the run ends after them: nothing left.
    expect(cutCheck(bytes(start, [0xf0]), knowing(EARLY))).toBe(true);
    expect(cutCheck(bytes(start, [0xc3]), knowing(EARLY))).toBe(true);
    expect(cutCheck(bytes(start, [0xf8]), knowing(EARLY))).toBe(false);
    expect(cutCheck(bytes(start, [0xc0]), knowing(EARLY))).toBe(false);
  });

  it('holds back a lead and second byte only if that lead allows that second byte', () => {
    const start = bytes(JUNK, ' ', utf8(EARLY.slice(0, 12)));
    // The first bytes of real characters: E0 A0, ED 9F, F0 90, F0 90 80, F4 8F, F4 8F BF.
    for (const tail of [
      [0xe0, 0xa0],
      [0xed, 0x9f],
      [0xf0, 0x90],
      [0xf0, 0x90, 0x80],
      [0xf4, 0x8f],
      [0xf4, 0x8f, 0xbf],
      [0xe2, 0x82],
    ]) {
      expect(cutCheck(bytes(start, tail), knowing(EARLY)), Buffer.from(tail).toString('hex')).toBe(true);
    }
    // Overlong (E0 80, F0 8F), a surrogate (ED A0) and past U+10FFFF (F4 90): no character starts so.
    for (const tail of [
      [0xe0, 0x80],
      [0xe0, 0x9f],
      [0xed, 0xa0],
      [0xf0, 0x8f],
      [0xf4, 0x90],
      [0xf4, 0x90, 0x80],
    ]) {
      expect(cutCheck(bytes(start, tail), knowing(EARLY)), Buffer.from(tail).toString('hex')).toBe(false);
    }
  });

  it('doesn’t read four bytes past U+10FFFF as a character', () => {
    // F4 90 80 80 would be U+110000; the same with F4 8F BF BF is U+10FFFF, a real one.
    // Read as a character anyway, it would give DC00 DC00, which a value JSON taught can hold.
    const beyond = 'Zq9xTk7Lé' + '\udc00\udc00' + 'm2Pw4R';
    expect(
      cutCheck(bytes(JUNK, ' ', utf8('Zq9xTk7Lé'), [0xf4, 0x90, 0x80, 0x80], 'm2P'), knowing(beyond)),
    ).toBe(false);
    const last = 'Zq9xTk7Lé' + String.fromCodePoint(0x10ffff) + 'm2Pw4R';
    expect(cutCheck(bytes(JUNK, ' ', utf8(last.slice(0, 12))), knowing(last))).toBe(true);
  });

  it('starts a range at a character’s first byte, even from its second UTF-16 half', () => {
    // A value JSON taught starting with the low half of 😀: found from the emoji's first byte.
    const low = '\ude00' + 'Zq9xTk7Lm2Pw4R';
    const b = bytes(JUNK, ' é', utf8('😀Zq9xTk7Lm2P'));
    expect(startsAtCutEnd(b, knowing(low))).toEqual([[b.indexOf(Buffer.from([0xf0])), b.length]]);
  });

  it('gives the UTF-8 range from the value’s first byte, and reads a string as bytes', () => {
    const b = bytes(JUNK, ' ', utf8(EARLY.slice(0, 12)));
    const at = b.indexOf(utf8('p'));
    expect(startsAtCutEnd(b, knowing(EARLY))).toEqual([[at, b.length]]);
    const e = bytes(JUNK, ' ', utf8(EMOJI.slice(0, 12)));
    expect(startsAtCutEnd(e, knowing(EMOJI)).at(-1)).toEqual([e.indexOf(utf8('Z')), e.length]);
    for (const x of [b, e, bytes(b, [0xc3]), bytes(JUNK, [0xc3, 0xa9], ' ')]) {
      expect(startsAtCutEnd(x.toString('latin1'), knowing(EARLY, EMOJI))).toEqual(
        startsAtCutEnd(x, knowing(EARLY, EMOJI)),
      );
    }
  });

  it('doesn’t count a start already hidden', () => {
    const b = bytes(JUNK, ' ', utf8(EARLY.slice(0, 12)));
    const at = b.indexOf(utf8('p'));
    expect(cutCheck(b, knowing(EARLY), [[at, b.length]])).toBe(false);
    expect(cutCheck(b, knowing(EARLY), [[at + 4, b.length]])).toBe(true);
  });

  it('finds nothing in random bytes with many values known, quickly', () => {
    const known = new KnownValues();
    for (let i = 0; i < 10_000; i++) known.add(`Välue-${randomBytes(8).toString('hex')}`);
    const b = randomBytes(64 * 1024);
    const startedAt = performance.now();
    expect(startsAtCutEnd(b, known)).toEqual([]);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it('reads back no more than 8,192 bytes as UTF-8', () => {
    // A value may be 32 times its longest run of letters and digits: here a run of 125, then CJK.
    const run = randomBytes(63).toString('hex').slice(0, 125);
    const long = run + '你'.repeat(3_000);
    const tail = utf8(long.slice(0, -1));
    expect(tail.length).toBeGreaterThan(8_192);
    // Its start is more than 8,192 bytes back: past what's read.
    expect(cutCheck(bytes(JUNK, ' ', tail), knowing(long))).toBe(false);
    const short = run + '你'.repeat(2_000);
    expect(utf8(short).length).toBeLessThan(8_192);
    expect(cutCheck(bytes(JUNK, ' ', utf8(short.slice(0, -1))), knowing(short))).toBe(true);
  });
});

describe('the window', () => {
  it('masks a cut text item’s escaped end, and hides a cut binary item with an escaped or UTF-8 end', () => {
    const b = bytes(JUNK, 'see ', percent(SLASHED.slice(0, 12)));
    expect(maskBytes(b, 'application/octet-stream', true, knowing(SLASHED))).toEqual({
      hidden: HIDDEN_BINARY,
    });
    expect(maskBytes(b, 'application/octet-stream', false, knowing(SLASHED))).not.toHaveProperty('hidden');
    const u = bytes(JUNK, ' ', utf8(EARLY.slice(0, 12)));
    const [cut, whole] = maskMessages(
      [
        { bytes: u, binary: true, cut: true },
        { bytes: u, binary: true, cut: false },
      ],
      knowing(EARLY),
    );
    expect(cut).toEqual({ hidden: HIDDEN_BINARY });
    expect(whole).not.toHaveProperty('hidden');
  });

  const masking = (values: string[] = []): Masking => ({
    known: knowing(...values),
    version: 1,
    covered: true,
    full: false,
  });
  const grow = (m: Masking, values: string[]): Masking => {
    for (const v of values) m.known.add(v);
    return { ...m, version: m.version + 1 };
  };
  const textBody = (t: string): BodyContent => ({
    base64: Buffer.from(t).toString('base64'),
    size: t.length,
    truncated: false,
    contentType: 'text/plain',
    masked: { text: t, ranges: [] },
  });
  const shows = (body: BodyContent, cut: boolean) => {
    const m = masking();
    return newValueShows(body, askedNow(m), grow(m, [SLASHED]), cut);
  };

  it('finds a newly learned value’s escaped start at a shown body’s cut end', () => {
    expect(shows(textBody(`see ${percent(SLASHED.slice(0, 12))}`), true)).toBe(true);
    expect(shows(textBody(`{"a":"${json(SLASHED.slice(0, 12))}`), true)).toBe(true);
    expect(shows(textBody(`see ${percent(SLASHED.slice(0, 12))}`), false)).toBe(false);
    expect(shows(textBody(`see ${percent(SLASHED.slice(0, 7))}`), true)).toBe(false);
  });

  it('holds a stream entry with an escaped or UTF-8 start at its cut end', () => {
    const batch = (...values: string[]) => ({ runs: values.map(valueRuns), set: knowing(...values) });
    const text = (t: string, cut: boolean) => ({ kind: 'text' as const, text: t, cut });
    const raw = (b: Buffer, cut: boolean) => ({ kind: 'bytes' as const, text: b.toString('latin1'), cut });
    expect(mayShow(text(`see ${percent(SLASHED.slice(0, 12))}`, true), batch(SLASHED))).toBe(true);
    expect(mayShow(text(`see ${percent(SLASHED.slice(0, 12))}`, false), batch(SLASHED))).toBe(false);
    expect(mayShow(text(`see ${percent(SLASHED.slice(0, 12))}`, true), batch(OTHER))).toBe(false);
    expect(mayShow(raw(bytes(JUNK, ' ', utf8(EARLY.slice(0, 12))), true), batch(EARLY))).toBe(true);
    expect(mayShow(raw(bytes(JUNK, ' ', utf8(EARLY.slice(0, 7))), true), batch(EARLY))).toBe(false);
  });
});

describe('the window’s budget for cut ends', () => {
  const masking = (): Masking => ({ known: new KnownValues(), version: 1, covered: true, full: false });
  /** Whether cut entries wait to be looked up in slices: their cut ends cost more than the budget. */
  const waits = (
    entries: Array<{ kind: 'text' | 'bytes'; text: string }>,
    shared: Array<{ kind: 'text' | 'bytes'; text: string; cut: true }> = [],
  ): boolean => {
    const m = masking();
    const r = new StreamRemask(m);
    r.learn({ id: 's', from: 0, values: [], size: 0, covered: 0 });
    const asked = askedNow(m);
    entries.forEach((e, i) => r.put(i, { ...e, cut: true }, asked, { id: 's', covered: 0 }));
    // Each entry again, as the same object: costed from what was worked out the first time.
    shared.forEach((e, i) => r.put(entries.length + i, e, asked, { id: 's', covered: 0 }));
    m.known.add(SLASHED);
    r.advance({ ...m, version: 2 });
    return r.working;
  };
  // Each costs its run's length times 1,000 for each way it's read.
  const n = (each: number) => Math.floor(LOOKUP_BUDGET / (4_000 * 1_000 * each));

  it('counts a text end’s percent-decoded and JSON-unescaped readings, only when it has `%` or `\\`', () => {
    const plain = 'w'.repeat(4_000);
    const count = n(1);
    expect(waits(Array.from({ length: count }, () => ({ kind: 'text', text: plain })))).toBe(false);
    for (const mark of ['%', '\\']) {
      const marked = plain.slice(1) + mark;
      expect(waits(Array.from({ length: count }, () => ({ kind: 'text', text: marked }))), mark).toBe(true);
    }
  });

  it('costs an entry put again as the same object as it did the first time', () => {
    // Half the entries each costs under the budget, put twice: the second costs the same, over it.
    const marked = { kind: 'text' as const, text: 'w'.repeat(3_999) + '%', cut: true as const };
    const half = Math.ceil(n(2) / 2);
    expect(
      waits(
        [],
        Array.from({ length: half }, () => ({ ...marked })),
      ),
    ).toBe(false);
    const once = Array.from({ length: half }, () => ({ ...marked }));
    expect(waits([], [...once, ...once])).toBe(true);
    const plain = { kind: 'text' as const, text: 'w'.repeat(4_000), cut: true as const };
    const twice = Array.from({ length: Math.floor(n(1) / 2) }, () => ({ ...plain }));
    expect(waits([], [...twice, ...twice])).toBe(false);
  });

  it('counts a bytes end’s UTF-8 reading only when it has a high byte, and reads on past 0xA0', () => {
    const chars = (b: Buffer) => b.toString('latin1');
    const count = n(2);
    const plain = chars(Buffer.alloc(4_000, 0x77));
    expect(waits(Array.from({ length: count }, () => ({ kind: 'bytes', text: plain })))).toBe(false);
    const high = chars(Buffer.concat([Buffer.alloc(3_999, 0x77), Buffer.from([0xe9])]));
    expect(waits(Array.from({ length: count }, () => ({ kind: 'bytes', text: high })))).toBe(true);
    // à is C3 A0: a run of them is one run, not one cut at each A0.
    const graves = chars(Buffer.from('à'.repeat(2_000), 'utf8'));
    expect(waits(Array.from({ length: count }, () => ({ kind: 'bytes', text: graves })))).toBe(true);
    // The same with a space in place of each A0: no run to read.
    const spaced = chars(Buffer.from('\u00c3 '.repeat(2_000), 'latin1'));
    expect(waits(Array.from({ length: count }, () => ({ kind: 'bytes', text: spaced })))).toBe(false);
  });
});

describe('a redacted HAR', () => {
  const entry = (content: Record<string, unknown>) => ({
    startedDateTime: '2026-12-04T00:00:00.000Z',
    time: 1,
    request: {
      method: 'GET',
      url: 'https://api.example/file',
      httpVersion: 'HTTP/1.1',
      headers: [{ name: 'Authorization', value: `Bearer ${SLASHED}` }],
      queryString: [],
      cookies: [],
      headersSize: -1,
      bodySize: 0,
    },
    response: {
      status: 200,
      statusText: 'OK',
      httpVersion: 'HTTP/1.1',
      headers: [{ name: 'Content-Type', value: String(content.mimeType) }],
      cookies: [],
      content,
      redirectURL: '',
      headersSize: -1,
      bodySize: 0,
    },
    cache: {},
    timings: { send: 0, wait: 1, receive: 0 },
  });
  const exported = (e: ReturnType<typeof entry>, cut: boolean) => {
    const known = new KnownValues();
    collectKnown(e as never, known);
    const meta = { cut: { request: false, response: cut }, base64Frames: [], cutFrames: [] };
    const out = redactHarEntry(e as never, meta, known) as unknown as {
      entry: { response: { content: { text?: string } } };
      leftOut: number;
    };
    return { text: out.entry.response.content.text, leftOut: out.leftOut };
  };

  it('redacts a cut JSON body’s escaped end, and keeps it whole', () => {
    const body = `{"a":"${json(SLASHED.slice(0, 12))}`;
    const content = { size: body.length, mimeType: 'application/json', text: body };
    const cut = exported(entry(content), true);
    expect(cut.text).not.toContain(json(SLASHED.slice(0, 12)));
    expect(cut.text).toContain('[redacted]');
    expect(exported(entry(content), false).text).toBe(body);
  });

  it('leaves out a cut binary body with a UTF-8 start of a value it knows', () => {
    const b = bytes(JUNK, ' ', utf8(`${SLASHED.slice(0, 4)}é${SLASHED.slice(4, 11)}`));
    const value = `${SLASHED.slice(0, 4)}é${SLASHED.slice(4)}`;
    const e = entry({
      size: b.length,
      mimeType: 'application/octet-stream',
      text: b.toString('base64'),
      encoding: 'base64',
    });
    e.request.headers.push({ name: 'X-Api-Key', value });
    expect(exported(e, true)).toMatchObject({ text: undefined, leftOut: 1 });
    expect(exported(e, false)).toMatchObject({ text: b.toString('base64'), leftOut: 0 });
  });
});
