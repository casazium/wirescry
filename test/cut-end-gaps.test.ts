/**
 * Three gaps at a cut end that Hide Secrets and HAR export used to miss, now closed: a known
 * value's start written with `+` for a space in a form body, written with two encodings at once
 * (percent-encoding and JSON's escapes, either inside the other), and one so long that, escaped,
 * its start is more than 4,096 characters before the cut. And what stays as it was: `+` read as
 * written outside form bodies, a run as written read back no more than 4,096 characters, and a
 * start escaped twice over, every character, further back than CUT_END_LONG.
 */
import { describe, expect, it } from 'vitest';
import { collectKnown, redactHarEntry } from '../src/backend/har-redact';
import { HIDDEN_BINARY, maskBytes, maskMessages } from '../src/backend/mask-body';
import type { BodyContent } from '../src/shared/api';
import { askedNow, newValueShows, QUICK_ABOVE } from '../src/renderer/src/remask';
import type { Masking } from '../src/renderer/src/secrets';
import { LOOKUP_BUDGET, mayShow, StreamRemask, valueRuns } from '../src/renderer/src/stream-remask';
import {
  CUT_END_LONG,
  cutRunStart,
  cutStop,
  KnownValues,
  redactBody,
  secretInBytes,
  startsAtCutEnd,
} from '../src/shared/redact-body';

// Fake tokens, made at run time so the file holds nothing a secret scanner flags.
const SPACED = 'Zq9xTk7L ' + 'm2Pw4Rt8 Vn6Yb3Hc5';
const SLASHED = 'Zq9x' + '/Tk7Lm2Pw4Rt8Vn6Yb3Hc5';
const PLUSSED = 'Zq9x' + '+Tk7Lm2Pw4Rt8Vn6Yb3Hc5';
const FORM = 'application/x-www-form-urlencoded';
const RUN = 'Hp3kWd8Ns5Qa1Xc7Jv2Mf'.repeat(10);
/** A value of `n` euro signs between a start and a run long enough to be kept (MAX_LENGTH_PER_RUN). */
const euros = (n: number, run = RUN) => 'Zq9xTk7L' + '€'.repeat(n) + run;

const knowing = (...values: string[]): KnownValues => {
  const known = new KnownValues();
  for (const value of values) known.add(value);
  expect(known.size, 'every value kept').toBe(values.length);
  return known;
};
/** What a cut text body shows of its end, by type: the last span's text, or undefined. */
const hidden = (text: string, known: KnownValues, type = 'text/plain', cut = true): string | undefined => {
  const spans = redactBody(text, type, known, { cut }).spans;
  return spans.length > 0 ? text.slice(spans.at(-1)!.start, spans.at(-1)!.end) : undefined;
};
const form = (t: string) => encodeURIComponent(t).replaceAll('%20', '+');
const percent = (t: string) => encodeURIComponent(t);
/** Every character as `\u00XX`. */
const jsonAll = (t: string) =>
  [...t].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');

