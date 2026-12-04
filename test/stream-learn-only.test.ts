/**
 * A stream taught again from the start is taught, not masked (mask-worker.mts `learnMessages`,
 * `learnEvents`): the same values, in the same order, as masking each page would teach, full when
 * out of room as masking would be, and nothing to show. (Masking binary bytes can also say full
 * when values are too alike to look up in bytes; learning doesn't look in bytes, and a page masked
 * later does that search itself.) Through the real worker.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Masker, type EventsAnswer, type MessagesAnswer } from '../src/backend/masker';
import type { SseItem } from '../src/shared/sse';

type Json = Record<string, unknown>;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const utf16 = (text: string): Uint8Array => {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) out[i * 2] = text.charCodeAt(i);
  return out;
};

// Fake tokens, built at run time so the file itself holds nothing a secret scanner flags.
const tok = (n: number): string => 'Lk4v' + n.toString(36).padStart(4, '0') + 'Qp8Zr2Wm6Ty';

const own: Json = {
  name: 'w',
  request: {
    url: 'https://example.com/w?api_key=' + 'Ux7Pq2Lm' + '9Vb4Kc1N',
    headers: [{ name: 'Authorization', value: 'Bearer ' + 'Rf3Gh8Jk' + 'L2Zx6Cv9' }],
  },
  response: {},
};

const maskers: Masker[] = [];
afterAll(async () => {
  for (const m of maskers) await m.close();
});
function make(): Masker {
  const masker = new Masker({ all: () => [], part: () => undefined });
  maskers.push(masker);
  return masker;
}

type Message = { bytes: Uint8Array; binary: boolean; cut: boolean };
const text = (t: string, cut = false): Message => ({ bytes: utf8(t), binary: false, cut });

/** Pages of messages teaching values every way the worker learns them. */
const messagePages = (): Message[][] => [
  [
    text(JSON.stringify({ token: tok(1), nested: { password: tok(2) } })),
    text(`Authorization: Bearer ${tok(3)}`),
    text(`client_secret=${tok(4)}&grant_type=client_credentials`),
    { bytes: utf8(JSON.stringify({ secret: tok(5) })), binary: true, cut: false },
    { bytes: utf16(JSON.stringify({ token: tok(6) })), binary: true, cut: false },
  ],
  [
    text(`hello ${tok(1)} again`),
    text(JSON.stringify({ access_token: tok(7) }).slice(0, 30), true),
    text(JSON.stringify({ api_key: tok(8), list: [tok(9), tok(10)] })),
    text('nothing here'),
  ],
];

/** A page of many values: past the set's room, so it's `full`. */
const fullPage = (): Message[] => {
  const out: Message[] = [];
  for (let i = 0; i < 11_000; i += 500) {
    const values: Record<string, string> = {};
    for (let n = i; n < i + 500; n++) values[`password${n}`] = tok(100 + n);
    out.push(text(JSON.stringify(values)));
  }
  return out;
};

const events = (): SseItem[][] => [
  [
    { kind: 'event', index: 0, type: 'message', data: JSON.stringify({ token: tok(20) }) },
    { kind: 'event', index: 1, type: 'auth', data: JSON.stringify({ password: tok(21) }), id: 'id-1' },
    { kind: 'comment', index: 2, text: JSON.stringify({ secret: tok(22) }) },
    { kind: 'retry', index: 3, ms: 1000 },
  ],
  [
    { kind: 'event', index: 4, type: 'message', data: `see ${tok(20)}` },
    {
      kind: 'event',
      index: 5,
      type: 'message',
      data: JSON.stringify({ secret: tok(23) }).slice(0, 20),
      cut: true,
    },
  ],
];

/** The stream's set as the window would be told it: every value in order, its size and `full`. */
async function setOf(
  masker: Masker,
  key: string,
): Promise<{ values: string[]; size: number; full: boolean }> {
  const answer = (await masker.maskMessages(key, {
    own,
    stream: { key, fresh: false },
    messages: [text('probe')],
    learnedSince: { since: 0 },
  })) as Extract<MessagesAnswer, { messages: unknown }>;
  expect(answer.lost).toBe(false);
  return { values: answer.learned!.values, size: answer.learned!.size, full: answer.full };
}

async function eventSetOf(masker: Masker, key: string) {
  const answer = (await masker.maskEvents(key, {
    own,
    stream: { key, fresh: false },
    items: [{ kind: 'event', index: 99, type: 'message', data: 'probe' }],
    learnedSince: { since: 0 },
  })) as Extract<EventsAnswer, { items: unknown }>;
  expect(answer.lost).toBe(false);
  return { values: answer.learned!.values, size: answer.learned!.size, full: answer.full };
}

