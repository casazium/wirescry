/**
 * Wirescry's Mockttp patch part "WebSocket close timeout" (scripts/patch-mockttp.mjs): Mockttp's
 * WebSocket to the server had no time to finish a close, so ws destroyed its socket 1 ms after the
 * client closed. A client's big last message was lost, and the server saw 1006. The part as text,
 * then the real backend: last messages arrive with the close, in both directions, and a client's
 * even when it drops its connection; a side that vanishes is still noticed; a server that never finishes a client's close is let go after the
 * timeout; and a server's own close reaches the client at once, however slow that server is.
 */
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { generateCACertificate } from 'mockttp';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import {
  patchText,
  WS_CLOSE_MARKER,
  WS_CLOSE_TIMEOUT,
  WS_EDITS,
  WS_TARGET,
} from '../scripts/patch-mockttp.mjs';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import type { WebSocketMessages } from '../src/shared/api';
import {
  apiClient,
  exchangesIn,
  localhostCertificate,
  TOKEN,
  tunnelThroughProxy,
  UI_ORIGIN,
} from './helpers';

const require = createRequire(import.meta.url);
const mockttpDir = path.dirname(path.dirname(require.resolve('mockttp')));
const installed = () => readFileSync(path.join(mockttpDir, WS_TARGET), 'utf8');
const part = WS_EDITS.find((edit) => edit.name === 'ws-close-timeout')!;

describe('The WebSocket close timeout part of the Mockttp patch', () => {
  it('is in the installed Mockttp, and applies once', () => {
    expect(installed()).toContain(WS_CLOSE_MARKER);
    const original = installed().replace(part.replace, () => part.find);
    expect(original).not.toContain(WS_CLOSE_MARKER);
    const once = patchText(original, WS_EDITS, WS_TARGET);
    expect(once).toBe(installed());
    expect(patchText(once, WS_EDITS, WS_TARGET)).toBe(once);
  });

  it('refuses a file where it no longer fits', () => {
    const changed = installed().replace(part.replace, () => '    return x;\n');
    expect(() => patchText(changed, WS_EDITS, WS_TARGET)).toThrow(/"ws-close-timeout" part/);
  });
});