describe('a `+` for a space at a form body’s cut end', () => {
  it('hides it, from the value’s start, with or without other escapes', () => {
    const tail = form(SPACED.slice(0, 14));
    expect(tail).toContain('+');
    expect(tail).not.toContain('%');
    expect(hidden(`a=1&b=${tail}`, knowing(SPACED), FORM)).toBe(tail);
    // With an escape in it, and with the cut inside an escape.
    const bang = 'Zq9xTk7L m2!Pw4Rt8Vn6';
    expect(hidden(`a=${form(bang.slice(0, 13))}`, knowing(bang), FORM)).toBe(form(bang.slice(0, 13)));
    expect(hidden(`a=${form(bang.slice(0, 12))}%2`, knowing(bang), FORM)).toBe(
      `${form(bang.slice(0, 12))}%2`,
    );
  });

  it('reads the type as the backend does: any case, with parameters', () => {
    const tail = form(SPACED.slice(0, 14));
    expect(hidden(`a=${tail}`, knowing(SPACED), 'Application/X-WWW-Form-Urlencoded; charset=utf-8')).toBe(
      tail,
    );
  });

  it('still reads a `+` as written in a form body: a base64 value sent raw', () => {
    const tail = PLUSSED.slice(0, 14);
    expect(hidden(`a=${tail}`, knowing(PLUSSED), FORM)).toBe(tail);
    // And as `%2B`.
    expect(hidden(`a=${percent(PLUSSED.slice(0, 14))}`, knowing(PLUSSED), FORM)).toBeDefined();
  });

  it('doesn’t read `+` as a space outside form bodies, or hide a `+` tail of nothing known', () => {
    const tail = form(SPACED.slice(0, 14));
    for (const type of ['text/plain', 'application/json', 'multipart/form-data; boundary=x', 'text/html'])
      expect(hidden(`a=${tail}`, knowing(SPACED), type), type).toBeUndefined();
    expect(hidden(`a=${tail}`, knowing(SLASHED), FORM)).toBeUndefined();
    // Not cut, or more after it: nothing.
    expect(hidden(`a=${tail}`, knowing(SPACED), FORM, false)).toBeUndefined();
    expect(hidden(`a=${tail}&b=1`, knowing(SPACED), FORM)).toBeUndefined();
    // 7 characters aren't enough.
    expect(hidden(`a=${form(SPACED.slice(0, 7))}`, knowing(SPACED), FORM)).toBeUndefined();
  });

  it('is found in a form body’s bytes, read as Latin-1, by the backend and the window', () => {
    const tail = form(SPACED.slice(0, 14));
    // 0xE9 isn't UTF-8 on its own: the body is read as Latin-1, so the window has no text of it.
    const body = Buffer.concat([Buffer.from('n=Andr'), Buffer.from([0xe9]), Buffer.from(`&b=${tail}`)]);
    const masked = maskBytes(body, FORM, true, knowing(SPACED));
    expect(masked).toHaveProperty('ranges');
    const { ranges } = masked as { ranges: Array<[number, number]> };
    expect(body.subarray(ranges.at(-1)![0], ranges.at(-1)![1]).toString('latin1')).toBe(tail);
    expect(startsAtCutEnd(body, knowing(SPACED), { form: true }).length).toBeGreaterThan(0);
    expect(startsAtCutEnd(body, knowing(SPACED))).toEqual([]);
    expect(secretInBytes(body, knowing(SPACED), { cut: true, type: FORM })).toBe(true);
    expect(secretInBytes(body, knowing(SPACED), { cut: true, type: 'text/plain' })).toBe(false);
    const content: BodyContent = {
      base64: body.toString('base64'),
      size: body.length,
      truncated: true,
      contentType: FORM,
      masked: { ranges: [] },
    };
    const m: Masking = { known: new KnownValues(), version: 1, covered: true, full: false };
    const asked = askedNow(m);
    m.known.add(SPACED);
    expect(newValueShows(content, asked, { ...m, version: 2 }, true)).toBe(true);
    expect(newValueShows({ ...content, contentType: 'text/plain' }, asked, { ...m, version: 2 }, true)).toBe(
      false,
    );
  });

  it('is found by the window in a form body’s text, short or over QUICK_ABOVE', () => {
    const tail = form(SPACED.slice(0, 14));
    const body = (prefix: string, type: string): BodyContent => {
      const text = `${prefix}a=${tail}`;
      return {
        base64: Buffer.from(text).toString('base64'),
        size: text.length,
        truncated: true,
        contentType: type,
        masked: { text, ranges: [] },
      };
    };
    const shows = (b: BodyContent) => {
      const m: Masking = { known: new KnownValues(), version: 1, covered: true, full: false };
      const asked = askedNow(m);
      m.known.add(SPACED);
      return newValueShows(b, asked, { ...m, version: 2 }, true);
    };
    const long = 'x=1&'.repeat(QUICK_ABOVE / 4 + 10);
    for (const prefix of ['', long]) {
      expect(shows(body(prefix, FORM)), `form ${prefix.length}`).toBe(true);
      expect(shows(body(prefix, 'text/plain')), `text ${prefix.length}`).toBe(false);
    }
  });

  it('stays as written in a stream’s message, in the window and in a HAR’s', () => {
    const tail = form(SPACED.slice(0, 14));
    // What the window reads a stream entry's cut end with: no `+` view.
    expect(knowing(SPACED).cutTail(`a=${tail}`)).toEqual([]);
    const [message] = maskMessages(
      [{ bytes: Buffer.from(`a=${tail}`), binary: false, cut: true }],
      knowing(SPACED),
    );
    expect(message).toMatchObject({ text: `a=${tail}` });
  });
});

