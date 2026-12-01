/**
 * A stream's own values listed for the window by position (mask-worker.mts `learned`): what a page
 * taught, so the window can hide it in what it shows from earlier pages. Through the real worker.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Masker, type MessagesAnswer } from '../src/backend/masker';
import type { LearnedSince } from '../src/shared/api';

type Json = Record<string, unknown>;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

// Fake tokens, built at run time so the file itself holds nothing a secret scanner flags.
const tok = (n: number): string => 'Zq9x' + n.toString(36).padStart(4, '0') + 'Tk7Lm2Pw4Rt8';
const SESSION = 'Hp3kWd8N' + 's5Qa1Xc7Jv2M';

const part = (name: string, authorization?: string): Json => ({
  name,
  request: {
    url: `https://example.com/${name}`,
    headers: authorization ? [{ name: 'Authorization', value: `Bearer ${authorization}` }] : [],
  },
  response: {},
});

const maskers: Masker[] = [];
afterAll(async () => {
  for (const m of maskers) await m.close();
});
function make(parts: Json[] = []): Masker {
  const masker = new Masker({ all: () => parts, part: () => undefined });
  maskers.push(masker);
  return masker;
}

/** A page of messages, each teaching a token as JSON or saying something. */
const page = (...texts: string[]) => texts.map((t) => ({ bytes: utf8(t), binary: false, cut: false }));
const teaching = (...tokens: string[]) => page(...tokens.map((t) => JSON.stringify({ token: t })));

async function messages(
  masker: Masker,
  key: string,
  fresh: boolean,
  texts: ReturnType<typeof page>,
  learnedSince?: LearnedSince,
): Promise<Extract<MessagesAnswer, { messages: unknown }>> {
  const answer = await masker.maskMessages(key, {
    own: part('w'),
    stream: { key, fresh },
    messages: texts,
    ...(learnedSince ? { learnedSince } : {}),
  });
  if ('failed' in answer) throw new Error(answer.failed);
  return answer;
}

