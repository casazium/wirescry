/**
 * Wirescry's Mockttp patch part "WebSocket loops" (scripts/patch-mockttp.mjs): Mockttp checked
 * for a loop only in its HTTP pass-through, so a WebSocket sent to the proxy's own port was passed
 * to itself without end. The part on its own, then the real backend: a loop is refused after one
 * trip back, and WebSockets to real servers keep working.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import WebSocket, { WebSocketServer } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { patchText, WS_EDITS, WS_LOOP_MARKER, WS_TARGET } from '../scripts/patch-mockttp.mjs';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { loadOrCreateCA } from '../src/backend/ca';
import type { ExchangeSummary } from '../src/shared/api';
import { apiClient, exchangesIn, TOKEN, tunnelThroughProxy, UI_ORIGIN } from './helpers';

const require = createRequire(import.meta.url);
const mockttpDir = path.dirname(path.dirname(require.resolve('mockttp')));
const LOOP_TEXT = 'Passthrough loop detected';

/** The installed file without this part: the patched text with each replacement put back. */
function unpatched(): string {
  let text = readFileSync(path.join(mockttpDir, WS_TARGET), 'utf8');
  for (const edit of WS_EDITS) text = text.replace(edit.replace, () => edit.find);
  return text;
}

describe('The WebSocket loop part of the Mockttp patch', () => {
  it('is in the installed Mockttp, and applies once', () => {
    const installed = readFileSync(path.join(mockttpDir, WS_TARGET), 'utf8');
    expect(installed).toContain(WS_LOOP_MARKER);
    const original = unpatched();
    expect(original).not.toContain(WS_LOOP_MARKER);
    const once = patchText(original, WS_EDITS, WS_TARGET);
    expect(once).toBe(installed);
    expect(patchText(once, WS_EDITS, WS_TARGET)).toBe(once);
  });

  it('refuses a file where a part no longer fits', () => {
    const changed = unpatched().replace(
      'const upstreamReq = httpModule.request(upstreamReqOptions);',
      'const upstreamReq = x;',
    );
    expect(() => patchText(changed, WS_EDITS, WS_TARGET)).toThrow(/"ws-loop-track" part/);
  });

  it('keeps one set for the file, checks before anything else in handle, and tracks connections once connected', () => {
    const installed = readFileSync(path.join(mockttpDir, WS_TARGET), 'utf8');
    // At the top level, not a class field: Mockttp makes WebSocket steps without their constructor.
    expect(installed).toMatch(
      /\nconst wirescryWebSocketOutgoingSockets = new Set\(\);\nclass PassThroughWebSocketStepImpl /,
    );
    const handle = installed.slice(
      installed.indexOf('    async handle(req, socket, head, options) {\n        this.initializeWsServer();'),
    );
    expect(handle.indexOf('isSocketLoop)(wirescryWebSocketOutgoingSockets, socket)')).toBeGreaterThan(0);
    expect(handle.indexOf('isSocketLoop)(wirescryWebSocketOutgoingSockets, socket)')).toBeLessThan(
      handle.indexOf('let reqUrl = req.url;'),
    );
    expect(installed).toContain(
      "socket.once('connect', () => wirescryWebSocketOutgoingSockets.add(socket));",
    );
    expect(installed).toContain(
      "socket.once('close', () => wirescryWebSocketOutgoingSockets.delete(socket));",
    );
  });
});

