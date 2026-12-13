/**
 * Wirescry's Mockttp patch parts "WebSocket messages not passed on" (scripts/patch-mockttp.mjs).
 * Mockttp records a client's message when it arrives, and passes it on only if the server's side is
 * still open. One that arrived after the server had closed was dropped, but its row showed it as
 * sent like any other. Now it's marked as not passed on. The parts as text, then the real backend.
 */
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  LISTEN_EDITS,
  LISTEN_TARGET,
  patchText,
  WS_EDITS,
  WS_NOT_PASSED_ON_MARKER,
  WS_TARGET,
} from '../scripts/patch-mockttp.mjs';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { WebSocketStore } from '../src/backend/websocket-store';
import type { WebSocketMessages } from '../src/shared/api';
import { apiClient, exchangesIn, TOKEN, tunnelThroughProxy, UI_ORIGIN } from './helpers';
import { harEntry, parseHar, type HarEntryMeta, type HarExportItem } from '../src/backend/har';
import { collectKnown, knownPart, redactHarEntry } from '../src/backend/har-redact';
import { KnownValues } from '../src/shared/redact-body';

const require = createRequire(import.meta.url);
const mockttpDir = path.dirname(path.dirname(require.resolve('mockttp')));
const parts = [
  { target: WS_TARGET, edits: WS_EDITS, name: 'ws-not-passed-on' },
  { target: LISTEN_TARGET, edits: LISTEN_EDITS, name: 'ws-not-passed-on-event' },
] as const;

describe('The WebSocket messages not passed on parts of the Mockttp patch', () => {
  for (const { target, edits, name } of parts) {
    const installed = () => readFileSync(path.join(mockttpDir, target), 'utf8');
    const part = edits.find((edit) => edit.name === name)!;

    it(`"${name}" is in the installed Mockttp, and applies once`, () => {
      expect(installed()).toContain(WS_NOT_PASSED_ON_MARKER);
      const original = installed().replace(part.replace, () => part.find);
      expect(original).not.toContain(WS_NOT_PASSED_ON_MARKER);
      const patched = patchText(original, edits, target);
      expect(patched).toBe(installed());
      expect(patchText(patched, edits, target)).toBe(patched);
    });

    it(`"${name}" refuses a file where it no longer fits`, () => {
      // Its text twice: this part, and only this one, no longer has one place to go.
      const original = installed().replace(part.replace, () => part.find);
      const changed = original.replace(part.find, () => part.find + part.find);
      expect(() => patchText(changed, edits, target)).toThrow(new RegExp(`"${name}" part .* 2 places`));
    });
  }
});

/** A masked client frame (RFC 6455, 5.2): text if `opcode` is 1. */
function clientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const length =
    payload.length < 126
      ? Buffer.from([0x80 | payload.length])
      : Buffer.from([0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  const masked = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]!));
  return Buffer.concat([Buffer.from([0x80 | opcode]), length, mask, masked]);
}