describe('two encodings at once at a cut end', () => {
  it('reads JSON’s escapes, then percent: `\\/` with `%4C`, and a `%` written `\\u0025`', () => {
    expect(hidden(`{"a":"Zq9x\\/Tk7%4Cm2P`, knowing(SLASHED))).toBe('Zq9x\\/Tk7%4Cm2P');
    expect(hidden(`{"a":"Zq9x\\u00252FTk7Lm2P`, knowing(SLASHED))).toBe('Zq9x\\u00252FTk7Lm2P');
  });

  it('reads percent, then JSON’s escapes: JSON in a form field (`%5C%2F`, `%5Cu002f`)', () => {
    expect(hidden(`p=%7B%22a%22%3A%22Zq9x%5C%2FTk7Lm2P`, knowing(SLASHED), FORM)).toBe('Zq9x%5C%2FTk7Lm2P');
    expect(hidden(`p=Zq9x%5Cu002fTk7Lm2P`, knowing(SLASHED))).toBe('Zq9x%5Cu002fTk7Lm2P');
    // An escape split over percent escapes: `\` and `u002f` each written as escapes.
    expect(hidden(`p=Zq9x%5C%75%30%30%32%66Tk7Lm2P`, knowing(SLASHED))).toBe('Zq9x%5C%75%30%30%32%66Tk7Lm2P');
  });

  it('reads `+` as a space in both orders in a form body, and not elsewhere', () => {
    const value = 'Zq9x/Tk7L m2Pw4Rt8Vn6';
    // A JSON string in a form field, a space in it as `+`.
    const tail = 'Zq9x%5C%2FTk7L+m2P';
    expect(hidden(`p=${tail}`, knowing(value), FORM)).toBe(tail);
    expect(hidden(`p=${tail}`, knowing(value))).toBeUndefined();
    const other = 'Zq9x\\/Tk7L+m2P';
    expect(hidden(`p=${other}`, knowing(value), FORM)).toBe(other);
    expect(hidden(`p=${other}`, knowing(value), 'application/json')).toBeUndefined();
  });

  it('leaves out an escape the cut fell in, at either level, and maps the start to an escape’s start', () => {
    const value = 'Zq9x/Tk7Lm2Pw€4Rt8Vn6';
    for (const cutIn of ['%5C', '%5Cu', '%5Cu00', '%5Cu002', '%5C%75', '\\u002', '%E2%82', '%5Cu20']) {
      const tail = `Zq9x%5C%2FTk7Lm2Pw${cutIn}`;
      expect(hidden(`p=${tail}`, knowing(value)), cutIn).toBe(tail);
    }
    // The value starts inside a run of escapes: the span starts at the run's first escape, never inside one.
    const t = `p=%41%5C%2FTk7Lm2Pw`;
    const known = knowing('A/Tk7Lm2Pw4Rt8Vn6');
    expect(hidden(t, known)).toBe('%41%5C%2FTk7Lm2Pw');
  });

  it('doesn’t make a start from an escape it doesn’t know, or from 7 characters', () => {
    // `\q` isn't an escape: `Zq9x\qTk7L…` isn't `Zq9x/Tk7L…`.
    expect(hidden(`p=Zq9x%5CqTk7Lm2Pw`, knowing(SLASHED))).toBeUndefined();
    expect(hidden(`p=Zq9x%5C%2F`, knowing(SLASHED))).toBeUndefined();
    expect(hidden(`p=Zq9x%5C%2FTk7Lm2P more`, knowing(SLASHED))).toBeUndefined();
    // Decoded once each: `%255C%252F` is `%5C%2F`, then `\/`… no: three steps aren't read.
    expect(hidden(`p=Zq9x%255C%252FTk7Lm2P`, knowing(SLASHED))).toBeUndefined();
  });
});

