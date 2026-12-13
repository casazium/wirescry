/**
 * Bytes that look random and are the same every run (mulberry32, seeded). Truly random ones now and
 * then spell something that reads as a secret, which Hide Secrets rightly finds.
 */
export function fixedRandom(seed: number): (length: number) => Buffer {
  let state = seed;
  return (length) => {
    const out = Buffer.alloc(length);
    for (let i = 0; i < length; i++) {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      // `Math.imul`, not `*`: a plain product goes past 2^53 and loses the bits that keep the
      // numbers from soon repeating.
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      out[i] = (t ^ (t >>> 14)) & 0xff;
    }
    return out;
  };
}