describe('a stream’s values listed for the window', () => {
  it('lists the stream’s own values in order from a position, under one id kept across pages', async () => {
    const masker = make();
    const first = await messages(masker, 'ws:a', true, teaching(tok(1), tok(2)), { since: 0 });
    expect(first.learned).toMatchObject({ from: 0, values: [tok(1), tok(2)], size: 2, covered: 2 });
    const id = first.learned!.id;
    const second = await messages(masker, 'ws:a', false, teaching(tok(3)), { id, since: 2 });
    expect(second.learned).toEqual({ id, from: 2, values: [tok(3)], size: 3, covered: 3 });
    // Past the end: none, with the size.
    const none = await messages(masker, 'ws:a', false, page('hello'), { id, since: 3 });
    expect(none.learned).toEqual({ id, from: 3, values: [], size: 3, covered: 3 });
    // Read from the start while the worker has it: the same set, the same id.
    const again = await messages(masker, 'ws:a', true, page('hello'), { id, since: 1 });
    expect(again.learned).toEqual({ id, from: 1, values: [tok(2), tok(3)], size: 3, covered: 3 });
  });

  it('lists from the start for another id, or none', async () => {
    const masker = make();
    const first = await messages(masker, 'ws:b', true, teaching(tok(4)), { since: 0 });
    const id = first.learned!.id;
    for (const since of [{ since: 1 }, { id: 'other', since: 1 }, { id: `${id}x`, since: 1 }]) {
      const answer = await messages(masker, 'ws:b', false, page('x'), since);
      expect(answer.learned).toEqual({ id, from: 0, values: [tok(4)], size: 1, covered: 1 });
    }
  });

  it('lists nothing unless the job asks', async () => {
    const masker = make();
    const answer = await messages(masker, 'ws:c', true, teaching(tok(5)));
    expect(answer).not.toHaveProperty('learned');
    expect(JSON.stringify(answer)).not.toContain(tok(5));
  });

  it('never lists an agent’s stream, even when the job asks', async () => {
    const masker = make();
    const answer = await messages(masker, 'mcp:ws:d', true, teaching(tok(6)), { since: 0 });
    expect(answer).not.toHaveProperty('learned');
    expect(answer.messages).toHaveLength(1);
    expect(JSON.stringify(answer)).not.toContain(tok(6));
  });

  it('leaves out the session’s values, which the window learns itself', async () => {
    const masker = make([part('login', SESSION)]);
    const answer = await messages(
      masker,
      'ws:e',
      true,
      page(`hi ${SESSION}`, JSON.stringify({ token: tok(7) })),
      {
        since: 0,
      },
    );
    expect(answer.learned!.values).toEqual([tok(7)]);
    expect(JSON.stringify(answer.messages)).not.toContain(SESSION);
  });

  it('makes a new set, with a new id, after a restart, after 20 of the window’s other streams, and for another body', async () => {
    const masker = make();
    const first = await messages(masker, 'ws:f', true, teaching(tok(8)), { since: 0 });
    const id = first.learned!.id;
    masker.reset();
    const restarted = await messages(masker, 'ws:f', true, teaching(tok(8)), { id, since: 1 });
    expect(restarted.learned!.id).not.toBe(id);
    expect(restarted.learned).toMatchObject({ from: 0, values: [tok(8)] });
    const id2 = restarted.learned!.id;
    for (let i = 0; i < 20; i++) await messages(masker, `ws:other${i}`, true, page('x'), { since: 0 });
    const evicted = await messages(masker, 'ws:f', false, page('x'), { id: id2, since: 1 });
    expect(evicted.lost).toBe(true);
    const taught = await messages(masker, 'ws:f', true, teaching(tok(8)), { id: id2, since: 1 });
    expect(taught.learned!.id).not.toBe(id2);
    expect(taught.learned!.from).toBe(0);
    // Another body of an event stream is another key, so another set.
    const one = await masker.maskEvents('s', {
      own: part('s'),
      stream: { key: 'sse:g:1', fresh: true },
      items: [],
      learnedSince: { since: 0 },
    });
    const two = await masker.maskEvents('s', {
      own: part('s'),
      stream: { key: 'sse:g:2', fresh: true },
      items: [],
      learnedSince: { since: 0 },
    });
    if ('failed' in one || 'failed' in two) throw new Error('failed');
    expect(one.learned!.id).not.toBe(two.learned!.id);
  });

  it('keeps the window’s streams apart from agents’: an agent reading many can’t push one out', async () => {
    const masker = make();
    const first = await messages(masker, 'ws:h', true, teaching(tok(9)), { since: 0 });
    for (let i = 0; i < 25; i++) await messages(masker, `mcp:ws:agent${i}`, true, page('x'));
    const later = await messages(masker, 'ws:h', false, page('x'), { id: first.learned!.id, since: 1 });
    expect(later.lost).toBe(false);
    expect(later.learned).toMatchObject({ id: first.learned!.id, from: 1, values: [], size: 1 });
  });

  it('lists about 256 KB at a time, at least one value, until caught up', async () => {
    const masker = make();
    const long = Array.from({ length: 150 }, (_, i) => tok(100 + i) + 'a1'.repeat(1_000));
    const first = await messages(masker, 'ws:i', true, teaching(...long), { since: 0 });
    const { id, size } = first.learned!;
    expect(size).toBe(150);
    const listed = [...first.learned!.values];
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.length).toBeLessThan(150);
    expect(listed.join('').length).toBeLessThanOrEqual(256 * 1024);
    while (listed.length < size) {
      const next = await messages(masker, 'ws:i', false, page('x'), { id, since: listed.length });
      expect(next.learned!.from).toBe(listed.length);
      expect(next.learned!.values.length).toBeGreaterThan(0);
      listed.push(...next.learned!.values);
    }
    expect(listed).toEqual(long);
  });
});
