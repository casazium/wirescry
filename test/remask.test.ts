/**
 * The checks behind masking a shown body again (src/renderer/src/remask.ts): what's new since a
 * body was asked for, whether it shows in the body, whether a known value is left in it, and
 * whether two answers are the same.
 */
import { describe, expect, it } from 'vitest';
import type { BodyContent } from '../src/shared/api';
import { maskBytes } from '../src/backend/mask-body';
import {
  AGAIN_LEAST_MS,
  AGAIN_MOST_MS,
  againAfter,
  askedNow,
  behind,
  knownValueLeft,
  newValueShows,
  QUICK_ABOVE,
  sameBody,
  shownCut,
} from '../src/renderer/src/remask';
import type { Masking } from '../src/renderer/src/secrets';
import { KnownValues } from '../src/shared/redact-body';

// Fake tokens, made at run time so the file holds nothing a secret scanner flags.
const TOKEN = 'Zq9x' + 'Tk7Lm2Pw4Rt8Vn6Yb3';
const OTHER = 'Hp3k' + 'Wd8Ns5Qa1Xc7Jv2Mf';
const SHORT = 'Kp4W' + 'n8Rt2';

const masking = (values: string[] = []): Masking => {
  const known = new KnownValues();
  for (const v of values) known.add(v);
  return { known, version: 1, covered: true, full: false };
};
const grow = (m: Masking, values: string[]): Masking => {
  for (const v of values) m.known.add(v);
  return { ...m, version: m.version + 1 };
};
const text = (t: string, extra: Partial<BodyContent> = {}): BodyContent => ({
  base64: Buffer.from(t).toString('base64'),
  size: t.length,
  truncated: false,
  contentType: 'text/plain',
  masked: { text: t, ranges: [] },
  ...extra,
});
const binary = (t: string): BodyContent => ({
  base64: Buffer.from(t).toString('base64'),
  size: t.length,
  truncated: false,
  contentType: 'application/octet-stream',
  masked: { ranges: [], binary: true },
});

describe('behind', () => {
  it('is behind once the version rises or the set is replaced, not before', () => {
    const m = masking([OTHER]);
    const asked = askedNow(m);
    expect(behind(asked, m)).toBe(false);
    expect(behind(asked, { ...m, covered: false })).toBe(false);
    expect(behind(asked, grow(m, [TOKEN]))).toBe(true);
    expect(behind(asked, { ...masking([OTHER]), version: 1 })).toBe(true);
  });
});

