import { readFileSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import * as mockttp from 'mockttp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EXCHANGE_EDITS,
  EXCHANGE_TARGET,
  patchText,
  PROXY_REFUSAL_MARKER,
} from '../scripts/patch-mockttp.mjs';
import { startUpstreamOnPickedPort, tunnelThroughProxy } from './helpers';

// Wirescry's device egress guard is an upstream proxy that refuses a CONNECT to a private address
// with 403 and says why. Mockttp 4.6.5 passed a refusing proxy's answer on to the client; 4.7.0
// replaced it with its own 502. The patch passes it on again, and the request itself still never
// reaches the proxy.

const require = createRequire(import.meta.url);
const mockttpDir = path.dirname(path.dirname(require.resolve('mockttp')));

const REFUSAL_BODY = 'Blocked: refuse.test is not allowed\n';
const SECRET = 'x-test-secret';

interface Seen {
  /** Each CONNECT's target. */
  connects: string[];
  /** Bytes a refused connection sent after its CONNECT head. */
  afterRefusal: string;
}

describe("Mockttp's part for an upstream proxy that refuses a CONNECT", () => {
  it('is in the installed Mockttp, and fits the unpatched file once', () => {
    const installed = readFileSync(path.join(mockttpDir, EXCHANGE_TARGET), 'utf8');
    expect(installed).toContain(PROXY_REFUSAL_MARKER);
    expect(installed).not.toContain('E_PROXY_CONNECT_REFUSED');
    let original = installed;
    for (const edit of EXCHANGE_EDITS) original = original.replace(edit.replace, () => edit.find);
    expect(original).toContain('E_PROXY_CONNECT_REFUSED');
    expect(original).not.toContain('Wirescry patch');
    expect(patchText(original, EXCHANGE_EDITS, EXCHANGE_TARGET)).toBe(installed);
    expect(patchText(installed, EXCHANGE_EDITS, EXCHANGE_TARGET)).toBe(installed);
  });

  it('refuses a file with another version of the part, or one that has changed', () => {
    const [edit] = EXCHANGE_EDITS;
    expect(() => patchText(`${edit!.tag} old\n`, EXCHANGE_EDITS, EXCHANGE_TARGET)).toThrow(
      /another version of this patch/,
    );
    expect(() => patchText('nothing here\n', EXCHANGE_EDITS, EXCHANGE_TARGET)).toThrow(
      /matches 0 places, not 1/,
    );
    expect(() => patchText(`${edit!.find}${edit!.find}`, EXCHANGE_EDITS, EXCHANGE_TARGET)).toThrow(
      /matches 2 places, not 1/,
    );
  });
});

