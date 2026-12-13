import { describe, expect, it } from 'vitest';
import { cutWhole, cutWholeEnd } from '../src/shared/cut';
import { fixedRandomBelow } from './fixed-random';

const codePoints = (text: string) => [...text].length;
const wholeCharacters = (text: string) =>
  [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map((s) => s.segment);

describe('Cutting text between whole characters', () => {
  it('leaves text within the limit as it is', () => {
    expect(cutWhole('Pixel 8', 7)).toBe('Pixel 8');
    expect(cutWhole('🇬🇧🇫🇷', 4)).toBe('🇬🇧🇫🇷');
    expect(cutWhole('', 0)).toBe('');
  });

  it('cuts plain text as slicing by code points does', () => {
    expect(cutWhole('abcdefgh', 5)).toBe('abcde');
    expect(cutWhole('📱📱📱📱', 3)).toBe('📱📱📱');
  });

  it.each([
    ['a flag', `abc${'🇬🇧'}`, 4, 'abc'],
    ['flags in a row', '🇬🇧🇫🇷🇩🇪', 5, '🇬🇧🇫🇷'],
    ['an emoji with its skin tone', 'ab👋🏽', 3, 'ab'],
    ['a letter with its accent', 'café', 4, 'caf'],
    ['a Hangul syllable written in parts', 'a가', 2, 'a'],
  ])('never splits %s', (_, text, max, out) => {
    expect(cutWhole(text, max)).toBe(out);
  });

  it('cuts a single character longer than the limit anyway, rather than to nothing', () => {
    const zalgo = `a${'́'.repeat(300)}`;
    expect(cutWhole(zalgo, 100)).toBe(`a${'́'.repeat(99)}`);
  });

  it('never goes over the limit, and splits a character only if the first alone is over it', () => {
    const rand = fixedRandomBelow(3);
    const tried = new Set<string>();
    let split = 0;
    const pieces = ['a', ' ', 'é', 'é', '🇬🇧', '👋🏽', '📱', 'ギ', '가'];
    for (let i = 0; i < 2000; i++) {
      const text = Array.from({ length: rand(40) }, () => pieces[rand(pieces.length)]).join('');
      const max = rand(30);
      tried.add(`${max} ${text}`);
      const cut = cutWhole(text, max);
      expect(codePoints(cut)).toBeLessThanOrEqual(max);
      // A first character over the limit alone is the one case cut inside a character.
      const first = wholeCharacters(text)[0];
      if (first && codePoints(first) > max) {
        expect(cut).toBe([...first].slice(0, max).join(''));
        if (max > 0) split++;
        continue;
      }
      expect(text.startsWith(cut)).toBe(true);
      // Regional indicators come in pairs in what's kept.
      expect((cut.match(/\p{Regional_Indicator}/gu) ?? []).length % 2).toBe(0);
      // Nothing that fits was left off: the next whole piece would go over.
      if (cut !== text) {
        const rest = text.slice(cut.length);
        const [next] = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(rest);
        expect(codePoints(cut) + codePoints(next!.segment)).toBeGreaterThan(max);
      }
    }
    // The cases differ, and some had a character cut inside.
    expect(tried.size).toBeGreaterThan(1_900);
    expect(split).toBeGreaterThan(10);
  });

  it('keeps the end of text the same way', () => {
    expect(cutWholeEnd('abcdefgh', 3)).toBe('fgh');
    expect(cutWholeEnd('🇬🇧abc', 4)).toBe('abc');
    expect(cutWholeEnd('ab🇬🇧🇫🇷', 4)).toBe('🇬🇧🇫🇷');
    expect(cutWholeEnd('ab👋🏽', 2)).toBe('👋🏽');
    expect(cutWholeEnd('ab👋🏽', 3)).toBe('b👋🏽');
    expect(cutWholeEnd('abc', 0)).toBe('');
    expect(cutWholeEnd('abc', 5)).toBe('abc');
    const rand = fixedRandomBelow(7);
    const tried = new Set<string>();
    let split = 0;
    const pieces = ['a', ' ', 'e\u0301', '🇬🇧', '👋🏽', '\u1100\u1161'];
    for (let i = 0; i < 2000; i++) {
      const text = Array.from({ length: rand(40) }, () => pieces[rand(pieces.length)]).join('');
      const max = rand(30);
      tried.add(`${max} ${text}`);
      const cut = cutWholeEnd(text, max);
      expect(codePoints(cut)).toBeLessThanOrEqual(max);
      // A last character over the limit alone is the one case cut inside a character.
      const last = wholeCharacters(text).at(-1);
      if (last && codePoints(last) > max) {
        expect(cut).toBe([...last].slice(codePoints(last) - max).join(''));
        if (max > 0) split++;
        continue;
      }
      expect(text.endsWith(cut)).toBe(true);
      expect((cut.match(/\p{Regional_Indicator}/gu) ?? []).length % 2).toBe(0);
      // Never starts with what belongs to the character before it.
      expect(['\u0301', '\u{1F3FD}', '\u1161'].some((c) => cut.startsWith(c))).toBe(false);
      // Nothing that fits was left off: the whole character before it would go over.
      if (cut !== text) {
        const before = wholeCharacters(text.slice(0, text.length - cut.length)).at(-1)!;
        expect(codePoints(cut) + codePoints(before)).toBeGreaterThan(max);
      }
    }
    // The cases differ, and some had a character cut inside.
    expect(tried.size).toBeGreaterThan(1_900);
    expect(split).toBeGreaterThan(10);
  });
});