describe('newValueShows', () => {
  it('finds a value learned since, standing alone, joined, encoded or in a form', () => {
    for (const body of [
      `a ${TOKEN} b`,
      `id-${TOKEN}-x`,
      `{"t":"${TOKEN}"}`,
      `q=${encodeURIComponent(TOKEN + ' x')}`,
      `abc${SHORT}xyz`,
    ]) {
      const m = masking();
      const asked = askedNow(m);
      expect(newValueShows(text(body), asked, grow(m, [TOKEN, SHORT]), false), body).toBe(true);
    }
  });

  it('control: a value learned before it was asked for, or one it doesn’t hold, isn’t new there', () => {
    const m = masking([TOKEN]);
    const asked = askedNow(m);
    expect(newValueShows(text(`a ${TOKEN} b`), asked, m, false)).toBe(false);
    expect(newValueShows(text(`a ${TOKEN} b`), asked, grow(m, [OTHER]), false)).toBe(false);
  });

  it('reads only the values after the body’s own place in the set', () => {
    const m = masking();
    const first = askedNow(m);
    const m2 = grow(m, [TOKEN]);
    const second = askedNow(m2);
    const m3 = grow(m2, [OTHER]);
    const body = text(`a ${TOKEN} b`);
    expect(newValueShows(body, first, m3, false)).toBe(true);
    expect(newValueShows(body, second, m3, false)).toBe(false);
  });

  it('finds a new value with a space written as + in a form, which only the standing-alone check reads', () => {
    const spaced = 'Ab3De6 ' + 'Gh9Jk2Lm5Np8xx';
    const m = masking();
    const asked = askedNow(m);
    const now = grow(m, [spaced]);
    expect(newValueShows(text(`q=${spaced.replace(' ', '+')}&x=1`), asked, now, false)).toBe(true);
    expect(newValueShows(text('q=Ab3De6+other&x=1'), asked, now, false)).toBe(false);
  });

  it('finds the start of a new value at a cut end only when cut', () => {
    const m = masking();
    const asked = askedNow(m);
    const body = text(`the end ${TOKEN.slice(0, 10)}`);
    const now = grow(m, [TOKEN]);
    expect(newValueShows(body, asked, now, true)).toBe(true);
    expect(newValueShows(body, asked, now, false)).toBe(false);
  });

  it('finds a new value in a binary body’s bytes', () => {
    const m = masking();
    const asked = askedNow(m);
    const now = grow(m, [TOKEN]);
    expect(newValueShows(binary(`\u0001${TOKEN}\u0002`), asked, now, false)).toBe(true);
    expect(newValueShows(binary('\u0001plain bytes\u0002'), asked, now, false)).toBe(false);
  });

  it('counts as found what it can’t read: a new set, text it has none of, too many new values', () => {
    const m = masking([OTHER]);
    const asked = askedNow(m);
    // A Clear or a rebuild: a new set, though as large.
    expect(newValueShows(text('plain words'), asked, { ...masking([TOKEN]), version: 2 }, false)).toBe(true);
    // UTF-16 or Latin-1: the backend sent no text. UTF-16 (NULs) can't be read here.
    const noText = (t: string): BodyContent => ({ ...text(t), masked: { ranges: [] } });
    expect(newValueShows(noText('x'), asked, grow(m, []), false)).toBe(false);
    const m2 = masking([OTHER]);
    const asked2 = askedNow(m2);
    const now2 = grow(m2, [TOKEN]);
    expect(newValueShows(noText('a\u0000b\u0000'), asked2, now2, false)).toBe(true);
    // Latin-1 shows an ASCII value byte for byte: found when there, not otherwise.
    expect(newValueShows(noText(`caf\u00e9 ${TOKEN}`), asked2, now2, false)).toBe(true);
    expect(newValueShows(noText('caf\u00e9 plain'), asked2, now2, false)).toBe(false);
    // A value beyond ASCII can't be looked for in Latin-1 bytes.
    const m4 = masking();
    const asked4 = askedNow(m4);
    expect(
      newValueShows(noText('caf\u00e9 plain'), asked4, grow(m4, ['Zq9x\u00e9Tk7Lm2Pw4Rt8Vn6']), false),
    ).toBe(true);
    // More new text than is checked at once.
    const m3 = masking();
    const asked3 = askedNow(m3);
    // Each value different throughout, so the set takes them all.
    let seed = 2_463_534_242;
    const letter = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      seed >>>= 0;
      return 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'[seed % 56]!;
    };
    const many: string[] = [];
    for (let i = 0; i < 5_600; i++) many.push(Array.from({ length: 200 }, letter).join(''));
    const big = grow(m3, many);
    expect(big.known.size).toBe(5_600);
    expect(big.known.full).toBe(false);
    expect(newValueShows(text('plain words'), asked3, big, false)).toBe(true);
  });

  it('never holds back a body the backend hid, or one not masked', () => {
    const m = masking();
    const asked = askedNow(m);
    const now = grow(m, [TOKEN]);
    expect(newValueShows({ ...text(TOKEN), masked: { hidden: 'no' } }, asked, now, false)).toBe(false);
    const { masked: _m, ...plain } = text(TOKEN);
    void _m;
    expect(newValueShows(plain, asked, now, false)).toBe(false);
  });
});

