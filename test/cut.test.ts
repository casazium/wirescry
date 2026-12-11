import { describe, expect, it } from 'vitest';
import { cutWhole } from '../src/shared/cut';

const codePoints = (text: string) => [...text].length;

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

  it('never goes over the limit, and never leaves a lone half of a flag', () => {
    let seed = 3;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const pieces = ['a', ' ', 'é', 'é', '🇬🇧', '👋🏽', '📱', 'ギ', '가'];
    for (let i = 0; i < 2000; i++) {
      const text = Array.from({ length: rand(40) }, () => pieces[rand(pieces.length)]).join('');
      const max = rand(30);
      const cut = cutWhole(text, max);
      expect(codePoints(cut)).toBeLessThanOrEqual(max);
      expect(text.startsWith(cut)).toBe(true);
      // Regional indicators come in pairs in what's kept.
      expect((cut.match(/\p{Regional_Indicator}/gu) ?? []).length % 2).toBe(0);
      // Nothing that fits was left off: the next whole piece would go over.
      if (cut !== text) {
        const rest = text.slice(cut.length);
        const [next] = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(rest);
        if (cut !== '') expect(codePoints(cut) + codePoints(next!.segment)).toBeGreaterThan(max);
      }
    }
  });
});
