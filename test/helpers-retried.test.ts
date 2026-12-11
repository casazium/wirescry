import { describe, expect, it } from 'vitest';
import { retried } from './helpers';

describe('retried', () => {
  it('tries again after each wait, and gives what a later try gives', async () => {
    const waited: number[] = [];
    let tries = 0;
    const result = await retried(
      async () => {
        tries += 1;
        if (tries < 3) throw new Error(`failed ${tries}`);
        return 'pulled';
      },
      [5, 15, 30],
      async (ms) => void waited.push(ms),
    );
    expect(result).toBe('pulled');
    expect(tries).toBe(3);
    expect(waited).toEqual([5, 15]);
  });

  it('throws the last failure once every try failed, and tries no more', async () => {
    const waited: number[] = [];
    let tries = 0;
    await expect(
      retried(
        async () => {
          tries += 1;
          throw new Error(`failed ${tries}`);
        },
        [5, 15],
        async (ms) => void waited.push(ms),
      ),
    ).rejects.toThrow('failed 3');
    expect(tries).toBe(3);
    expect(waited).toEqual([5, 15]);
  });

  it('tries once with no waits, and needs no wait when the first try works', async () => {
    let tries = 0;
    await expect(retried(async () => ++tries, [5])).resolves.toBe(1);
    await expect(retried(async () => Promise.reject(new Error('once')), [])).rejects.toThrow('once');
  });
});