describe('The end of a WebSocket through Wirescry', () => {
  let dataDir: string;
  let backend: RunningBackend;
  let leaf: { key: string; cert: string };
  /** What each test opened, closed after it whether or not it passed. */
  const cleanups: Array<() => void> = [];

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-ws-close-'));
    const upstreamCA = await generateCACertificate();
    leaf = await localhostCertificate(upstreamCA);
    backend = await startBackend({
      dataDir,
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      upstreamCAs: [upstreamCA.cert],
    });
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  afterAll(async () => {
    await backend?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  interface End {
    ws: WebSocket;
    messages: string[];
    closed?: { code: number; reason: string };
  }

  function endOf(ws: WebSocket): End {
    const end: End = { ws, messages: [] };
    ws.on('error', () => {});
    ws.on('message', (m) => end.messages.push(String(m)));
    ws.on('close', (code, reason) => (end.closed = { code, reason: String(reason) }));
    return end;
  }

  /** Both ends of a WebSocket through the proxy; every message is compressed if `deflate`. */
  async function connect({ deflate = false, tls = false } = {}): Promise<{ client: End; server: End }> {
    const perMessageDeflate = deflate && { threshold: 0 };
    const listener = tls ? https.createServer(leaf) : undefined;
    const wss = new WebSocketServer({
      ...(listener ? { server: listener } : { host: '127.0.0.1', port: 0 }),
      perMessageDeflate,
    });
    cleanups.push(() => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      listener?.close();
    });
    listener?.listen(0, '127.0.0.1');
    await once(listener ?? wss, 'listening');
    const server = new Promise<End>((resolve) => wss.once('connection', (ws) => resolve(endOf(ws))));
    const target = `localhost:${((listener ?? wss).address() as net.AddressInfo).port}`;
    const socket = await tunnelThroughProxy(backend.proxyPort, target);
    const ws = new WebSocket(`${tls ? 'wss' : 'ws'}://${target}/`, {
      // Trusting Wirescry's certificate isn't what's tested.
      ...(tls ? { socket, rejectUnauthorized: false } : { createConnection: () => socket }),
      perMessageDeflate,
    } as WebSocket.ClientOptions);
    cleanups.push(() => ws.terminate());
    const client = endOf(ws);
    await once(ws, 'open');
    return { client, server: await server };
  }

  /** Text that doesn't compress away. */
  const text = (bytes: number) => randomBytes(Math.ceil((bytes * 3) / 4)).toString('base64');

  const cases = [
    { name: '100 KB, compressed', bytes: 100_000, deflate: true },
    { name: '2 MB, compressed', bytes: 2_000_000, deflate: true },
    { name: '15 MB, not compressed', bytes: 15_000_000, deflate: false },
    { name: '2 MB, compressed, over TLS', bytes: 2_000_000, deflate: true, tls: true },
    { name: '5 bytes', bytes: 5, deflate: true },
  ];
  for (const from of ['client', 'server'] as const) {
    const to = from === 'client' ? 'server' : 'client';
    for (const { name, bytes, ...options } of cases) {
      it(`passes on a ${from}'s last message, sent right before its close: ${name}`, async () => {
        const ends = await connect(options);
        const last = text(bytes);
        ends[from].ws.send('first');
        ends[from].ws.send(last);
        ends[from].ws.close(4321, 'bye');
        await expect.poll(() => ends[to].closed, { timeout: 20_000 }).toEqual({ code: 4321, reason: 'bye' });
        expect(ends[to].messages.length).toBe(2);
        expect(ends[to].messages[0]).toBe('first');
        // Not toEqual on the texts: a failure would print megabytes.
        expect(ends[to].messages[1] === last).toBe(true);
        await expect.poll(() => ends[from].closed?.code, { timeout: 20_000 }).toBe(4321);
      }, 60_000);
    }

    it(`soon tells the ${to} when the ${from} vanishes without a close`, async () => {
      const ends = await connect({ deflate: true });
      ends[from].ws.send('first');
      await expect.poll(() => ends[to].messages).toEqual(['first']);
      ends[from].ws.terminate();
      await expect.poll(() => ends[to].closed, { timeout: 10_000 }).toBeDefined();
    }, 30_000);
  }

  for (const how of ['resets', 'drops'] as const) {
    for (const waiting of [false, true]) {
      const more = waiting ? ', with data from the server waiting' : '';
      it(`passes on the last message of a client that ${how} its connection${more}`, async () => {
        const { client, server } = await connect();
        const api = await apiClient(backend.apiPort);
        cleanups.push(() => api.close());
        // Neither end reads, so Wirescry holds what each sent: more than the OS does.
        server.ws.pause();
        if (waiting) {
          client.ws.pause();
          for (let i = 0; i < 24; i++) server.ws.send(Buffer.alloc(1_000_000));
        }
        // A size no other message has, so another test's row can't be taken for this one's.
        const last = text(24_000_000 + (how === 'resets' ? 1_000 : 0) + (waiting ? 2_000 : 0));
        client.ws.send(last);
        // Gone only once Wirescry has the whole message; it can't pass on what it never got.
        await expect
          .poll(
            async () => {
              const id = exchangesIn(api.messages).at(-1)?.id;
              if (!id) return false;
              const page = await api.send<WebSocketMessages>({
                command: 'getWebSocketMessages',
                exchangeId: id,
              });
              return page.messages.some((m) => m.fromClient && m.size === last.length);
            },
            { timeout: 20_000 },
          )
          .toBe(true);
        const socket = (client.ws as unknown as { _socket: net.Socket })._socket;
        if (how === 'resets') socket.resetAndDestroy();
        else socket.destroy();
        // Long after the 1 ms that was all it had.
        await sleep(500);
        server.ws.resume();
        await expect.poll(() => server.messages.length, { timeout: 20_000 }).toBe(1);
        expect(server.messages[0] === last).toBe(true);
        await expect.poll(() => server.closed, { timeout: 10_000 }).toBeDefined();
      }, 60_000);
    }
  }

  /**
   * A client through the proxy to a server that takes the upgrade, then only reads, and never
   * answers a close: its socket, what it received, and whether its connection has closed.
   */
  async function connectToMute() {
    const mute: { socket?: net.Socket; received: Buffer[]; closed: boolean } = {
      received: [],
      closed: false,
    };
    // Half-open allowed, so that Wirescry ending its side doesn't end this one by itself.
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      mute.socket = socket;
      cleanups.push(() => socket.destroy());
      socket.on('error', () => {});
      socket.on('close', () => (mute.closed = true));
      socket.on('end', () => (mute.closed = true));
      socket.once('data', (head) => {
        const key = /^sec-websocket-key: *(\S+)/im.exec(String(head))![1];
        const accept = createHash('sha1')
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64');
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        socket.on('data', (data) => mute.received.push(data));
      });
    });
    cleanups.push(() => server.close());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const target = `127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    const socket = await tunnelThroughProxy(backend.proxyPort, target);
    const ws = new WebSocket(`ws://${target}/`, {
      createConnection: () => socket,
      perMessageDeflate: false,
    });
    cleanups.push(() => ws.terminate());
    const client = endOf(ws);
    await once(ws, 'open');
    return { client, mute };
  }

  it('gives a server that never finishes a client’s close the timeout, then lets it go', async () => {
    const { client, mute } = await connectToMute();
    const startedAt = Date.now();
    client.ws.close(1000);
    // The client doesn't wait for the server.
    await expect.poll(() => client.closed?.code, { timeout: 10_000 }).toBe(1000);
    // The close frame (FIN and opcode 8, masked, 2 bytes), and still connected well after it.
    await expect.poll(() => Buffer.concat(mute.received).subarray(0, 2).toString('hex')).toBe('8882');
    await sleep(2_000);
    expect(mute.closed).toBe(false);
    await expect.poll(() => mute.closed, { timeout: WS_CLOSE_TIMEOUT + 15_000 }).toBe(true);
    expect(Date.now() - startedAt).toBeGreaterThan(WS_CLOSE_TIMEOUT - 1_000);
  }, 90_000);

  it('tells the client at once of a server’s close, though the server keeps its connection', async () => {
    const { client, mute } = await connectToMute();
    // A text message "last", then a close with code 4002 and the reason "bye".
    mute.socket!.write(Buffer.from('81046c617374' + '88050fa2627965', 'hex'));
    await expect.poll(() => client.closed, { timeout: 10_000 }).toEqual({ code: 4002, reason: 'bye' });
    expect(client.messages).toEqual(['last']);
  }, 30_000);
});