describe("A client's message that crosses the server's close, through Wirescry", () => {
  let dataDir: string;
  let backend: RunningBackend;
  const cleanups: Array<() => void> = [];

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-ws-not-passed-on-'));
    backend = await startBackend({ dataDir, token: TOKEN, allowedOrigins: [UI_ORIGIN] });
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  afterAll(async () => {
    await backend?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  /**
   * A server, and a client written by hand through a tunnel: it sends what it's told when it's told,
   * and never answers a close, as a client whose message is already on its way can't take it back.
   */
  async function connect(pathname: string) {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanups.push(() => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    });
    await once(wss, 'listening');
    const server = { messages: [] as string[], closed: false, ws: undefined as WebSocket | undefined };
    const connected = new Promise<void>((resolve) =>
      wss.once('connection', (ws) => {
        server.ws = ws;
        ws.on('error', () => {});
        ws.on('message', (m) => server.messages.push(String(m)));
        ws.on('close', () => (server.closed = true));
        resolve();
      }),
    );
    const target = `localhost:${(wss.address() as net.AddressInfo).port}`;
    const socket = await tunnelThroughProxy(backend.proxyPort, target);
    cleanups.push(() => socket.destroy());
    socket.on('error', () => {});
    socket.write(
      `GET ${pathname} HTTP/1.1\r\nHost: ${target}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    let head = '';
    while (!head.includes('\r\n\r\n')) head += String((await once(socket, 'data'))[0]);
    expect(head).toMatch(/^HTTP\/1\.1 101/);
    await connected;
    const send = (text: string) => socket.write(clientFrame(1, Buffer.from(text)));
    return { server, send };
  }

  /** The id of the row for a path: each test's connection has a path of its own. */
  async function rowId(api: Awaited<ReturnType<typeof apiClient>>, pathname: string): Promise<string> {
    const find = () => exchangesIn(api.messages).findLast((e) => e.path === pathname)?.id;
    await expect.poll(find).toBeDefined();
    return find()!;
  }

  it("marks a client's message that arrived after the server closed as not passed on", async () => {
    const api = await apiClient(backend.apiPort);
    cleanups.push(() => api.close());
    const { server, send } = await connect('/crossing');

    // Before the close: passed on, and shown as such.
    send('before the close');
    await expect.poll(() => server.messages).toEqual(['before the close']);

    // The server closes; once its connection has gone, Wirescry's to it is no longer open.
    server.ws!.close(4000, 'server done');
    await expect.poll(() => server.closed).toBe(true);
    send('after the close');

    const id = await rowId(api, '/crossing');
    const page = async () =>
      (await api.send<WebSocketMessages>({ command: 'getWebSocketMessages', exchangeId: id })).messages;
    await expect.poll(async () => (await page()).length).toBe(2);
    const [before, after] = await page();
    expect(before).toMatchObject({ fromClient: true, size: 'before the close'.length });
    expect(before!.notPassedOn).toBeUndefined();
    expect(after).toMatchObject({ fromClient: true, size: 'after the close'.length, notPassedOn: true });
    // The server never got it.
    expect(server.messages).toEqual(['before the close']);
  });

  it('marks nothing on a connection whose messages all reach the server', async () => {
    const api = await apiClient(backend.apiPort);
    cleanups.push(() => api.close());
    const { server, send } = await connect('/all-reach');
    for (const text of ['one', 'two', 'three']) send(text);
    await expect.poll(() => server.messages).toEqual(['one', 'two', 'three']);
    // And a server's message after them, which the client gets.
    server.ws!.send('from the server');
    // Its own row: the last row for /crossing could be the test before's, if this one's is late.
    const id = await rowId(api, '/all-reach');
    const page = async () =>
      (await api.send<WebSocketMessages>({ command: 'getWebSocketMessages', exchangeId: id })).messages;
    await expect.poll(async () => (await page()).length).toBe(4);
    expect((await page()).filter((m) => m.notPassedOn)).toEqual([]);
  });
});

describe("The store's mark for a message not passed on", () => {
  const add = (store: WebSocketStore, fromClient: boolean, notPassedOn?: boolean) =>
    store.add('c', { fromClient, content: Buffer.from('x'), isBinary: false, time: 0, notPassedOn });

  it("keeps it on a client's message, and nowhere else", () => {
    const store = new WebSocketStore();
    expect(add(store, true, true).notPassedOn).toBe(true);
    expect(add(store, true, false).notPassedOn).toBeUndefined();
    expect(add(store, true).notPassedOn).toBeUndefined();
    // A server's message is never one: Mockttp records only what it sent the client.
    expect(add(store, false, true).notPassedOn).toBeUndefined();
    expect(store.get('c').messages.map((m) => m.notPassedOn ?? false)).toEqual([true, false, false, false]);
  });
});

describe('a HAR file', () => {
  type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const item = (messages: { fromClient: boolean; notPassedOn?: true }[]): HarExportItem => ({
    detail: {
      summary: {
        id: 'ws',
        method: 'GET',
        protocol: 'http',
        httpVersion: '1.1',
        host: 'example.com',
        path: '/socket',
        url: 'ws://example.com/socket',
        startedAt: 0,
        status: 101,
        websocket: true,
      },
      requestHeaders: [],
      responseHeaders: [],
      timing: { startTimestamp: 0 },
    },
    requestBody: null,
    responseBody: null,
    messages: {
      messages: messages.map((m, index) => ({
        index,
        fromClient: m.fromClient,
        isBinary: false,
        time: index,
        size: 2,
        ...(m.notPassedOn ? { notPassedOn: m.notPassedOn } : {}),
        base64: Buffer.from('hi').toString('base64'),
      })),
      dropped: 0,
      total: messages.length,
    },
  });
  const exported = () => {
    const meta: HarEntryMeta = { cut: { request: false, response: false }, base64Frames: [], cutFrames: [] };
    // A server message carrying the mark (the store never keeps one) isn't written with it.
    const entry = harEntry(
      item([
        { fromClient: true },
        { fromClient: true, notPassedOn: true },
        { fromClient: false, notPassedOn: true },
      ]),
      meta,
    ) as Json;
    return { entry, meta };
  };
  const file = (messages: Json[]) =>
    JSON.stringify({
      log: {
        entries: [
          {
            startedDateTime: '2026-12-01T12:00:00.000Z',
            _resourceType: 'websocket',
            request: { method: 'GET', url: 'ws://example.com/socket' },
            response: { status: 101 },
            _webSocketMessages: messages,
          },
        ],
      },
    });

  it('marks a message not passed on, keeps the mark when redacted, and reads it back', async () => {
    const { entry, meta } = exported();
    expect(entry._webSocketMessages.map((m: Json) => m._wirescryNotPassedOn)).toEqual([
      undefined,
      true,
      undefined,
    ]);
    const known = new KnownValues();
    collectKnown(knownPart(entry), known);
    const redacted = redactHarEntry(entry, meta, known).entry as Json;
    expect(redacted._webSocketMessages.map((m: Json) => m._wirescryNotPassedOn)).toEqual([
      undefined,
      true,
      undefined,
    ]);
    const parsed = await parseHar(JSON.stringify({ log: { entries: [redacted] } }), 10);
    expect(parsed.exchanges[0]!.messages!.map((m) => m.notPassedOn)).toEqual([undefined, true, undefined]);
  });

  it("reads the mark only as true, and only on a client's message", async () => {
    const at = (n: number) => 1_796_212_800 + n;
    const parsed = await parseHar(
      file([
        { type: 'send', time: at(1), opcode: 1, data: 'a', _wirescryNotPassedOn: true },
        { type: 'send', time: at(2), opcode: 1, data: 'b', _wirescryNotPassedOn: 'true' },
        { type: 'send', time: at(3), opcode: 1, data: 'c', _wirescryNotPassedOn: 1 },
        { type: 'receive', time: at(4), opcode: 1, data: 'd', _wirescryNotPassedOn: true },
        { type: 'send', time: at(5), opcode: 1, data: 'e' },
      ]),
      10,
    );
    expect(parsed.exchanges[0]!.messages!.map((m) => m.notPassedOn)).toEqual([
      true,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});