describe('a stream taught, not masked', () => {
  it('teaches a WebSocket the same values in the same order as masking each page', async () => {
    const masked = make();
    const taught = make();
    for (const [i, messages] of messagePages().entries()) {
      const a = await masked.maskMessages('w', { own, stream: { key: 'ws:1', fresh: i === 0 }, messages });
      const b = await taught.learnMessages('w', { own, stream: { key: 'ws:1', fresh: i === 0 }, messages });
      expect('failed' in a || 'failed' in b).toBe(false);
    }
    const expected = await setOf(masked, 'ws:1');
    expect(expected.values).toEqual(expect.arrayContaining([tok(1), tok(2), tok(5), tok(6), tok(8)]));
    expect(await setOf(taught, 'ws:1')).toEqual(expected);
  });

  it('is full when out of room, as masking is: a page past the room says so either way', async () => {
    const masked = make();
    const taught = make();
    await masked.maskMessages('w', { own, stream: { key: 'ws:2', fresh: true }, messages: fullPage() });
    const b = await taught.learnMessages('w', {
      own,
      stream: { key: 'ws:2', fresh: true },
      messages: fullPage(),
    });
    expect(b).toMatchObject({ learnedOnly: true, full: true, lost: false });
    const expected = await setOf(masked, 'ws:2');
    expect(expected.full).toBe(true);
    expect(await setOf(taught, 'ws:2')).toEqual(expected);
  });

  it('teaches an event stream the same values in the same order as masking each page', async () => {
    const masked = make();
    const taught = make();
    for (const [i, items] of events().entries()) {
      await masked.maskEvents('w', { own, stream: { key: 'sse:1:1', fresh: i === 0 }, items });
      await taught.learnEvents('w', { own, stream: { key: 'sse:1:1', fresh: i === 0 }, items });
    }
    const expected = await eventSetOf(masked, 'sse:1:1');
    expect(expected.values).toEqual(expect.arrayContaining([tok(20), tok(21), tok(22)]));
    expect(await eventSetOf(taught, 'sse:1:1')).toEqual(expected);
  });

  it('answers with nothing to show: no messages, items or values, even if a job asks for them', async () => {
    const masker = make();
    const m = await masker.learnMessages('w', {
      own,
      stream: { key: 'ws:3', fresh: true },
      messages: [text(JSON.stringify({ token: tok(30) }))],
      // Not part of the job's type: the worker never lists values for a teaching job.
      ...({ learnedSince: { since: 0 } } as object),
    });
    expect(m).toEqual({ learnedOnly: true, full: false, lost: false });
    const e = await masker.learnEvents('w', {
      own,
      stream: { key: 'sse:3:1', fresh: true },
      items: [{ kind: 'event', index: 0, type: 'message', data: JSON.stringify({ token: tok(31) }) }],
      ...({ learnedSince: { since: 0 } } as object),
    });
    expect(e).toEqual({ learnedOnly: true, full: false, lost: false });
    expect(JSON.stringify([m, e])).not.toMatch(/Lk4v/);
  });

  it('says a stream it never taught from the start is lost, and keeps nothing of that page', async () => {
    const masker = make();
    const lost = await masker.learnMessages('w', {
      own,
      stream: { key: 'ws:4', fresh: false },
      messages: [text(JSON.stringify({ token: tok(40) }))],
    });
    expect(lost).toEqual({ learnedOnly: true, full: false, lost: true });
    // Still lost: what that page taught wasn't kept as the stream's.
    const page = (await masker.maskMessages('w', {
      own,
      stream: { key: 'ws:4', fresh: false },
      messages: [text(`hello ${tok(40)}`)],
    })) as Extract<MessagesAnswer, { messages: unknown }>;
    expect(page.lost).toBe(true);
    const events = await masker.learnEvents('w', {
      own,
      stream: { key: 'sse:4:1', fresh: false },
      items: [{ kind: 'event', index: 0, type: 'message', data: 'x' }],
    });
    expect(events).toMatchObject({ lost: true });
  });

  it('teaches an agent’s stream too, which a later page of it hides', async () => {
    const masker = make();
    const taught = await masker.learnMessages('mcp:w', {
      own,
      stream: { key: 'mcp:ws:5', fresh: true },
      messages: [text(JSON.stringify({ token: tok(50) }))],
    });
    expect(taught).toEqual({ learnedOnly: true, full: false, lost: false });
    const page = (await masker.maskMessages('mcp:w', {
      own,
      stream: { key: 'mcp:ws:5', fresh: false },
      messages: [text(`hello ${tok(50)}`)],
    })) as Extract<MessagesAnswer, { messages: unknown }>;
    expect(page.lost).toBe(false);
    expect(page.learned).toBeUndefined();
    expect('text' in page.messages[0]! && page.messages[0].text).toBe('hello [redacted]');
  });
});
