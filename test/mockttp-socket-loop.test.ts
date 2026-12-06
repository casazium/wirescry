/**
 * Mockttp refuses a request that loops back to it, by matching the client's address and port with
 * one of its own connections to a server. On Linux one local port can serve connections to
 * different places at once, so a client's connection to the proxy and Mockttp's own connection to a
 * server on the same computer can share a port, and the client's call failed ("Passthrough loop
 * detected"; seen on CI with 50 calls at once). Wirescry's patch (scripts/patch-mockttp.mjs) counts
 * a loop only when the other ends match too.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import type net from 'node:net';
import tls from 'node:tls';
import { generateCACertificate } from 'mockttp';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { patchText, SOCKET_EDITS, SOCKET_LOOP_MARKER, SOCKET_TARGET } from '../scripts/patch-mockttp.mjs';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { loadOrCreateCA } from '../src/backend/ca';
import type { ExchangeSummary } from '../src/shared/api';
import {
  apiClient,
  exchangesIn,
  httpViaProxy,
  localhostCertificate,
  TOKEN,
  tunnelThroughProxy,
  UI_ORIGIN,
} from './helpers';

const require = createRequire(import.meta.url);
const mockttpDir = path.dirname(path.dirname(require.resolve('mockttp')));

type Ends = { localAddress?: string; localPort?: number; remoteAddress?: string; remotePort?: number };

/** The installed (patched) Mockttp's module, and its check. */
const socketUtil = require(path.join(mockttpDir, SOCKET_TARGET)) as {
  isSocketLoop: (outgoing: Set<Ends>, incoming: Ends) => boolean;
};
const { isSocketLoop } = socketUtil;

/** Mockttp's own connection to a server: from 127.0.0.1:5000 to 127.0.0.1:9000. */
const OURS: Ends = {
  localAddress: '127.0.0.1',
  localPort: 5000,
  remoteAddress: '127.0.0.1',
  remotePort: 9000,
};
/** A socket's two ends, alone. */
const pick = (s: Ends): Ends => ({
  localAddress: s.localAddress,
  localPort: s.localPort,
  remoteAddress: s.remoteAddress,
  remotePort: s.remotePort,
});
/** A connection that arrived at Mockttp, from `from` to `to`. */
const arriving = (from: [string, number], to: [string | undefined, number | undefined]): Ends => ({
  remoteAddress: from[0],
  remotePort: from[1],
  localAddress: to[0],
  localPort: to[1],
});

describe('the Mockttp patch script, for loops', () => {
  const pristine = SOCKET_EDITS.map((edit) => `before\n${edit.find}after\n`).join('');

  it('applies its part once, and leaves it alone after', () => {
    const once = patchText(pristine, SOCKET_EDITS, SOCKET_TARGET);
    expect(once).toContain(SOCKET_LOOP_MARKER);
    expect(once.split(SOCKET_EDITS[0]!.replace).length - 1).toBe(1);
    expect(patchText(once, SOCKET_EDITS, SOCKET_TARGET)).toBe(once);
  });

  it("refuses when Mockttp's check has changed, or holds another version's part, naming the file", () => {
    expect(() => patchText('nothing here\n', SOCKET_EDITS, SOCKET_TARGET)).toThrow(
      /socket-util\.js has changed: the "loop-both-ends" part of the patch matches 0 places/,
    );
    const tagged = patchText(pristine, SOCKET_EDITS, SOCKET_TARGET).replace(
      SOCKET_EDITS[0]!.replace,
      `${SOCKET_EDITS[0]!.tag} (an older wording)\n${SOCKET_EDITS[0]!.find}`,
    );
    expect(() => patchText(tagged, SOCKET_EDITS, SOCKET_TARGET)).toThrow(
      /socket-util\.js has the "loop-both-ends" part of another version/,
    );
  });

  it('keeps the old check as its first half, so only the other ends are added', () => {
    const { find, replace } = SOCKET_EDITS[0]!;
    expect(replace).toContain(find.replace(/;\n$/, ' &&\n'));
    expect(readFileSync(path.join(mockttpDir, SOCKET_TARGET), 'utf8')).toContain(replace);
  });
});