describe('a request through an upstream proxy that refuses it', () => {
  let server: mockttp.Mockttp;
  let upstreamProxy: net.Server;
  let site: http.Server;
  let sitePort: number;
  let siteHits: string[];
  let seen: Seen;
  let caCert: string;
  const sockets = new Set<net.Socket>();

  beforeAll(async () => {
    site = http.createServer((req, res) => {
      siteHits.push(String(req.url));
      res.end('from the site');
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    sitePort = (site.address() as AddressInfo).port;

    // A CONNECT proxy: refuses refuse.test (403, as the guard does) and auth.test (407), closes
    // on drop.test without answering, and tunnels anything else to the site.
    upstreamProxy = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => undefined);
      let head = '';
      let answered = false;
      socket.on('data', (chunk) => {
        if (answered) {
          seen.afterRefusal += chunk.toString('latin1');
          return;
        }
        head += chunk.toString('latin1');
        const end = head.indexOf('\r\n\r\n');
        if (end === -1) return;
        answered = true;
        const target = head.split(' ')[1]!;
        seen.connects.push(target);
        seen.afterRefusal += head.slice(end + 4);
        const host = target.replace(/:\d+$/, '');
        if (host === 'refuse.test') {
          socket.end(
            'HTTP/1.1 403 Blocked\r\ncontent-type: text/plain\r\nx-test-proxy: refused\r\n' +
              `content-length: ${Buffer.byteLength(REFUSAL_BODY)}\r\nconnection: close\r\n\r\n${REFUSAL_BODY}`,
          );
        } else if (host === 'auth.test') {
          socket.end(
            'HTTP/1.1 407 Proxy Authentication Required\r\nproxy-authenticate: Basic realm="test"\r\n' +
              'content-length: 0\r\nconnection: close\r\n\r\n',
          );
        } else if (host === 'drop.test') {
          socket.destroy();
        } else {
          const onward = net.connect(sitePort, '127.0.0.1', () => {
            socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
            socket.removeAllListeners('data');
            socket.pipe(onward).pipe(socket);
          });
          onward.on('error', () => socket.destroy());
        }
      });
    });
    await new Promise<void>((resolve) => upstreamProxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = (upstreamProxy.address() as AddressInfo).port;

    const ca = await mockttp.generateCACertificate();
    server = mockttp.getLocal({ https: { key: ca.key, cert: ca.cert } });
    await startUpstreamOnPickedPort(server);
    await server
      .forAnyRequest()
      .thenPassThrough({ proxyConfig: { proxyUrl: `http://127.0.0.1:${proxyPort}` } });
    caCert = ca.cert;
  });

  afterAll(async () => {
    await server?.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => upstreamProxy?.close(resolve));
    await new Promise((resolve) => site?.close(resolve));
  });

  const reset = () => {
    seen = { connects: [], afterRefusal: '' };
    siteHits = [];
  };

  /** A plain-http request sent to Mockttp as a proxy. */
  const viaMockttp = (url: string, method = 'GET', body?: string) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: server.port,
        method,
        path: url,
        headers: { [SECRET]: 'do-not-send', ...(body ? { 'content-length': Buffer.byteLength(body) } : {}) },
      });
      req.setTimeout(5000, () => req.destroy(new Error('timed out')));
      req.on('response', (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(body);
    });

  it("passes the proxy's refusal on as the response, and sends the proxy nothing but the CONNECT", async () => {
    reset();
    const res = await viaMockttp('http://refuse.test/private');
    expect(res.status).toBe(403);
    expect(res.headers['x-test-proxy']).toBe('refused');
    expect(res.body).toBe(REFUSAL_BODY);
    expect(seen.connects).toEqual(['refuse.test:80']);
    expect(seen.afterRefusal).toBe('');
    expect(siteHits).toEqual([]);
  });

  it('does the same for a request with a body, which the proxy never gets', async () => {
    reset();
    const res = await viaMockttp('http://refuse.test/upload', 'POST', 'a body that stays here');
    expect(res.status).toBe(403);
    expect(res.body).toBe(REFUSAL_BODY);
    expect(seen.afterRefusal).toBe('');
    expect(siteHits).toEqual([]);
  });

  it('does the same over HTTPS', async () => {
    reset();
    const socket = await tunnelThroughProxy(server.port, 'refuse.test:443');
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = https.request({
        host: 'refuse.test',
        path: '/secure',
        headers: { [SECRET]: 'do-not-send' },
        createConnection: () => tls.connect({ socket, servername: 'refuse.test', ca: caCert }),
      });
      req.setTimeout(5000, () => req.destroy(new Error('timed out')));
      req.on('response', (r) => {
        let text = '';
        r.setEncoding('utf8');
        r.on('data', (chunk: string) => (text += chunk));
        r.on('end', () => resolve({ status: r.statusCode!, body: text }));
      });
      req.on('error', reject);
      req.end();
    });
    expect(res).toEqual({ status: 403, body: REFUSAL_BODY });
    expect(seen.connects).toEqual(['refuse.test:443']);
    expect(seen.afterRefusal).toBe('');
  });

  it('does the same for a large body, sent in chunks, without waiting for it', async () => {
    reset();
    const started = Date.now();
    let bigId: string | undefined;
    // Not 'request', which waits for the whole body.
    await server.on('request-initiated', (r) => {
      if (r.url.endsWith('/big')) bigId = r.id;
    });
    const sent403 = new Promise<number>((resolve) => {
      void server.on('response', (r) => {
        if (r.id === bigId) resolve(r.statusCode);
      });
    });
    const res = await new Promise<{ status?: number; body?: string; error?: string }>((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port: server.port,
        method: 'POST',
        path: 'http://refuse.test/big',
      });
      req.setTimeout(5000, () => req.destroy(new Error('timed out')));
      req.on('response', (r) => {
        let text = '';
        r.setEncoding('utf8');
        r.on('data', (chunk: string) => (text += chunk));
        r.on('end', () => resolve({ status: r.statusCode!, body: text }));
      });
      req.on('error', (error: NodeJS.ErrnoException) => resolve({ error: error.code ?? error.message }));
      // 5 MB, chunked, a piece at a time as the connection takes it, as an upload goes: the client
      // reads the answer as it comes, and stops sending then. (Queuing it all at once can fail the
      // write, EPIPE, before Node reads the answer.) Even so, the refusal says "Connection: close",
      // as the guard's does, so the connection can close under a client still sending, before it
      // reads the answer: an HTTP/1.1 client then sees the connection break instead.
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      let sent = 0;
      let answered = false;
      req.once('response', () => (answered = true));
      const pump = () => {
        while (!answered && sent < 80) {
          sent++;
          if (!req.write(chunk)) return void req.once('drain', pump);
        }
        req.end();
      };
      pump();
    });
    if (res.error) expect(['EPIPE', 'ECONNRESET']).toContain(res.error);
    else expect(res).toEqual({ status: 403, body: REFUSAL_BODY });
    // What Mockttp answered, either way.
    expect(await sent403).toBe(403);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(seen.afterRefusal).toBe('');
  });

  it('does the same for an HTTP/2 client', async () => {
    reset();
    const socket = await tunnelThroughProxy(server.port, 'refuse.test:443');
    const secure = tls.connect({ socket, servername: 'refuse.test', ca: caCert, ALPNProtocols: ['h2'] });
    const session = http2.connect('https://refuse.test', { createConnection: () => secure });
    session.on('error', () => undefined);
    try {
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const stream = session.request({ ':method': 'POST', ':path': '/h2', [SECRET]: 'do-not-send' });
        const out = { status: 0, body: '' };
        stream.setEncoding('utf8');
        stream.on('response', (h) => (out.status = Number(h[':status'])));
        stream.on('data', (chunk: string) => (out.body += chunk));
        stream.on('end', () => resolve(out));
        stream.on('error', reject);
        stream.end('a body that stays here');
      });
      expect(res).toEqual({ status: 403, body: REFUSAL_BODY });
    } finally {
      session.close();
    }
    expect(seen.connects).toEqual(['refuse.test:443']);
    expect(seen.afterRefusal).toBe('');
  });

  it("passes on a proxy's request for credentials the same way", async () => {
    reset();
    const res = await viaMockttp('http://auth.test/');
    expect(res.status).toBe(407);
    expect(res.headers['proxy-authenticate']).toBe('Basic realm="test"');
    expect(seen.afterRefusal).toBe('');
  });

  it('still sends a request the proxy lets through: the control', async () => {
    reset();
    const res = await viaMockttp(`http://open.test:${sitePort}/fine`);
    expect(res).toMatchObject({ status: 200, body: 'from the site' });
    expect(seen.connects).toEqual([`open.test:${sitePort}`]);
    expect(siteHits).toEqual(['/fine']);
  });

  it("answers with Mockttp's error, not a hang, when the proxy closes without answering", async () => {
    reset();
    const res = await viaMockttp('http://drop.test/');
    expect(res.status).toBe(502);
    expect(siteHits).toEqual([]);
  });
});
