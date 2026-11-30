/**
 * Whether a body is cut (src/backend/body-content.ts): read only in part, kept only in part, or
 * its connection closed before it ended. A known value's start at its end is hidden (F8).
 */
import { describe, expect, it } from 'vitest';
import { cutShort, endsCut } from '../src/backend/body-content';
import type { BodyInfo } from '../src/shared/api';

const whole: BodyInfo = { size: 10, stored: 10 };

describe('cutShort', () => {
  it.each<[string, BodyInfo | undefined, boolean]>([
    ['no body', undefined, false],
    ['kept whole', whole, false],
    ['kept whole, said not to have ended early', { ...whole, incomplete: false }, false],
    ['empty', { size: 0, stored: 0 }, false],
    ['ended early', { ...whole, incomplete: true }, true],
    ['kept in part', { size: 10, stored: 9 }, true],
    ['kept in part and ended early', { size: 10, stored: 4, incomplete: true }, true],
    ['nothing kept of it', { size: 10, stored: 0 }, true],
    ['said cut by an imported file', { ...whole, cut: true }, true],
    ['said not cut', { ...whole, cut: false }, false],
  ])('%s: %s', (_name, info, cut) => {
    expect(cutShort(info)).toBe(cut);
  });
});

describe('endsCut', () => {
  it.each<[string, BodyInfo | undefined, boolean, boolean]>([
    ['whole, read whole', whole, false, false],
    ['whole, read in part', whole, true, true],
    ['no record, read in part', undefined, true, true],
    ['ended early, read whole', { ...whole, incomplete: true }, false, true],
    ['kept in part, read whole', { size: 10, stored: 9 }, false, true],
  ])('%s', (_name, info, truncated, cut) => {
    expect(endsCut(info, { truncated })).toBe(cut);
  });
});
