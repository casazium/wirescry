/** Whole numbers from 0 to 2^32 - 1 that look random and are the same every run (mulberry32, seeded). */
function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    // `Math.imul`, not `*`: a plain product goes past 2^53 and loses the bits that keep the
    // numbers from soon repeating.
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

/**
 * Bytes that look random and are the same every run. Truly random ones now and then spell
 * something that reads as a secret, which Hide Secrets rightly finds.
 */
export function fixedRandom(seed: number): (length: number) => Buffer {
  const next = numbers(seed);
  return (length) => {
    const out = Buffer.alloc(length);
    for (let i = 0; i < length; i++) out[i] = next() & 0xff;
    return out;
  };
}

/** Whole numbers below the one asked for, that look random and are the same every run, so a failure repeats. */
export function fixedRandomBelow(seed: number): (below: number) => number {
  const next = numbers(seed);
  return (below) => next() % below;
}
