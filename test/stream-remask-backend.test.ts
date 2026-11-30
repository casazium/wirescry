/**
 * Messages and events shown in the window, asked for again by index (`indices`) once the window
 * knows more: through a real backend, with real traffic and imported WebSockets.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateCACertificate, getLocal, type Mockttp } from 'mockttp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { loadOrCreateCA } from '../src/backend/ca';
import { MAX_INDICES, type SseEventsView, type WebSocketMessages } from '../src/shared/api';
import {
  apiClient,
  exchangesIn,
  requestViaProxy,
  TOKEN,
  UI_ORIGIN,
  startUpstreamOnPickedPort,
} from './helpers';

// Fake tokens, built at run time so the file itself holds nothing a secret scanner flags.
const LATER = 'Hp3kWd8N' + 's5Qa1Xc7Jv2M';
const LATER_SSE = 'Vb6nRt2K' + 'p9Lm4Qw8Zx1Y';
const TAUGHT = 'Zq9xTk7L' + 'm2Pw4Rt8Vn6Y';
const TAUGHT_SSE = 'Jd4fGh8K' + 'l1Zx5Cv9Bn3M';
const LONG = 'Rt5yUi9O' + 'p2As6Df4Gh8J';

const textOf = (m: WebSocketMessages['messages'][number]): string | undefined =>
  m.masked && 'text' in m.masked ? m.masked.text : undefined;
const eventData = (view: SseEventsView): Array<string | undefined> =>
  view.items.map((item) => (item.kind === 'event' ? item.data : undefined));

describe('entries asked for again by index', () => {
  let dir: string;
  let upstream: Mockttp;
  let backend: RunningBackend;
  let api: Awaited<ReturnType<typeof apiClient>>;
  let ca: string;
  let base: string;
  const ids: Record<string, string> = {};

  /** Imports WebSocket connections, each a list of text messages, and returns their ids in order. */
  const importSockets = async (name: string, sockets: string[][]): Promise<string[]> => {
    const t = Date.parse('2026-11-20T12:00:00.000Z') / 1000;
    const file = path.join(dir, `${name}.har`);
    const before = new Set(exchangesIn(api.messages).map((e) => e.id));
    await writeFile(
      file,
      JSON.stringify({
        log: {
          entries: sockets.map((messages, i) => ({
            startedDateTime: new Date(t * 1000).toISOString(),
            _resourceType: 'websocket',
            request: { method: 'GET', url: `wss://example.com/${name}/${i}`, headers: [] },
            response: { status: 101, statusText: 'Switching Protocols' },
            _webSocketMessages: messages.map((data, n) => ({
              type: 'receive',
              time: t + n,
              opcode: 1,
              data,
            })),
          })),
        },
      }),
    );
    await backend.importHar(file);
    await expect
      .poll(() => exchangesIn(api.messages).filter((e) => e.imported && !before.has(e.id)).length)
      .toBe(sockets.length);
    const added = exchangesIn(api.messages).filter((e) => e.imported && !before.has(e.id));
    return sockets.map((_, i) => added.find((e) => e.path === `/${name}/${i}`)!.id);
  };

  const messages = (exchangeId: string, extra: Record<string, unknown>) =>
    api.send<WebSocketMessages>({ command: 'getWebSocketMessages', exchangeId, mask: true, ...extra });
  const events = (exchangeId: string, extra: Record<string, unknown>) =>
    api.send<SseEventsView>({ command: 'getSseEvents', exchangeId, mask: true, ...extra });
  /** A request naming a value, so the session learns it from its Authorization header. */
  const learn = async (value: string, at: string): Promise<void> => {
    await requestViaProxy(backend.proxyPort, `${base}${at}`, ca, {
      headers: { authorization: `Bearer ${value}` },
    });
    await api.completed(at);
  };
  /** Reads 21 other streams masked: the mask worker keeps 20, so it loses the ones read before. */
  const evictStreams = async (): Promise<void> => {
    for (const id of await importSockets(
      `evict${Date.now()}`,
      Array.from({ length: 21 }, () => ['x']),
    )) {
      await messages(id, {});
    }
  };

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-stream-remask-'));
    const upstreamCA = await generateCACertificate();
    upstream = getLocal({ https: upstreamCA });
    await startUpstreamOnPickedPort(upstream);
    base = `https://localhost:${upstream.port}`;
    await upstream.forGet(/\/learn/).thenReply(200, 'ok');
    const sse = { 'content-type': 'text/event-stream' };
    await upstream.forGet('/sse-later').thenReply(200, `data: hello ${LATER_SSE}\n\ndata: plain\n\n`, sse);
    await upstream
      .forGet('/sse-taught')
      .thenReply(
        200,
        `data: hello ${TAUGHT_SSE}\n\ndata: one\n\ndata: two\n\ndata: {"token":"${TAUGHT_SSE}"}\n\n`,
        sse,
      );
    // About 5 MB of events: more than one look reads, and more than the 4 MB of items kept.
    const filler = 'f'.repeat(1000);
    const big =
      Array.from({ length: 5_000 }, (_, i) => `data: ${i} ${filler}\n\n`).join('') + 'data: the end\n\n';
    await upstream.forGet('/sse-big').thenReply(200, big, sse);

    const dataDir = path.join(dir, 'data');
    backend = await startBackend({
      dataDir,
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      upstreamCAs: [upstreamCA.cert],
    });
    ca = (await loadOrCreateCA(dataDir)).cert;
  });

  /** The traffic, captured once, by the first test (expect.poll runs only in tests). */
  let captured: Promise<void> | undefined;
  const ready = (): Promise<void> => (captured ??= capture());
  const capture = async (): Promise<void> => {
    api = await apiClient(backend.apiPort);
    for (const name of ['sse-later', 'sse-taught', 'sse-big']) {
      await requestViaProxy(backend.proxyPort, `${base}/${name}`, ca);
      ids[name] = await api.completed(`/${name}`);
    }
    const filler40 = Array.from({ length: 38 }, (_, i) => `filler ${i}`);
    const [later, taught, long] = await importSockets('ws', [
      ['hi', `hello ${LATER}`, 'plain'],
      ['hi', `hello ${TAUGHT}`, ...filler40, JSON.stringify({ token: TAUGHT })],
      // An auth message first, then more than 2,000 others, then its token again.
      [
        JSON.stringify({ token: LONG }),
        ...Array.from({ length: 2_100 }, (_, i) => `filler ${i}`),
        `hello ${LONG}`,
      ],
    ]);
    ids.later = later!;
    ids.taught = taught!;
    ids.long = long!;
  };

  afterAll(async () => {
    api?.close();
    await backend?.stop();
    await upstream?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  describe('WebSocket messages', () => {
    it('masks the asked ones again with a value the session learned since, and gives only those', async () => {
      await ready();
      const first = await messages(ids.later!, { after: -1 });
      expect(first.messages.map(textOf)).toEqual(['hi', `hello ${LATER}`, 'plain']);
      await learn(LATER, '/learn-ws');
      const again = await messages(ids.later!, { indices: [1, 2] });
      expect(again.messages.map((m) => m.index)).toEqual([1, 2]);
      expect(again.messages.map(textOf)).toEqual(['hello [redacted]', 'plain']);
      expect(Buffer.from(again.messages[0]!.base64, 'base64').toString()).not.toContain(LATER);
      expect(again).toMatchObject({ dropped: 0, total: 3 });
    });

    it('leaves out an index past the last message', async () => {
      await ready();
      const again = await messages(ids.later!, { indices: [0, 3, 50] });
      expect(again.messages.map((m) => m.index)).toEqual([0]);
      expect(again).toMatchObject({ dropped: 0, total: 3 });
    });

    it('teaches every kept message again when the worker lost the stream, so a later one’s value is hidden', async () => {
      await ready();
      const first = await messages(ids.taught!, { after: -1 });
      // The page taught the token, so message 1 is masked the first time.
      expect(textOf(first.messages[1]!)).toBe('hello [redacted]');
      await evictStreams();
      const again = await messages(ids.taught!, { indices: [0, 1] });
      expect(again.messages.map(textOf)).toEqual(['hi', 'hello [redacted]']);
      expect(JSON.stringify(again)).not.toContain(TAUGHT);
      // And the stream stays taught: another message asked for again is masked too.
      const later = await messages(ids.taught!, { indices: [40] });
      expect(textOf(later.messages[0]!)).toBe(`{"token":"[redacted]"}`);
    });

    it('teaches every kept message again, more than 2,000, so the first one’s value stays hidden', async () => {
      await ready();
      const id = ids.long!;
      // The view's own pages, from the start, 500 at a time: the first teaches the token.
      for (let after = -1; ;) {
        const page = await messages(id, { after });
        if (page.messages.length === 0) break;
        after = page.messages.at(-1)!.index;
      }
      const first = await messages(id, { indices: [2_101] });
      expect(textOf(first.messages[0]!)).toBe('hello [redacted]');
      await evictStreams();
      const again = await messages(id, { indices: [2_101] });
      expect(textOf(again.messages[0]!)).toBe('hello [redacted]');
      expect(JSON.stringify(again)).not.toContain(LONG);
      // And taught: asked once more, no longer lost, still hidden.
      const once = await messages(id, { indices: [2_101] });
      expect(textOf(once.messages[0]!)).toBe('hello [redacted]');
    });

    it('turns away indices that aren’t a list of whole numbers, rising, with mask and without after', async () => {
      await ready();
      const id = ids.later!;
      const bad: Array<Record<string, unknown>> = [
        { indices: [] },
        { indices: Array.from({ length: MAX_INDICES + 1 }, (_, i) => i) },
        { indices: [-1] },
        { indices: [1.5] },
        { indices: [2, 1] },
        { indices: [1, 1] },
        { indices: ['1'] },
        { indices: 'nope' },
        { indices: [0], after: -1 },
      ];
      for (const extra of bad) await expect(messages(id, extra), JSON.stringify(extra)).rejects.toThrow();
      await expect(
        api.send({ command: 'getWebSocketMessages', exchangeId: id, indices: [0] }),
      ).rejects.toThrow(/only for masked/);
      // The most allowed is fine.
      const most = await messages(id, { indices: Array.from({ length: MAX_INDICES }, (_, i) => i) });
      expect(most.messages.map((m) => m.index)).toEqual([0, 1, 2]);
    });
  });

  describe('event stream items', () => {
    it('masks the asked ones again with a value the session learned since', async () => {
      await ready();
      const first = await events(ids['sse-later']!, { after: 0 });
      expect(eventData(first)).toEqual([`hello ${LATER_SSE}`, 'plain']);
      await learn(LATER_SSE, '/learn-sse');
      const again = await events(ids['sse-later']!, { indices: [1] });
      expect(again.items).toEqual([expect.objectContaining({ index: 1, data: 'hello [redacted]' })]);
      expect(again.serial).toBe(first.serial);
      expect(again.more).toBeUndefined();
      expect(JSON.stringify(again)).not.toContain(LATER_SSE);
    });

    it('reads through a stream it has no cursor for, past one look, and calls only dropped items gone', async () => {
      await ready();
      const id = ids['sse-big']!;
      // Never read before: no cursor, so it's read from the start, 4 MB a look.
      const again = await events(id, { indices: [1, 5_001] });
      expect(again.items.map((item) => item.index)).toEqual([5_001]);
      expect(eventData(again)).toEqual(['the end']);
      // Only 4 MB of items is kept, so the first is gone.
      expect(again.gone).toEqual([1]);
      expect(again.more).toBeUndefined();
      expect(again.total).toBe(5_001);
    });

    it('teaches every kept item again when the worker lost the stream', async () => {
      await ready();
      const id = ids['sse-taught']!;
      const first = await events(id, { after: 0 });
      expect(eventData(first)[0]).toBe('hello [redacted]');
      await evictStreams();
      const again = await events(id, { indices: [1] });
      expect(eventData(again)).toEqual(['hello [redacted]']);
      expect(JSON.stringify(again)).not.toContain(TAUGHT_SSE);
    });

    it('turns away bad indices, and indices with after', async () => {
      await ready();
      const id = ids['sse-later']!;
      for (const extra of [{ indices: [] }, { indices: [0, 0] }, { indices: [1], after: 0 }]) {
        await expect(events(id, extra), JSON.stringify(extra)).rejects.toThrow();
      }
      await expect(api.send({ command: 'getSseEvents', exchangeId: id, indices: [1] })).rejects.toThrow(
        /only for masked/,
      );
      // after alone still has to be a whole number.
      await expect(api.send({ command: 'getSseEvents', exchangeId: id, mask: true })).rejects.toThrow(
        /after/,
      );
    });
  });
});
