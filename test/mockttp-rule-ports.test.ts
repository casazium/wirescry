/**
 * A port of 0 in a URL a rule gives (a plugin's beforeRequest, or a WebSocket's transformRequest).
 * Mockttp's getEffectivePort made it the number 0, which Node reads as no port, so the request
 * went to port 80. The patch ("URL ports in range") refuses it, as a client's port 0 is refused.
 */
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { getLocal, type Mockttp } from 'mockttp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { startUpstreamOnPickedPort } from './helpers';

const require = createRequire(import.meta.url);
const { getEffectivePort } = require('mockttp/dist/util/url') as {
  getEffectivePort(url: { protocol?: string; port?: string | number | null }): number;
};

let proxy: Mockttp;
let upstream: http.Server;
let upstreamPort: number;
let wss: WebSocketServer;
const seen: string[] = [];

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    seen.push(req.url ?? '');
    res.end(`ok ${req.url}`);
  });
  wss = new WebSocketServer({ server: upstream });
  wss.on('connection', (socket, req) => {
    seen.push(`ws ${req.url}`);
    socket.send('hello');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  upstreamPort = (upstream.address() as net.AddressInfo).port;
  proxy = getLocal();
  await startUpstreamOnPickedPort(proxy);
  await proxy
    .forGet('/to-zero')
    .thenPassThrough({ beforeRequest: () => ({ url: 'http://127.0.0.1:0/to-zero' }) });
  await proxy
    .forGet('/to-upstream')
    .thenPassThrough({ beforeRequest: () => ({ url: `http://127.0.0.1:${upstreamPort}/to-upstream` }) });
  await proxy
    .forAnyWebSocket()
    .withUrlMatching(/ws-zero/)
    .thenPassThrough({
      transformRequest: { replaceHost: { targetHost: '127.0.0.1:0' } },
    });
  await proxy
    .forAnyWebSocket()
    .withUrlMatching(/ws-upstream/)
    .thenPassThrough({
      transformRequest: { replaceHost: { targetHost: `127.0.0.1:${upstreamPort}` } },
    });
});

afterAll(async () => {
  await proxy?.stop();
  wss?.close();
  await new Promise((resolve) => upstream?.close(resolve));
});

const viaProxy = (path: string): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    http
      .get(
        { host: '127.0.0.1', port: proxy.port, path: `http://x.test${path}`, headers: { host: 'x.test' } },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode!, body }));
        },
      )
      .on('error', reject);
  });

describe("A port in a rule's URL", () => {
  it('refuses port 0 from beforeRequest rather than sending to port 80', async () => {
    const answer = await viaProxy('/to-zero');
    expect(answer.status).toBeGreaterThanOrEqual(500);
    expect(answer.body).toContain('Invalid port: 0');
    expect(answer.body).not.toContain(':80');
  });

  it('still sends to the port a rule names', async () => {
    expect(await viaProxy('/to-upstream')).toEqual({ status: 200, body: 'ok /to-upstream' });
  });

  it("refuses port 0 from a WebSocket's transformRequest, and opens nothing", async () => {
    const outcome = await new Promise<string>((resolve) => {
      const socket = new WebSocket(`ws://x.test:${upstreamPort}/ws-zero`, {
        createConnection: () => net.connect(proxy.port, '127.0.0.1'),
      });
      socket.on('open', () => resolve('open'));
      socket.on('unexpected-response', (_req, res) => resolve(`refused ${res.statusCode}`));
      socket.on('error', (error) => resolve(`error ${error.message}`));
    });
    // Refused before any connection: without the patch it tried port 80, and with nothing
    // listening there the socket hung up.
    expect(outcome).toBe('refused 500');
    expect(seen.some((line) => line.includes('ws-zero'))).toBe(false);
  });

  it("still opens a WebSocket to the port a rule's transformRequest names", async () => {
    const first = await new Promise<string>((resolve) => {
      const socket = new WebSocket('ws://x.test/ws-upstream', {
        createConnection: () => net.connect(proxy.port, '127.0.0.1'),
      });
      socket.on('message', (data) => {
        resolve(String(data));
        socket.close();
      });
      socket.on('unexpected-response', (_req, res) => resolve(`refused ${res.statusCode}`));
      socket.on('error', (error) => resolve(`error ${error.message}`));
    });
    expect(first).toBe('hello');
    expect(seen).toContain('ws /ws-upstream');
  });

  it('takes a port given as the number 0 as port 0, not none, and no port as the default', () => {
    expect(() => getEffectivePort({ protocol: 'http', port: 0 })).toThrow('Invalid port: 0');
    expect(() => getEffectivePort({ protocol: 'http', port: '0' })).toThrow('Invalid port: 0');
    expect(getEffectivePort({ protocol: 'http', port: '' })).toBe(80);
    expect(getEffectivePort({ protocol: 'https' })).toBe(443);
    expect(getEffectivePort({ protocol: 'http', port: 8080 })).toBe(8080);
  });
});
