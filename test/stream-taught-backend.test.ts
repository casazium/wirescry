/**
 * A stream's own values listed for the window (`learnedSince` / `learned`), through a real backend:
 * so a value a later page taught can be hidden in messages and events shown from earlier pages.
 * Never for agents.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { generateCACertificate, getLocal, type Mockttp } from 'mockttp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { loadOrCreateCA } from '../src/backend/ca';
import type { McpStatus, SseEventsView, WebSocketMessages } from '../src/shared/api';
import {
  apiClient,
  exchangesIn,
  requestViaProxy,
  TOKEN,
  UI_ORIGIN,
  startUpstreamOnPickedPort,
} from './helpers';

// Fake tokens, built at run time so the file itself holds nothing a secret scanner flags.
const TAUGHT = 'Zq9xTk7L' + 'm2Pw4Rt8Vn6Y';
const LONG = 'Rt5yUi9O' + 'p2As6Df4Gh8J';
const LOST = 'Hp3kWd8N' + 's5Qa1Xc7Jv2M';
const SSE_TAUGHT = 'Jd4fGh8K' + 'l1Zx5Cv9Bn3M';
const DEEP = 'Vb6nRt2K' + 'p9Lm4Qw8Zx1Y';

const textOf = (m: WebSocketMessages['messages'][number]): string | undefined =>
  m.masked && 'text' in m.masked ? m.masked.text : undefined;
const eventData = (view: SseEventsView): Array<string | undefined> =>
  view.items.map((item) => (item.kind === 'event' ? item.data : undefined));

describe('a stream’s values for the window', () => {
  let dir: string;
  let upstream: Mockttp;
  let backend: RunningBackend;
  let api: Awaited<ReturnType<typeof apiClient>>;
  let ca: string;
  let base: string;
  let mcp: McpStatus;
  const ids: Record<string, string> = {};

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
  /** Reads 21 other streams as the window: the worker keeps 20 of the window's, so it loses the ones before. */
  const evictStreams = async (): Promise<void> => {
    for (const id of await importSockets(
      `evict${Date.now()}`,
      Array.from({ length: 21 }, () => ['x']),
    )) {
      await messages(id, {});
    }
  };

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-stream-taught-'));
    const upstreamCA = await generateCACertificate();
    upstream = getLocal({ https: upstreamCA });
    await startUpstreamOnPickedPort(upstream);
    base = `https://localhost:${upstream.port}`;
    await upstream
      .forGet('/sse-taught')
      .thenReply(200, `data: hello ${SSE_TAUGHT}\n\ndata: one\n\ndata: {"token":"${SSE_TAUGHT}"}\n\n`, {
        'content-type': 'text/event-stream',
      });
    const dataDir = path.join(dir, 'data');
    backend = await startBackend({
      dataDir,
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      upstreamCAs: [upstreamCA.cert],
    });
    ca = (await loadOrCreateCA(dataDir)).cert;
  });

  let captured: Promise<void> | undefined;
  const ready = (): Promise<void> => (captured ??= capture());
  const capture = async (): Promise<void> => {
    api = await apiClient(backend.apiPort);
    await requestViaProxy(backend.proxyPort, `${base}/sse-taught`, ca);
    ids.sse = await api.completed('/sse-taught');
    const fillers = (n: number) => Array.from({ length: n }, (_, i) => `filler ${i}`);
    const [taught, long, lost, agent, deep] = await importSockets('ws', [
      // Shown in the first page of 500; its token is taught by the second.
      [`hello ${TAUGHT}`, ...fillers(600), JSON.stringify({ token: TAUGHT })],
      // Taught by the first message, more than 2,000 before where it shows again.
      [JSON.stringify({ token: LONG }), ...fillers(2_100), `hello ${LONG}`],
      [`hello ${LOST}`, ...fillers(10), JSON.stringify({ token: LOST })],
      [`hello ${TAUGHT}`, JSON.stringify({ token: TAUGHT })],
      // Taught past the first 500 kept, then shown again.
      [...fillers(600), JSON.stringify({ token: DEEP }), ...fillers(10), `hello ${DEEP}`],
    ]);
    Object.assign(ids, { taught, long, lost, agent, deep });
    const s = net.createServer();
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    const port = (s.address() as net.AddressInfo).port;
    await new Promise((resolve) => s.close(resolve));
    mcp = await api.send<McpStatus>({ command: 'setMcp', enabled: true, port });
  };

  let n = 1;
  /** An MCP tool's answer, as the text an agent gets. */
  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const res = await fetch(mcp.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mcp.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: n++,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    expect(res.status).toBe(200);
    return res.text();
  };

  afterAll(async () => {
    api?.close();
    await backend?.stop();
    await upstream?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('lists what a later page taught, so an earlier message asked for again is masked with it', async () => {
    await ready();
    const id = ids.taught!;
    const first = await messages(id, { after: -1, learnedSince: { since: 0 } });
    expect(textOf(first.messages[0]!)).toBe(`hello ${TAUGHT}`);
    const set = first.learned!;
    expect(set).toMatchObject({ from: 0, values: [], size: 0, covered: 0 });
    const second = await messages(id, {
      after: first.messages.at(-1)!.index,
      learnedSince: { id: set.id, since: 0 },
    });
    expect(second.learned).toEqual({ id: set.id, from: 0, values: [TAUGHT], size: 1, covered: 1 });
    expect(textOf(second.messages.at(-1)!)).toBe('{"token":"[redacted]"}');
    const again = await messages(id, { indices: [0], learnedSince: { id: set.id, since: 1 } });
    expect(textOf(again.messages[0]!)).toBe('hello [redacted]');
    expect(again.learned).toEqual({ id: set.id, from: 1, values: [], size: 1, covered: 1 });
  });

  it('lists nothing without learnedSince', async () => {
    await ready();
    const page = await messages(ids.taught!, { after: 590 });
    expect(page).not.toHaveProperty('learned');
    expect(JSON.stringify(page)).not.toContain(TAUGHT);
  });

  it('turns away a bad learnedSince, without echoing its id', async () => {
    await ready();
    const id = ids.taught!;
    const secretId = `${TAUGHT}${'x'.repeat(100)}`;
    const bad: Array<Record<string, unknown>> = [
      { learnedSince: null },
      { learnedSince: [] },
      { learnedSince: 'since' },
      { learnedSince: {} },
      { learnedSince: { since: -1 } },
      { learnedSince: { since: 1.5 } },
      { learnedSince: { since: '1' } },
      { learnedSince: { since: Number.NaN } },
      { learnedSince: { id: '', since: 0 } },
      { learnedSince: { id: 7, since: 0 } },
      { learnedSince: { id: secretId, since: 0 } },
    ];
    for (const extra of bad) {
      for (const where of [{ after: -1 }, { indices: [0] }]) {
        const error = await messages(id, { ...where, ...extra }).then(
          () => undefined,
          (e: Error) => e,
        );
        expect(error, JSON.stringify(extra)).toBeInstanceOf(Error);
        expect(error!.message).not.toContain(TAUGHT);
      }
    }
    // Named for what's wrong.
    for (const learnedSince of [null, [], 'since']) {
      await expect(messages(id, { after: -1, learnedSince })).rejects.toThrow(/must be an object/);
    }
    // Only with mask.
    for (const where of [{ after: -1 }, { indices: [0] }]) {
      await expect(
        api.send({ command: 'getWebSocketMessages', exchangeId: id, ...where, learnedSince: { since: 0 } }),
      ).rejects.toThrow(/only for masked/);
    }
    await expect(
      api.send({ command: 'getSseEvents', exchangeId: ids.sse!, after: 0, learnedSince: { since: 0 } }),
    ).rejects.toThrow(/only for masked/);
    await expect(events(ids.sse!, { after: 0, learnedSince: { since: -1 } })).rejects.toThrow();
  });

  it('lists a new set from the start once the worker lost the stream, for a page and for an ask again', async () => {
    await ready();
    const id = ids.lost!;
    const first = await messages(id, { after: -1, learnedSince: { since: 0 } });
    const set = first.learned!;
    expect(set.values).toEqual([LOST]);
    expect(textOf(first.messages[0]!)).toBe('hello [redacted]');
    await evictStreams();
    const again = await messages(id, { indices: [0], learnedSince: { id: set.id, since: 1 } });
    expect(again.learned!.id).not.toBe(set.id);
    expect(again.learned).toMatchObject({ from: 0, values: [LOST], size: 1 });
    expect(textOf(again.messages[0]!)).toBe('hello [redacted]');
    await evictStreams();
    const page = await messages(id, { after: 5, learnedSince: { id: again.learned!.id, since: 1 } });
    expect(page.learned!.id).not.toBe(again.learned!.id);
    expect(page.learned).toMatchObject({ from: 0, values: [LOST], size: 1 });
    expect(JSON.stringify(page)).not.toContain(`hello ${LOST}`);
  });

  it('teaches every kept message when a page finds the stream lost, more than 2,000 before it', async () => {
    await ready();
    const id = ids.long!;
    const first = await messages(id, { after: -1, learnedSince: { since: 0 } });
    expect(first.learned!.values).toEqual([LONG]);
    await evictStreams();
    // Messages 2,001 on: the token was taught by message 0, 2,101 before the last.
    const page = await messages(id, { after: 2_000, learnedSince: { id: first.learned!.id, since: 1 } });
    expect(page.messages.at(-1)!.index).toBe(2_101);
    expect(textOf(page.messages.at(-1)!)).toBe('hello [redacted]');
    expect(JSON.stringify(page.messages)).not.toContain(LONG);
    expect(page.learned).toMatchObject({ from: 0, values: [LONG] });
  });

  it('teaches every page kept when an ask again finds the stream lost, not just the first 500', async () => {
    await ready();
    const id = ids.deep!;
    const first = await messages(id, { after: -1, learnedSince: { since: 0 } });
    const second = await messages(id, {
      after: first.messages.at(-1)!.index,
      learnedSince: { id: first.learned!.id, since: 0 },
    });
    expect(textOf(second.messages.at(-1)!)).toBe('hello [redacted]');
    await evictStreams();
    const again = await messages(id, { indices: [611], learnedSince: { id: first.learned!.id, since: 1 } });
    expect(textOf(again.messages[0]!)).toBe('hello [redacted]');
    expect(again.learned).toMatchObject({ from: 0, values: [DEEP] });
  });

  it('teaches every kept item when a look partway finds an event stream lost', async () => {
    await ready();
    const first = await events(ids.sse!, { after: 0, learnedSince: { since: 0 } });
    await evictStreams();
    const look = await events(ids.sse!, { after: 1, learnedSince: { id: first.learned!.id, since: 1 } });
    expect(eventData(look)).toEqual(['one', '{"token":"[redacted]"}']);
    expect(look.learned!.id).not.toBe(first.learned!.id);
    expect(look.learned).toMatchObject({ from: 0, values: [SSE_TAUGHT] });
    // Taught: an item from before the look, asked for again, is masked under the same set.
    const again = await events(ids.sse!, { indices: [1], learnedSince: { id: look.learned!.id, since: 1 } });
    expect(eventData(again)).toEqual(['hello [redacted]']);
    expect(again.learned).toMatchObject({ id: look.learned!.id, from: 1, values: [] });
  });

  it('lists an event stream’s values too, for a look and an ask again', async () => {
    await ready();
    const first = await events(ids.sse!, { after: 0, learnedSince: { since: 0 } });
    expect(eventData(first)[0]).toBe('hello [redacted]');
    expect(first.learned).toMatchObject({ from: 0, values: [SSE_TAUGHT], size: 1, covered: 1 });
    const again = await events(ids.sse!, { indices: [1], learnedSince: { id: first.learned!.id, since: 1 } });
    expect(again.learned).toEqual({ ...first.learned!, from: 1, values: [] });
    // Without learnedSince: nothing listed.
    expect(await events(ids.sse!, { indices: [1] })).not.toHaveProperty('learned');
  });

  it('never gives an agent the stream’s values or its set, after the window was given them', async () => {
    await ready();
    const id = ids.agent!;
    const shown = await messages(id, { after: -1, learnedSince: { since: 0 } });
    const set = shown.learned!;
    expect(set.values).toEqual([TAUGHT]);
    const sse = await events(ids.sse!, { after: 0, learnedSince: { since: 0 } });
    for (const out of [
      await call('get_websocket_messages', { id }),
      await call('get_sse_events', { id: ids.sse }),
    ]) {
      expect(out).toContain('[redacted]');
      expect(out).not.toContain(TAUGHT);
      expect(out).not.toContain(SSE_TAUGHT);
      expect(out).not.toContain(set.id);
      expect(out).not.toContain(sse.learned!.id);
      expect(out).not.toMatch(/learned/i);
    }
  });

  it('keeps the window’s set while an agent reads many other streams', async () => {
    await ready();
    const id = ids.agent!;
    const shown = await messages(id, { after: -1, learnedSince: { since: 0 } });
    const set = shown.learned!;
    const others = await importSockets(
      `agent${Date.now()}`,
      Array.from({ length: 21 }, () => ['x']),
    );
    for (const other of others) {
      const out = await call('get_websocket_messages', { id: other });
      expect(out).toContain('"content"');
      expect(out).not.toContain('"isError":true');
    }
    const again = await messages(id, { indices: [0], learnedSince: { id: set.id, since: set.size } });
    expect(again.learned).toEqual({ ...set, from: set.size, values: [] });
  });
});