/** Sends a WebSocket upgrade over `socket` and reads until it's upgraded or closed. */
function upgradeOver(
  socket: net.Socket | tls.TLSSocket,
  target: string,
  host: string,
): Promise<{ head: string; text: string }> {
  return new Promise((resolve) => {
    let data = '';
    const done = () => resolve({ head: data.split('\r\n')[0] ?? '', text: data });
    socket.on('data', (chunk: Buffer) => {
      data += chunk.toString('latin1');
      if (data.startsWith('HTTP/1.1 101')) {
        socket.destroy();
        done();
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', done);
    socket.write(
      `GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.from('0123456789abcdef').toString('base64')}\r\n\r\n`,
    );
  });
}

describe('A WebSocket through Wirescry to its own proxy port', () => {
  let dataDir: string;
  let backend: RunningBackend;
  let api: Awaited<ReturnType<typeof apiClient>>;
  let ca: string;
  let echo: WebSocketServer;
  let echoPort: number;

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-ws-loop-'));
    echo = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    echo.on('connection', (ws) => ws.on('message', (data, binary) => ws.send(data, { binary })));
    await new Promise((resolve) => echo.once('listening', resolve));
    echoPort = (echo.address() as net.AddressInfo).port;
    // Wirescry's own CA, made first, trusted upstream too: a wss loop then reaches the proxy
    // again, rather than failing on its certificate.
    const own = await loadOrCreateCA(dataDir);
    backend = await startBackend({
      dataDir,
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      upstreamCAs: [await readFile(own.certPath, 'utf8')],
    });
    ca = await readFile(backend.caCertPath, 'utf8');
    api = await apiClient(backend.apiPort);
  });

  afterAll(async () => {
    api?.close();
    await backend?.stop();
    await new Promise((resolve) => echo?.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });

  /** A WebSocket to the echo server through a tunnel; resolves with what came back. */
  async function echoThrough(text: string): Promise<string> {
    const socket = await tunnelThroughProxy(backend.proxyPort, `127.0.0.1:${echoPort}`);
    const ws = new WebSocket(`ws://127.0.0.1:${echoPort}/echo`, { createConnection: () => socket });
    try {
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      const reply = new Promise<string>((resolve) => ws.once('message', (data) => resolve(String(data))));
      ws.send(text);
      return await reply;
    } finally {
      ws.terminate();
    }
  }

  /** Each recorded exchange at `path`, newest copy. */
  const recorded = (wanted: string): ExchangeSummary[] => {
    const byId = new Map<string, ExchangeSummary>();
    for (const e of exchangesIn(api.messages)) if (e.path === wanted) byId.set(e.id, e);
    return [...byId.values()];
  };

  /** Both rows of a refused loop, finished with status 500, and no more after a moment. */
  async function expectOneTripBack(wanted: string): Promise<void> {
    await expect.poll(() => recorded(wanted).map((e) => e.status), { timeout: 10_000 }).toEqual([500, 500]);
    await new Promise((r) => setTimeout(r, 500));
    expect(recorded(wanted).map((e) => e.status)).toEqual([500, 500]);
  }

  it('passes WebSockets to a real server through, many at once', async () => {
    const replies = await Promise.all(Array.from({ length: 20 }, (_, i) => echoThrough(`hello ${i}`)));
    expect(replies).toEqual(Array.from({ length: 20 }, (_, i) => `hello ${i}`));
  });

  it('refuses one sent proxy-style, after one trip back', async () => {
    const socket = net.connect(backend.proxyPort, '127.0.0.1');
    const startedAt = Date.now();
    const reply = await upgradeOver(
      socket,
      `http://127.0.0.1:${backend.proxyPort}/ws-loop-proxy`,
      `127.0.0.1:${backend.proxyPort}`,
    );
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(reply.head).toMatch(/^HTTP\/1\.1 500 /);
    expect(reply.text).toContain(LOOP_TEXT);
    await expectOneTripBack('/ws-loop-proxy');
  });

  it('refuses one sent straight to the port, and one through a plain tunnel', async () => {
    const direct = await upgradeOver(
      net.connect(backend.proxyPort, '127.0.0.1'),
      '/ws-loop-direct',
      `127.0.0.1:${backend.proxyPort}`,
    );
    expect(direct.head).toMatch(/^HTTP\/1\.1 500 /);
    expect(direct.text).toContain(LOOP_TEXT);
    await expectOneTripBack('/ws-loop-direct');

    const tunnel = await tunnelThroughProxy(backend.proxyPort, `localhost:${backend.proxyPort}`);
    const tunneled = await upgradeOver(tunnel, '/ws-loop-tunnel', `localhost:${backend.proxyPort}`);
    expect(tunneled.head).toMatch(/^HTTP\/1\.1 500 /);
    expect(tunneled.text).toContain(LOOP_TEXT);
    await expectOneTripBack('/ws-loop-tunnel');
  });

  it('refuses a wss one through a tunnel and TLS', async () => {
    const tunnel = await tunnelThroughProxy(backend.proxyPort, `localhost:${backend.proxyPort}`);
    const secure = tls.connect({ socket: tunnel, servername: 'localhost', ca, ALPNProtocols: ['http/1.1'] });
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', resolve);
      secure.once('error', reject);
    });
    const reply = await upgradeOver(secure, '/wss-loop', `localhost:${backend.proxyPort}`);
    expect(reply.head).toMatch(/^HTTP\/1\.1 500 /);
    expect(reply.text).toContain(LOOP_TEXT);
    await expectOneTripBack('/wss-loop');
  });

  it('refuses several at once, each after one trip back, and still works after', async () => {
    const replies = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        upgradeOver(
          net.connect(backend.proxyPort, '127.0.0.1'),
          `http://127.0.0.1:${backend.proxyPort}/ws-loop-many-${i}`,
          `127.0.0.1:${backend.proxyPort}`,
        ),
      ),
    );
    for (const reply of replies) expect(reply.text).toContain(LOOP_TEXT);
    for (let i = 0; i < 5; i++) await expectOneTripBack(`/ws-loop-many-${i}`);
    expect(await echoThrough('still here')).toBe('still here');
  });
});