describe('newValueShows on a large body', () => {
  const big = (middle: string) => 'w '.repeat(QUICK_ABOVE) + middle + ' end';

  it('finds a new value as is, percent-encoded or in a form, by its run', () => {
    const spaced = 'Ab3/De6 ' + 'Gh9Jk2Lm5Np8xx';
    for (const body of [
      big(`a ${TOKEN} b`),
      big(`q=${encodeURIComponent(spaced)}`),
      big(`q=${spaced.replace(' ', '+')}`),
    ]) {
      const m = masking();
      const asked = askedNow(m);
      expect(newValueShows(text(body), asked, grow(m, [TOKEN, spaced]), false)).toBe(true);
    }
  });

  it('control: not one that isn’t there', () => {
    const m = masking();
    const asked = askedNow(m);
    expect(newValueShows(text(big('plain')), asked, grow(m, [TOKEN, OTHER]), false)).toBe(false);
  });

  it('counts as found a body that escapes a letter or digit, which breaks a run', () => {
    const fully = [...TOKEN].map((c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()).join('');
    for (const form of [
      `q=${fully}`,
      `q=${TOKEN.slice(0, 6)}%${TOKEN.charCodeAt(6).toString(16)}${TOKEN.slice(7)}`,
      `{"t":"${TOKEN.slice(0, 6)}\\u00${TOKEN.charCodeAt(6).toString(16)}${TOKEN.slice(7)}"}`,
      // Only a lower-case letter escaped, each way.
      `q=Z%71${TOKEN.slice(2)}`,
      `{"t":"Zq9\\u0078${TOKEN.slice(4)}"}`,
    ]) {
      const m = masking();
      const asked = askedNow(m);
      expect(newValueShows(text(big(form)), asked, grow(m, [TOKEN]), false), form).toBe(true);
      // The full search reads it in a small body too.
      const m2 = masking();
      expect(newValueShows(text(form), askedNow(m2), grow(m2, [TOKEN]), false), form).toBe(true);
    }
  });

  it('control: escapes of punctuation don’t count', () => {
    const m = masking();
    const asked = askedNow(m);
    expect(newValueShows(text(big('a%20b%2F c\\u0022d')), asked, grow(m, [TOKEN]), false)).toBe(false);
  });

  it('counts as found too many new values, or one with no run to look for', () => {
    const m = masking();
    const asked = askedNow(m);
    let seed = 12_345;
    const letter = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      seed >>>= 0;
      return 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'[seed % 56]!;
    };
    const values = Array.from({ length: 70 }, () => Array.from({ length: 24 }, letter).join(''));
    const grown = grow(m, values);
    expect(grown.known.size).toBe(70);
    expect(grown.known.full).toBe(false);
    expect(newValueShows(text(big('plain')), asked, grown, false)).toBe(true);
    // Control: 60 of them, none in the body, are looked up one by one.
    const m3 = masking();
    expect(newValueShows(text(big('plain')), askedNow(m3), grow(m3, values.slice(0, 60)), false)).toBe(false);
    const m2 = masking();
    const asked2 = askedNow(m2);
    // Runs of 3 at most, joined by punctuation: no run to look for.
    const choppy = 'ab1-cd2-ef3-gh4-ij5-kl6';
    const grown2 = grow(m2, [choppy]);
    expect(grown2.known.size).toBe(1);
    expect(newValueShows(text(big('plain')), asked2, grown2, false)).toBe(true);
  });

  it('finds the start of a new value at a cut end', () => {
    const m = masking();
    const asked = askedNow(m);
    const body = text(big(`then ${TOKEN.slice(0, 10)}`).replace(/ end$/, ''));
    expect(newValueShows(body, asked, grow(m, [TOKEN]), true)).toBe(true);
    const m2 = masking();
    expect(newValueShows(body, askedNow(m2), grow(m2, [TOKEN]), false)).toBe(false);
  });

  it('stays quick on 5 MB', () => {
    const body = text('word '.repeat(1_000_000));
    const m = masking([OTHER]);
    const asked = askedNow(m);
    const now = grow(m, [TOKEN, SHORT, 'Hq7n' + 'Ze3Wk8Ya2Lp']);
    const started = performance.now();
    expect(newValueShows(body, asked, now, true)).toBe(false);
    expect(knownValueLeft(body, now.known)).toBe(false);
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe('newValueShows when a search gives up', () => {
  it('counts a set its search marked full as found', () => {
    // Accepted one by one (each has its own longest run), but more than the byte index keeps for
    // one first eight bytes: the search can't look for them all.
    let seed = 99;
    const letter = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      seed >>>= 0;
      return 'abcdefghijkmnpqrstuvwxyz'[seed % 24]!;
    };
    const values = Array.from({ length: 12 }, () => 'abcd-ef-' + Array.from({ length: 14 }, letter).join(''));
    const m = masking();
    const asked = askedNow(m);
    const now = grow(m, values);
    expect(now.known.size).toBe(12);
    const bytes = values.slice(8).join('\u0001');
    expect(newValueShows(binary(`\u0001${bytes}\u0002`), asked, now, false)).toBe(true);
  });
});

describe('knownValueLeft', () => {
  it('finds a value the window knows standing alone in masked text', () => {
    expect(knownValueLeft(text(`a ${TOKEN} b`), masking([TOKEN]).known)).toBe(true);
    expect(knownValueLeft(text(`{"t":"${TOKEN}"}`), masking([TOKEN]).known)).toBe(true);
  });

  it('control: not a short value left standing alone by hiding a long one joined to it', () => {
    const known = masking([TOKEN, SHORT]).known;
    for (const body of [
      `${TOKEN}${SHORT}`,
      `${SHORT}${TOKEN}`,
      `{"k":"${TOKEN}${SHORT}"}`,
      `id=${SHORT}${TOKEN}&x=1`,
    ]) {
      for (const type of [
        'text/plain',
        'application/json',
        'application/x-www-form-urlencoded',
        'text/html',
      ]) {
        const masked = maskBytes(new TextEncoder().encode(body), type, false, known);
        if (!('text' in masked) || masked.text === undefined) continue;
        expect(knownValueLeft(text(masked.text), known), `${type} ${body}`).toBe(false);
      }
    }
    // Standing alone beside a hidden value with a space between: left.
    expect(knownValueLeft(text(`[redacted] ${TOKEN}`), known)).toBe(true);
  });

  it('counts a long value, or one joined by punctuation, beside a hidden value', () => {
    // The backend hides a value of 16+ joined to anything, and one joined by a slash: if it's
    // there beside a hidden one, the backend didn't know it.
    const known = masking([TOKEN, SHORT]).known;
    expect(knownValueLeft(text(`note [redacted]${TOKEN} end`), known)).toBe(true);
    expect(knownValueLeft(text(`note ${TOKEN}[redacted] end`), known)).toBe(true);
    expect(knownValueLeft(text(`note [redacted]/${SHORT} end`), known)).toBe(true);
    // A short one whose edge beside the hidden value is punctuation: the backend reads it alone.
    const edged = masking(['/' + SHORT + 'x', SHORT + 'x/']).known;
    expect(knownValueLeft(text(`note [redacted]/${SHORT}x end`), edged)).toBe(true);
    expect(knownValueLeft(text(`note ${SHORT}x/[redacted] end`), edged)).toBe(true);
    // Control: a short one joined by its letters.
    expect(knownValueLeft(text(`note [redacted]${SHORT} end`), known)).toBe(false);
    expect(knownValueLeft(text(`note ${SHORT}[redacted] end`), known)).toBe(false);
  });

  it('isn’t checked on a large body', () => {
    expect(knownValueLeft(text('w '.repeat(QUICK_ABOVE) + TOKEN), masking([TOKEN]).known)).toBe(false);
  });

  it('control: not a short value inside a word, not one it doesn’t know, not text it hid', () => {
    expect(knownValueLeft(text(`abc${SHORT}xyz`), masking([SHORT]).known)).toBe(false);
    expect(knownValueLeft(text(`a ${TOKEN} b`), masking([OTHER]).known)).toBe(false);
    expect(knownValueLeft(text('a [redacted] b'), masking([TOKEN]).known)).toBe(false);
    expect(knownValueLeft({ ...text(TOKEN), masked: { hidden: 'no' } }, masking([TOKEN]).known)).toBe(false);
    expect(knownValueLeft(binary(TOKEN), masking([TOKEN]).known)).toBe(false);
  });
});

describe('sameBody', () => {
  const a = text(`a [redacted] b`, { masked: { text: 'a [redacted] b', ranges: [[2, 12]], full: true } });

  it('is the same for an equal answer', () => {
    expect(sameBody(a, structuredClone(a))).toBe(true);
    expect(sameBody(null, null)).toBe(true);
    expect(sameBody(binary('x'), binary('x'))).toBe(true);
    const h: BodyContent = { ...a, masked: { hidden: 'why' } };
    expect(sameBody(h, structuredClone(h))).toBe(true);
  });

  it('differs when any part does', () => {
    const changes: Array<Partial<BodyContent>> = [
      { base64: 'eA==' },
      { size: 99 },
      { decodedSize: 5 },
      { contentType: 'text/html' },
      { encoding: 'gzip' },
      { decodeError: 'bad' },
      { truncated: true },
      { masked: { text: 'a [redacted] c', ranges: [[2, 12]], full: true } },
      { masked: { text: 'a [redacted] b', ranges: [[2, 11]], full: true } },
      {
        masked: {
          text: 'a [redacted] b',
          ranges: [
            [2, 12],
            [13, 14],
          ],
          full: true,
        },
      },
      { masked: { text: 'a [redacted] b', ranges: [[2, 12]] } },
      { masked: { text: 'a [redacted] b', ranges: [[2, 12]], full: true, binary: true } },
      { masked: { hidden: 'why' } },
      { masked: undefined },
    ];
    for (const change of changes) {
      expect(sameBody(a, { ...a, ...change }), JSON.stringify(change)).toBe(false);
      expect(sameBody({ ...a, ...change }, a), JSON.stringify(change)).toBe(false);
    }
    expect(sameBody(a, null)).toBe(false);
    expect(sameBody({ ...a, masked: { hidden: 'x' } }, { ...a, masked: { hidden: 'y' } })).toBe(false);
  });
});

describe('againAfter and shownCut', () => {
  it('waits about twice the last fetch, within bounds', () => {
    expect(againAfter(0)).toBe(AGAIN_LEAST_MS);
    expect(againAfter(400)).toBe(800);
    expect(againAfter(60_000)).toBe(AGAIN_MOST_MS);
  });

  it('is cut when read in part, ended early, or stored in part', () => {
    expect(shownCut(text('x', { truncated: true }), undefined)).toBe(true);
    expect(shownCut(text('x'), { size: 10, stored: 10, incomplete: true })).toBe(true);
    expect(shownCut(text('x'), { size: 10, stored: 4 })).toBe(true);
    expect(shownCut(text('x'), { size: 10, stored: 10 })).toBe(false);
    expect(shownCut(text('x'), undefined)).toBe(false);
  });
});