describe("Mockttp's loop check, patched", () => {
  it("doesn't take a client that shares a local port with one of Mockttp's own connections for a loop", () => {
    // As on Linux: the client's connection to the proxy (port 8000) has the local port Mockttp's own
    // connection to the server has.
    expect(isSocketLoop(new Set([OURS]), arriving(['127.0.0.1', 5000], ['127.0.0.1', 8000]))).toBe(false);
    // Nor when its address is written as IPv6, or Mockttp's connection went to another address.
    expect(
      isSocketLoop(new Set([OURS]), arriving(['::ffff:127.0.0.1', 5000], ['::ffff:127.0.0.1', 8000])),
    ).toBe(false);
    expect(isSocketLoop(new Set([OURS]), arriving(['127.0.0.1', 5000], ['127.0.0.2', 9000]))).toBe(false);
  });

  it('takes the other end of one of its own connections for a loop, however the addresses are written', () => {
    expect(isSocketLoop(new Set([OURS]), arriving(['127.0.0.1', 5000], ['127.0.0.1', 9000]))).toBe(true);
    expect(
      isSocketLoop(new Set([OURS]), arriving(['::ffff:127.0.0.1', 5000], ['::ffff:127.0.0.1', 9000])),
    ).toBe(true);
    // Among others that don't match.
    const others = new Set([{ ...OURS, localPort: 5001 }, { ...OURS, remotePort: 9001 }, OURS]);
    expect(isSocketLoop(others, arriving(['127.0.0.1', 5000], ['127.0.0.1', 9000]))).toBe(true);
  });

  it("checks as before when a socket doesn't say where it arrived or went", () => {
    expect(isSocketLoop(new Set([OURS]), arriving(['127.0.0.1', 5000], [undefined, undefined]))).toBe(true);
    expect(isSocketLoop(new Set([OURS]), arriving(['127.0.0.1', 5000], ['127.0.0.1', undefined]))).toBe(true);
    const unsaid = { localAddress: '127.0.0.1', localPort: 5000 };
    expect(isSocketLoop(new Set([unsaid]), arriving(['127.0.0.1', 5000], ['127.0.0.1', 8000]))).toBe(true);
    expect(
      isSocketLoop(
        new Set([{ ...OURS, remotePort: undefined }]),
        arriving(['127.0.0.1', 5000], ['127.0.0.1', 8000]),
      ),
    ).toBe(true);
  });

  it('never matches on a different client port or address, or a closed connection', () => {
    expect(isSocketLoop(new Set([OURS]), arriving(['127.0.0.1', 5001], ['127.0.0.1', 9000]))).toBe(false);
    expect(isSocketLoop(new Set([OURS]), arriving(['127.0.0.2', 5000], ['127.0.0.1', 9000]))).toBe(false);
    const closed = { remoteAddress: '127.0.0.1', remotePort: 9000 };
    expect(isSocketLoop(new Set([closed]), arriving(['127.0.0.1', 5000], ['127.0.0.1', 9000]))).toBe(false);
    expect(isSocketLoop(new Set(), arriving(['127.0.0.1', 5000], ['127.0.0.1', 9000]))).toBe(false);
  });
});