describe('a long escaped value at a cut end', () => {
  it('hides a start written escaped more than 4,096 characters before the cut', () => {
    const value = euros(1500);
    const tail = percent(value.slice(0, 1508 + 50));
    expect(tail.length).toBeGreaterThan(3 * 4096);
    expect(hidden(`see ${tail}`, knowing(value))).toBe(tail);
    // As JSON's escapes, and in a form body with `+`.
    const asJson = value.slice(0, 1558).replace(/€/g, '\\u20ac');
    expect(asJson.length).toBeGreaterThan(4096);
    expect(hidden(`{"a":"${asJson}`, knowing(value))).toBe(asJson);
    const spaced = 'Zq9xTk7L ' + '€'.repeat(1500) + RUN;
    expect(hidden(`a=${form(spaced.slice(0, 1560))}`, knowing(spaced), FORM)).toBe(
      form(spaced.slice(0, 1560)),
    );
  });

  it('hides a value of 4,096 characters, every one but its run escaped, cut one character short', () => {
    const value = 'Zq9xTk7L' + '€'.repeat(4096 - 8 - 128) + RUN.slice(0, 128);
    expect(value.length).toBe(4096);
    const tail = percent(value.slice(0, 4095));
    expect(tail.length).toBeLessThanOrEqual(CUT_END_LONG);
    expect(hidden(`see ${tail}`, knowing(value))).toBe(tail);
    // The span starts at the value's first character, after `see `.
    const spans = redactBody(`see ${tail}`, 'text/plain', knowing(value), { cut: true }).spans;
    expect(spans.at(-1)).toMatchObject({ start: 4, end: 4 + tail.length });
  });

  it('reads back a long escaped start from inside an escape, and still finds one after it', () => {
    // The read-back starts inside `%E2%82%AC`, with no stop before it: junk at its head, the start after.
    const value = euros(100, RUN.slice(0, 30));
    const tail = percent(value.slice(0, 120));
    const text = `${'%E2%82%AC'.repeat(5000)}${tail}`;
    expect(hidden(text, knowing(value))).toBe(tail);
  });

  it('finds it in bytes: as written, and after UTF-16’s NULs', () => {
    const value = euros(1500);
    const tail = percent(value.slice(0, 1558));
    const ascii = Buffer.concat([Buffer.from([0x80, 0x81, 0x05]), Buffer.from(` ${tail}`, 'latin1')]);
    expect(startsAtCutEnd(ascii, knowing(value))).toContainEqual([4, ascii.length]);
    expect(secretInBytes(ascii, knowing(value), { cut: true })).toBe(true);
    expect(maskBytes(ascii, 'application/octet-stream', true, knowing(value))).toEqual({
      hidden: HIDDEN_BINARY,
    });
    const utf16 = Buffer.from(` ${tail}`, 'utf16le');
    expect(startsAtCutEnd(utf16, knowing(value)).length).toBeGreaterThan(0);
    const batch = { runs: [valueRuns(value)], set: knowing(value) };
    expect(mayShow({ kind: 'bytes', text: utf16.toString('latin1'), cut: true }, batch)).toBe(true);
    expect(mayShow({ kind: 'text', text: `see ${tail}`, cut: true }, batch)).toBe(true);
  });

  it('still finds a value as written up to 4,096 characters before the cut', () => {
    const value = 'Zq9xTk7L' + '.'.repeat(3900) + RUN.slice(0, 188);
    expect(value.length).toBe(4096);
    expect(hidden(`see ${value.slice(0, 4095)}`, knowing(value))).toBe(value.slice(0, 4095));
    expect(hidden(`see ${value.slice(0, 4095)} `, knowing(value))).toBeUndefined();
  });

  it('misses a start escaped twice over, every character, further back than CUT_END_LONG', () => {
    // Each character percent-encoded, then each of those characters as `\u00XX`: 54 for a euro.
    const near = euros(600, RUN.slice(0, 30));
    const nearTail = jsonAll(percent(near.slice(0, 620)));
    expect(nearTail.length).toBeLessThan(CUT_END_LONG);
    expect(hidden(`{"a":"${nearTail}`, knowing(near))).toBe(nearTail);
    const far = euros(700, RUN.slice(0, 30));
    const farTail = jsonAll(percent(far.slice(0, 720)));
    expect(farTail.length).toBeGreaterThan(CUT_END_LONG);
    expect(hidden(`{"a":"${farTail}`, knowing(far))).toBeUndefined();
  });

  it('stops reading back at whitespace, a quote or an angle bracket, as `\\s` reads whitespace', () => {
    for (let c = 0; c < 0x10000; c++)
      expect(cutStop(c), c.toString(16)).toBe(/[\s"'<>]/.test(String.fromCharCode(c)));
    const value = euros(1500);
    const tail = percent(value.slice(0, 1558));
    // A stop inside the start: the run starts after it, and what's after it begins nothing known.
    const broken = tail.slice(0, 3000) + '"' + tail.slice(3000);
    expect(hidden(`see ${broken}`, knowing(value))).toBeUndefined();
    expect(cutRunStart(`ab cd`, 100)).toBe(3);
    expect(cutRunStart(`abcdef`, 2)).toBe(4);
  });
});

describe('the time a cut end takes', () => {
  const many = () => {
    const known = new KnownValues();
    for (let i = 0; i < 500; i++) known.add(`Zq9xTk7L${String(i).padStart(4, '0')}m2Pw4Rt8Vn6`);
    return known;
  };
  // Runs of escapes ending in one plain character: what made reading the trailing escapes slow.
  const worst = '%41'.repeat(Math.floor(CUT_END_LONG / 3)) + 'x';

  it('stays quick on a long run of escapes before a plain character, in text and in a form body', () => {
    // Timed in the cut end's reading alone: the rest of the body's rules take their own time.
    const known = many();
    const mixed = '\\u0041%41'.repeat(Math.floor(CUT_END_LONG / 9)) + 'x';
    for (const text of [`see ${worst}`, `see ${mixed}`]) {
      for (const isForm of [false, true]) {
        const started = performance.now();
        for (let k = 0; k < 10; k++) expect(known.cutTail(text, { form: isForm })).toEqual([]);
        expect(performance.now() - started, `${text.slice(4, 12)} ${isForm}`).toBeLessThan(300);
      }
    }
    expect(hidden(`see ${worst}`, known, FORM)).toBeUndefined();
  });

  it('stays quick in bytes and in one window entry', () => {
    const known = many();
    const b = Buffer.from(`see ${worst}`, 'latin1');
    let started = performance.now();
    for (let k = 0; k < 10; k++) startsAtCutEnd(b, known, { form: true });
    expect(performance.now() - started).toBeLessThan(300);
    const batch = { runs: [valueRuns('Zq9xTk7L0000m2Pw4Rt8Vn6')], set: known };
    started = performance.now();
    for (let k = 0; k < 10; k++) mayShow({ kind: 'text', text: `see ${worst}`, cut: true }, batch);
    expect(performance.now() - started).toBeLessThan(300);
  });

  it('costs a long escaped end in the window’s budget: searched 4,096 a view, decoded whole', () => {
    /** Whether these cut entries wait to be looked up in slices: they cost more than the budget. */
    const waits = (texts: string[]): boolean => {
      const m: Masking = { known: new KnownValues(), version: 1, covered: true, full: false };
      const r = new StreamRemask(m);
      r.learn({ id: 's', from: 0, values: [], size: 0, covered: 0 });
      const asked = askedNow(m);
      texts.forEach((text, i) => r.put(i, { kind: 'text', text, cut: true }, asked, { id: 's', covered: 0 }));
      m.known.add(SLASHED);
      r.advance({ ...m, version: 2 });
      return r.working;
    };
    // As written: 4,000 read back once, 4,000,000.
    const plain = 'w'.repeat(4_000);
    const fit = Math.floor(LOOKUP_BUDGET / (4_000 * 1_000));
    expect(waits(Array.from({ length: fit }, () => plain))).toBe(false);
    // `%` and `\\`: five views, each searching 4,096 (20,480,000) and decoding all 36,864 (3,686,400).
    const both = '\\u0041%41'.repeat(CUT_END_LONG / 9);
    expect(both.length).toBe(CUT_END_LONG);
    expect(waits([both, plain])).toBe(false);
    expect(waits([both, plain, plain])).toBe(true);
    // With `%` only: three views.
    const long = '%41'.repeat(CUT_END_LONG / 3);
    expect(waits([long, long])).toBe(false);
    expect(waits([long, long, long])).toBe(true);
  });
});

describe('a redacted HAR', () => {
  it('redacts a cut form body’s `+` start, and a long escaped one, and keeps them whole when not cut', () => {
    const exported = (body: string, type: string, cut: boolean, secret: string) => {
      const e = {
        startedDateTime: '2026-12-10T00:00:00.000Z',
        time: 1,
        request: {
          method: 'POST',
          url: 'https://api.example/login',
          httpVersion: 'HTTP/1.1',
          headers: [
            { name: 'X-Api-Key', value: secret },
            { name: 'Content-Type', value: type },
          ],
          queryString: [],
          cookies: [],
          headersSize: -1,
          bodySize: body.length,
          postData: { mimeType: type, text: body },
        },
        response: {
          status: 204,
          statusText: 'No Content',
          httpVersion: 'HTTP/1.1',
          headers: [],
          cookies: [],
          content: { size: 0, mimeType: 'text/plain' },
          redirectURL: '',
          headersSize: -1,
          bodySize: 0,
        },
        cache: {},
        timings: { send: 0, wait: 1, receive: 0 },
      };
      const known = new KnownValues();
      collectKnown(e as never, known);
      const meta = { cut: { request: cut, response: false }, base64Frames: [], cutFrames: [] };
      const out = redactHarEntry(e as never, meta, known) as unknown as {
        entry: { request: { postData?: { text?: string } } };
      };
      return out.entry.request.postData?.text;
    };
    const tail = form(SPACED.slice(0, 14));
    expect(exported(`a=${tail}`, FORM, true, SPACED)).not.toContain(tail);
    expect(exported(`a=${tail}`, FORM, false, SPACED)).toBe(`a=${tail}`);
    expect(exported(`a=${tail}`, 'text/plain', true, SPACED)).toBe(`a=${tail}`);
    const value = euros(1500);
    const long = percent(value.slice(0, 1558));
    expect(exported(`a=${long}`, 'text/plain', true, value)).not.toContain(long.slice(0, 100));
  });
});

describe('what a cut end still reads as before, or still misses', () => {
  it('misses a raw `+` that is part of the value in a form body where both encodings are undone', () => {
    // A base64 `+` sent raw is read as a space in the views with both undone.
    expect(hidden(`p=Zq9x%5C%2F+Tk7Lm2P`, knowing('Zq9x/+Tk7Lm2Pw4Rt8Vn6'), FORM)).toBeUndefined();
    // With `\/` alone, the JSON view reads it as written.
    expect(hidden(`p=Zq9x\\/+Tk7Lm2P`, knowing('Zq9x/+Tk7Lm2Pw4Rt8Vn6'), FORM)).toBe('Zq9x\\/+Tk7Lm2P');
  });

  it('doesn’t read percent-encoding twice over', () => {
    expect(hidden(`see Zq9x%252FTk7Lm2P`, knowing(SLASHED))).toBeUndefined();
  });

  it('finds a value that holds an escape’s text, sent as written and escaped', () => {
    const pct = 'tok%2F' + 'Hp3kWd8Ns5Qa1Xc7';
    expect(hidden(`see ${pct.slice(0, 14)}`, knowing(pct))).toBe(pct.slice(0, 14));
    expect(hidden(`see ${pct.slice(0, 14).replace('%', '%25')}`, knowing(pct))).toBeDefined();
    const slash = 'tok\\/' + 'Hp3kWd8Ns5Qa1Xc7';
    expect(hidden(`{"a":"${slash.slice(0, 13).replace('\\/', '\\\\\\/')}`, knowing(slash))).toBeDefined();
  });

  it('hides from the start of a run of escapes a value starts inside', () => {
    expect(hidden(`see %41%42%5Aq9x%2FTk7Lm2P`, knowing(SLASHED))).toBe('%41%42%5Aq9x%2FTk7Lm2P');
  });

  it('hides a start cut between a pair of surrogates, in either encoding', () => {
    const value = 'abcdefgh😀' + 'Hp3kWd8Ns5Qa1Xc7';
    expect(hidden(`{"a":"abcdefgh\\ud83d`, knowing(value))).toBe('abcdefgh\\ud83d');
    expect(hidden(`x=abcdefgh%F0%9F%98`, knowing(value))).toBe('abcdefgh%F0%9F%98');
  });

  it('gives no `+` view to undecodable bytes the backend has no type for; the window reads one there', () => {
    const tail = form(SPACED.slice(0, 14));
    const body = Buffer.concat([Buffer.from([0x80, 0x81, 0x05]), Buffer.from(` a=${tail}`)]);
    expect(secretInBytes(body, knowing(SPACED), { cut: true })).toBe(false);
    expect(startsAtCutEnd(body, knowing(SPACED), { form: true }).length).toBeGreaterThan(0);
  });
});

describe('a start shared by thousands of known values', () => {
  const crowd = () => {
    const known = new KnownValues();
    for (let i = 0; i < 9_000; i++) known.add(`AAAAAAAA${String(i).padStart(5, '0')}Zq9x`);
    return known;
  };
  const texts = [
    'A'.repeat(4_095) + 'x',
    '%41'.repeat(12_288) + 'x',
    ['%41', 'A', '%5Cu0041'].join('').repeat(Math.floor(CUT_END_LONG / 12)),
  ];

  it('gives up and hides the end when every candidate is counted, in text, bytes and a window entry', () => {
    // Past the budget the tail is hidden, as a long compare does; uncounted, each start walked all
    // 9,000 values and found nothing (50 to 100 ms in one window entry).
    const known = crowd();
    const batch = { runs: [valueRuns('AAAAAAAA00000Zq9x')], set: known };
    for (const text of texts) {
      const label = text.slice(0, 9);
      let started = performance.now();
      expect(known.cutTail(`see ${text}`).length, `text ${label}`).toBe(1);
      expect(performance.now() - started, `text ${label}`).toBeLessThan(200);
      started = performance.now();
      expect(
        startsAtCutEnd(Buffer.from(`see ${text}`, 'latin1'), known).length,
        `bytes ${label}`,
      ).toBeGreaterThan(0);
      expect(performance.now() - started, `bytes ${label}`).toBeLessThan(200);
      expect(mayShow({ kind: 'text', text: `see ${text}`, cut: true }, batch), `window ${label}`).toBe(true);
    }
  });

  it('still finds one of them at the end, and nothing where none starts', () => {
    const known = crowd();
    expect(known.cutTail('see AAAAAAAA04321Zq')).toEqual([{ start: 4, end: 19, kind: 'known value' }]);
    expect(known.cutTail('see AAAAAAAA0432xZq')).toEqual([]);
  });
});
