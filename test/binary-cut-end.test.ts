import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { collectKnown, redactHarEntry } from '../src/backend/har-redact';
import { HIDDEN_BINARY, maskBytes, maskMessages } from '../src/backend/mask-body';
import { KnownValues, secretInBytes } from '../src/shared/redact-body';

// The start of a known secret at the end of bytes of which only the start was kept (a binary or
// unreadable body or message, cut), found by the byte check: hidden in the window, left out of a
// redacted HAR. A whole item, or one where the value's start isn't at the end, is as before.

type Json = Record<string, unknown>;

const SECRET = 'Zq9x' + 'Tk7Lm2Pw4Rt8Vn6Yb3';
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

const cutCheck = (b: Uint8Array, known = knowing(SECRET), extra: { skip?: Array<[number, number]> } = {}) =>
  secretInBytes(b, known, { cut: true, ...extra });

/**
 * Bytes that look random and are the same every run (mulberry32, seeded). Truly random ones now and
 * then spell something that reads as a secret, which the check rightly finds.
 */
function fixedRandom(seed: number): (length: number) => Buffer {
  let state = seed;
  const byte = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) & 0xff;
  };
  return (length) => Buffer.from(Array.from({ length }, byte));
}

describe('the byte check, for bytes cut short', () => {
  it('finds 8, 12 or 20 characters of a known value at the end, after binary bytes', () => {
    for (const n of [8, 12, 20]) expect(cutCheck(bytes(JUNK, 'see ', SECRET.slice(0, n))), `${n}`).toBe(true);
  });

  it('doesn’t find 7, or the same bytes whole, or a start with more after it', () => {
    expect(cutCheck(bytes(JUNK, 'see ', SECRET.slice(0, 7)))).toBe(false);
    const ending = bytes(JUNK, 'see ', SECRET.slice(0, 12));
    expect(secretInBytes(ending, knowing(SECRET))).toBe(false);
    expect(secretInBytes(ending, knowing(SECRET), { cut: false })).toBe(false);
    expect(cutCheck(bytes(JUNK, 'see ', SECRET.slice(0, 12), ' more'))).toBe(false);
  });

  it('looks past up to 3 bytes a character cut in half leaves, but not 4, nor control bytes', () => {
    const start = bytes(JUNK, 'see ', SECRET.slice(0, 12));
    expect(cutCheck(bytes(start, [0xc3]))).toBe(true);
    expect(cutCheck(bytes(start, [0xe2, 0x82]))).toBe(true);
    expect(cutCheck(bytes(start, [0xf0, 0x9f, 0x98]))).toBe(true);
    expect(cutCheck(bytes(start, [0xf0, 0x9f, 0x98, 0x80]))).toBe(false);
    expect(cutCheck(bytes(start, '\n'))).toBe(false);
    // The trim doesn't lower the 8-character floor.
    expect(cutCheck(bytes(JUNK, 'see ', SECRET.slice(0, 7), [0xc3]))).toBe(false);
    // A whole character after the start is taken as a cut one, which can't be told apart: hidden.
    expect(cutCheck(bytes(start, [0xc3, 0xa9]))).toBe(true);
    expect(cutCheck(bytes(start, [0x05]))).toBe(false);
    // NULs are passed over, as in the rest of the check.
    expect(cutCheck(bytes(start, [0, 0, 0]))).toBe(true);
    expect(cutCheck(bytes(start, [0, 0xc3, 0]))).toBe(true);
  });

  it('finds it in UTF-16 and UTF-32, with or without a byte-order mark, cut mid-unit too', () => {
    const tail = `see ${SECRET.slice(0, 12)}`;
    const le = Buffer.from(tail, 'utf16le');
    const be = Buffer.from(le).swap16();
    expect(cutCheck(bytes([0xff, 0xfe], le))).toBe(true);
    expect(cutCheck(le)).toBe(true);
    expect(cutCheck(bytes([0xfe, 0xff], be))).toBe(true);
    expect(cutCheck(be)).toBe(true);
    // Cut mid-unit: LE keeps the next character's low byte, BE a lone NUL.
    expect(cutCheck(bytes(le, Buffer.from(SECRET[12]!, 'utf16le').subarray(0, 1)))).toBe(true);
    expect(cutCheck(bytes(be, [0]))).toBe(true);
    const utf32 = Buffer.concat([...tail].map((c) => Buffer.from([c.charCodeAt(0), 0, 0, 0])));
    expect(cutCheck(utf32)).toBe(true);
  });

  it('finds a value with Latin-1 letters sent as Latin-1 at the end', () => {
    const value = 'pässwörd-' + 'Zq9xTk7Lm2Pw';
    expect(cutCheck(bytes(JUNK, ' ', Buffer.from(value.slice(0, 12), 'latin1')), knowing(value))).toBe(true);
  });

  it('counts a tail only if what was already hidden doesn’t cover all of it', () => {
    const b = bytes(JUNK, 'see ', SECRET.slice(0, 12));
    const at = b.indexOf(SECRET.slice(0, 12));
    expect(cutCheck(b, knowing(SECRET), { skip: [[at, b.length]] })).toBe(false);
    expect(cutCheck(b, knowing(SECRET), { skip: [[at, at + 4]] })).toBe(true);
  });

  it('finds nothing with nothing known, or in random bytes with many values known', () => {
    expect(cutCheck(bytes(JUNK, 'see ', SECRET.slice(0, 12)), new KnownValues())).toBe(false);
    const many = new KnownValues();
    const next = fixedRandom(1);
    for (let i = 0; i < 10_000; i++) many.add(next(12).toString('base64url'));
    expect(many.size).toBe(10_000);
    for (let i = 0; i < 20; i++) expect(cutCheck(next(64 * 1024), many), `round ${i}`).toBe(false);
  });

  it('finds what random bytes spell by chance, if it reads as a secret: a name and its value', () => {
    // Seen in one of 38,759 random 64 KB runs; why the test above has fixed bytes.
    const spelled = 'pw=' + 'WYsLLRt';
    const none = new KnownValues();
    expect(cutCheck(bytes(JUNK, spelled, JUNK), none)).toBe(true);
    expect(cutCheck(bytes(JUNK, spelled.replace('=', '\x05'), JUNK), none)).toBe(false);
  });

  it('gives up within its budget on a long run of a shared start, and hides it', () => {
    // Every value shares the run's start and runs long before it differs, so each compare goes
    // far before it fails: only the budget keeps this quick.
    const head = SECRET.slice(0, 8);
    const known = new KnownValues();
    // Under the longest a known value can be (4,096 characters).
    for (let i = 0; i < 2_000; i++) known.add(head + 'Z'.repeat(8) + head.repeat(400) + i);
    const b = bytes(Buffer.from(randomBytes(60 * 1024).map((x) => x | 0x80)), head.repeat(400));
    const startedAt = performance.now();
    expect(cutCheck(b, known)).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  // Once known limits (#252), now found; each with its negative.
  it('finds a start written percent-encoded, not one 7 characters long', () => {
    const slashed = `${SECRET.slice(0, 4)}/${SECRET.slice(4)}`;
    const encoded = (n: number) => encodeURIComponent(slashed.slice(0, n));
    expect(cutCheck(bytes(JUNK, 'see ', encoded(13)), knowing(slashed))).toBe(true);
    expect(cutCheck(bytes(JUNK, 'see ', encoded(7)), knowing(slashed))).toBe(false);
    // Not at the end: more after it.
    expect(cutCheck(bytes(JUNK, 'see ', encoded(13), ' more'), knowing(slashed))).toBe(false);
  });

  it('finds a value sent as UTF-8 and cut past a letter beyond ASCII after its first 8', () => {
    const accented = 'Zq9xTk7L' + 'é' + 'm2Pw4Rt8Vn6';
    expect(cutCheck(bytes(JUNK, ' ', Buffer.from(accented.slice(0, 12), 'utf8')), knowing(accented))).toBe(
      true,
    );
    // Another value with the same first 8 isn't taken for it.
    expect(
      cutCheck(bytes(JUNK, ' ', Buffer.from(accented.slice(0, 8) + 'ü' + 'm2P', 'utf8')), knowing(accented)),
    ).toBe(false);
  });
});

describe('the window', () => {
  it('hides a cut binary item whose end starts a known value, and shows it whole', () => {
    const b = bytes(JUNK, 'see ', SECRET.slice(0, 12));
    expect(maskBytes(b, 'application/octet-stream', true, knowing(SECRET))).toEqual({
      hidden: HIDDEN_BINARY,
    });
    expect(maskBytes(b, 'application/octet-stream', false, knowing(SECRET))).not.toHaveProperty('hidden');
  });

  it('hides a cut binary message whose end starts a known value, and shows it whole', () => {
    const b = bytes(JUNK, 'see ', SECRET.slice(0, 12));
    const [cut, whole] = maskMessages(
      [
        { bytes: b, binary: true, cut: true },
        { bytes: b, binary: true, cut: false },
      ],
      knowing(SECRET),
    );
    expect(cut).toEqual({ hidden: HIDDEN_BINARY });
    expect(whole).not.toHaveProperty('hidden');
  });

  it('masks a cut UTF-16 or Latin-1 text’s end as text, not hiding it whole', () => {
    const tail = `see ${SECRET.slice(0, 12)}`;
    for (const [label, b, type] of [
      ['UTF-16BE', bytes([0xfe, 0xff], Buffer.from(tail, 'utf16le').swap16()), 'application/octet-stream'],
      ['UTF-16LE', bytes([0xff, 0xfe], Buffer.from(tail, 'utf16le')), 'text/plain'],
      ['Latin-1', bytes('caf', [0xe9], ' ', tail), 'text/plain; charset=iso-8859-1'],
    ] as const) {
      const out = maskBytes(b, type, true, knowing(SECRET)) as {
        hidden?: string;
        bytes?: Uint8Array;
        ranges?: Array<[number, number]>;
      };
      expect(out.hidden, label).toBeUndefined();
      // The value's start is hidden, to the end.
      expect(out.ranges?.at(-1)?.[1], label).toBe(b.length);
      expect(Buffer.from(out.bytes!).toString('latin1'), label).not.toContain(SECRET.slice(0, 12));
      expect(Buffer.from(out.bytes!).toString('utf16le'), label).not.toContain(SECRET.slice(0, 12));
    }
  });
});

describe('a redacted HAR', () => {
  const entry = (body: Uint8Array, mimeType: string): Json => ({
    startedDateTime: '2026-12-01T00:00:00.000Z',
    time: 1,
    request: {
      method: 'GET',
      url: 'https://api.example/file',
      httpVersion: 'HTTP/1.1',
      headers: [{ name: 'Authorization', value: `Bearer ${SECRET}` }],
      queryString: [],
      cookies: [],
      headersSize: -1,
      bodySize: 0,
    },
    response: {
      status: 200,
      statusText: 'OK',
      httpVersion: 'HTTP/1.1',
      headers: [{ name: 'Content-Type', value: mimeType }],
      cookies: [],
      content: {
        size: body.length,
        mimeType,
        text: Buffer.from(body).toString('base64'),
        encoding: 'base64',
      },
      redirectURL: '',
      headersSize: -1,
      bodySize: body.length,
    },
    cache: {},
    timings: { send: 0, wait: 1, receive: 0 },
  });
  const exported = (e: Json, cut: boolean) => {
    const known = new KnownValues();
    collectKnown(e, known);
    const meta = { cut: { request: false, response: cut }, base64Frames: [], cutFrames: [] };
    const out = redactHarEntry(e, meta, known) as unknown as { entry: Json; leftOut: number };
    return {
      text: (out.entry.response as { content: { text?: string } }).content.text,
      leftOut: out.leftOut,
    };
  };

  it('leaves out a cut binary body whose end starts a known value, and keeps it whole', () => {
    const b = bytes(JUNK, 'see ', SECRET.slice(0, 12));
    expect(exported(entry(b, 'application/octet-stream'), true)).toEqual({ text: undefined, leftOut: 1 });
    expect(exported(entry(b, 'application/octet-stream'), false)).toEqual({
      text: b.toString('base64'),
      leftOut: 0,
    });
  });

  it('leaves out cut UTF-16 of a type that isn’t text, and keeps it whole', () => {
    const b = bytes([0xff, 0xfe], Buffer.from(`see ${SECRET.slice(0, 12)}`, 'utf16le'));
    expect(exported(entry(b, 'application/octet-stream'), true).leftOut).toBe(1);
    expect(exported(entry(b, 'application/octet-stream'), false).leftOut).toBe(0);
  });

  it('still writes cut Latin-1 text, its end redacted, rather than leave it out', () => {
    const b = bytes('caf', [0xe9], ' see ', SECRET.slice(0, 12));
    const out = exported(entry(b, 'text/plain; charset=iso-8859-1'), true);
    expect(out.leftOut).toBe(0);
    expect(Buffer.from(out.text ?? '', 'base64').toString('latin1')).toBe('café see [redacted]');
  });
});