describe('a request through Wirescry to its own proxy port', () => {
  let dataDir: string;
  let backend: RunningBackend;
  let api: Awaited<ReturnType<typeof apiClient>>;
  let ca: string;
  let h2server: http2.Http2SecureServer;
  let h2port: number;

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-loop-'));
    const upstreamCA = await generateCACertificate();
    const leaf = await localhostCertificate(upstreamCA);
    h2server = http2.createSecureServer({ key: leaf.key, cert: leaf.cert });
    // Answers and keeps the stream open, so Mockttp's connection to it stays open too.
    h2server.on('stream', (stream) => {
      stream.on('error', () => undefined);
      stream.respond({ ':status': 200 });
      stream.write('open');
    });
    await new Promise<void>((resolve) => h2server.listen(0, '127.0.0.1', resolve));
    h2port = (h2server.address() as net.AddressInfo).port;
    // Wirescry's own CA, made first, trusted upstream too: a loop over TLS then reaches the proxy
    // again, rather than failing on its certificate.
    const own = await loadOrCreateCA(dataDir);
    backend = await startBackend({
      dataDir,
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      upstreamCAs: [upstreamCA.cert, await readFile(own.certPath, 'utf8')],
    });
    ca = await readFile(backend.caCertPath, 'utf8');
    api = await apiClient(backend.apiPort);
  });

  afterAll(async () => {
    api?.close();
    await backend?.stop();
    h2server?.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  /** TLS through a CONNECT tunnel to `target`, trusting Wirescry's CA. */
  const tlsThrough = async (target: string, alpn: string[]): Promise<tls.TLSSocket> => {
    const socket = await tunnelThroughProxy(backend.proxyPort, target);
    const secure = tls.connect({ socket, servername: 'localhost', ca, ALPNProtocols: alpn });
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', resolve);
      secure.once('error', reject);
    });
    return secure;
  };

  it('gives the check both ends of both connections for HTTP/2 through a tunnel, as on CI', async () => {
    // What Mockttp's request handling passes the check: its callers look it up on the module each
    // time, so this sees every call.
    const seen: Array<{ incoming: Ends; outgoing: Ends[] }> = [];
    const check = socketUtil.isSocketLoop;
    socketUtil.isSocketLoop = (outgoing, incoming) => {
      seen.push({
        incoming: { ...pick(incoming) },
        outgoing: [...outgoing].map(pick),
      });
      return check(outgoing, incoming);
    };
    const sessions: http2.ClientHttp2Session[] = [];
    try {
      for (let i = 0; i < 2; i++) {
        const secure = await tlsThrough(`localhost:${h2port}`, ['h2']);
        const session = http2.connect(`https://localhost:${h2port}`, { createConnection: () => secure });
        session.on('error', () => undefined);
        sessions.push(session);
        const req = session.request({ ':path': `/both-ends/${i}` }, { endStream: true });
        req.on('error', () => undefined);
        const status = await new Promise((resolve) => req.on('response', (h) => resolve(h[':status'])));
        expect(status).toBe(200);
      }
    } finally {
      socketUtil.isSocketLoop = check;
      for (const session of sessions) session.destroy();
    }
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const { incoming } of seen) {
      // Arrived at the proxy's port, from a port of the client's own: all four said.
      expect(incoming.localPort).toBe(backend.proxyPort);
      expect(incoming.localAddress).toBeTruthy();
      expect(incoming.remoteAddress).toBeTruthy();
      expect(incoming.remotePort).toBeGreaterThan(0);
    }
    // The second call is checked against Mockttp's open connection to the server, both ends said.
    const toServer = seen.at(-1)!.outgoing.filter((o) => o.remotePort === h2port);
    expect(toServer.length).toBeGreaterThanOrEqual(1);
    for (const o of toServer) {
      expect(o.localAddress).toBeTruthy();
      expect(o.localPort).toBeGreaterThan(0);
      expect(o.remoteAddress).toBeTruthy();
    }
  });

  it('refuses a loop through a tunnel and TLS to its own port too', async () => {
    const secure = await tlsThrough(`localhost:${backend.proxyPort}`, ['http/1.1']);
    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          createConnection: () => secure,
          path: '/tls-loop',
          headers: { host: `localhost:${backend.proxyPort}` },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    secure.destroy();
    expect(result.status).toBe(500);
    expect(result.body).toContain('Passthrough loop detected');
  });

  it('is still refused as a loop, after one trip back, not forwarded round and round', async () => {
    const url = `http://127.0.0.1:${backend.proxyPort}/loop-back`;
    const startedAt = Date.now();
    const result = await httpViaProxy(backend.proxyPort, url);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(result.status).toBe(500);
    expect(result.body).toContain('Passthrough loop detected');
    // The request and its one trip back to the proxy, which Mockttp refused.
    // The backend sends an exchange again each time it changes, so an early copy can predate its
    // status: read each exchange's newest copy.
    const recorded = () => {
      const byId = new Map<string, ExchangeSummary>();
      for (const e of exchangesIn(api.messages)) if (e.path === '/loop-back') byId.set(e.id, e);
      return [...byId.values()];
    };
    await expect.poll(() => recorded().map((e) => e.status), { timeout: 10_000 }).toEqual([500, 500]);
    await new Promise((r) => setTimeout(r, 500));
    expect(recorded().map((e) => e.status)).toEqual([500, 500]);
  });
});
