/**
 * Mockttp's patch parts "bounded callback bodies" (scripts/patch-mockttp.mjs). Mockttp reads a
 * whole response into memory before a beforeResponse callback, however large. With the patch, a
 * callback that carries `wirescryMaxBody` gets at most that much: a response over it reaches the
 * callback with an empty body and `wirescryBodyTooLarge`, may still have its status and headers
 * changed, and streams on as it came. beforeRequest is told when the request body was longer than
 * the proxy holds (`wirescryBodyTruncated`). The parts as text, the helper, then the real backend
 * with a plugin, over HTTP/1.1 and HTTP/2.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import { createRequire } from 'node:module';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import tls from 'node:tls';
import * as mockttp from 'mockttp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BOUNDED_BODY_MARKER,
  EDITS,
  patchText,
  TARGET,
  UTILS_EDITS,
  UTILS_TARGET,
} from '../scripts/patch-mockttp.mjs';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import type {
  BackendPlugin,
  BackendPluginHost,
  BoundedBeforeResponse,
  WirescryCallbackRequest,
  WirescryCallbackResponse,
} from '../src/plugin-api/backend';
import { PLUGIN_API_VERSION } from '../src/plugin-api/version';
import { localhostCertificate, TOKEN, tunnelThroughProxy, UI_ORIGIN } from './helpers';

const require = createRequire(import.meta.url);
const mockttpDir = path.dirname(path.dirname(require.resolve('mockttp')));

type Bounded = { body: Buffer } | { tooLarge: true; prefix: Buffer[] };
const { wirescryReadBounded } = require(path.join(mockttpDir, 'dist/util/request-utils.js')) as {
  wirescryReadBounded: (
    serverRes: {
      body: PassThrough;
      statusCode: number;
      headers: Record<string, string>;
      endedWithHead?: boolean;
    },
    method: string,
    limit: number | undefined,
  ) => Promise<Bounded>;
};

/** Room for slow CI runners (GitHub's Windows ones especially). */
const SLOW_CI = { timeout: 10_000 };

describe('The bounded callback bodies parts of the Mockttp patch', () => {
  const parts = [
    { target: UTILS_TARGET, edits: UTILS_EDITS, name: 'bounded-body-helper' },
    ...[
      'bounded-body-state',
      'bounded-body-read',
      'bounded-body-flag',
      'bounded-body-keep',
      'bounded-body-prefix',
      'bounded-body-truncated',
    ].map((name) => ({ target: TARGET, edits: EDITS, name })),
  ];
  for (const { target, edits, name } of parts) {
    const installed = () => readFileSync(path.join(mockttpDir, target), 'utf8');
    const part = edits.find((edit) => edit.name === name)!;

    it(`"${name}" is in the installed Mockttp, carries the marker, and applies once`, () => {
      expect(part.tag).toContain(BOUNDED_BODY_MARKER);
      expect(installed()).toContain(part.tag);
      const original = installed().replace(part.replace, () => part.find);
      expect(original).not.toContain(part.tag);
      const patched = patchText(original, edits, target);
      expect(patched).toBe(installed());
      expect(patchText(patched, edits, target)).toBe(patched);
    });

    it(`"${name}" refuses a file where it no longer fits`, () => {
      const original = installed().replace(part.replace, () => part.find);
      const changed = original.replace(part.find, () => part.find + part.find);
      expect(() => patchText(changed, edits, target)).toThrow(new RegExp(`"${name}" part .* 2 places`));
    });
  }

  it('leaves no unbounded read before beforeResponse', () => {
    const text = readFileSync(path.join(mockttpDir, TARGET), 'utf8');
    const callback = text.slice(text.indexOf('else if (this.beforeResponse) {'));
    expect(callback.slice(0, callback.indexOf('this.beforeResponse({'))).not.toContain('streamToBuffer');
  });
});

describe('wirescryReadBounded', () => {
  const response = (headers: Record<string, string> = {}, statusCode = 200) => ({
    body: new PassThrough(),
    statusCode,
    headers,
  });

  it('reads a body within the limit whole', async () => {
    const res = response({ 'content-length': '10' });
    const read = wirescryReadBounded(res, 'GET', 10);
    res.body.write('01234');
    res.body.end('56789');
    expect(await read).toEqual({ body: Buffer.from('0123456789') });
  });

  it('reads a whole body without a limit, however long', async () => {
    const res = response({ 'content-length': '100000' });
    const read = wirescryReadBounded(res, 'GET', undefined);
    res.body.end(Buffer.alloc(100_000, 1));
    expect(((await read) as { body: Buffer }).body).toHaveLength(100_000);
  });

  it('is too large at once when Content-Length is over the limit, reading nothing', async () => {
    const res = response({ 'content-length': '11' });
    res.body.write('x');
    expect(await wirescryReadBounded(res, 'GET', 10)).toEqual({ tooLarge: true, prefix: [] });
    // Nothing was taken from the stream.
    expect(res.body.read()?.toString()).toBe('x');
  });

  it('stops once more than the limit arrives, keeping what it read and pausing the rest', async () => {
    const res = response();
    const read = wirescryReadBounded(res, 'GET', 10);
    res.body.write('012345');
    res.body.write('6789A');
    const result = (await read) as { tooLarge: true; prefix: Buffer[] };
    expect(result.tooLarge).toBe(true);
    expect(Buffer.concat(result.prefix).toString()).toBe('0123456789A');
    expect(res.body.isPaused()).toBe(true);
    expect(res.body.listenerCount('data')).toBe(0);
    res.body.end('rest');
    expect(res.body.read()?.toString()).toBe('rest');
  });

  it('is too large at once for bodies that stream with no end', async () => {
    for (const type of [
      'text/event-stream',
      'application/grpc+proto',
      'Multipart/X-Mixed-Replace; boundary=x',
    ]) {
      expect(await wirescryReadBounded(response({ 'content-type': type }), 'GET', 1_000_000)).toEqual({
        tooLarge: true,
        prefix: [],
      });
    }
  });

  it('reads other types as usual, even ones that start like a stream’s', async () => {
    for (const type of ['application/grpcx', 'text/event-stream-x', 'application/grpc-webx', 'text/plain']) {
      const res = response({ 'content-type': type });
      const read = wirescryReadBounded(res, 'GET', 10);
      res.body.end('short');
      expect(await read).toEqual({ body: Buffer.from('short') });
    }
  });

  it('counts gRPC-Web and a type’s parameters as a stream', async () => {
    for (const type of [
      'application/grpc-web+proto',
      'application/grpc-web-text',
      'text/event-stream; charset=utf-8',
    ]) {
      expect(await wirescryReadBounded(response({ 'content-type': type }), 'GET', 1_000_000)).toEqual({
        tooLarge: true,
        prefix: [],
      });
    }
  });

  it('takes a limit that isn’t a number of 0 or more as 0, never as no limit', async () => {
    for (const limit of [0, Number.NaN, -1, '5' as unknown as number, null as unknown as number]) {
      const res = response();
      const read = wirescryReadBounded(res, 'GET', limit);
      res.body.write('x');
      expect(await read).toEqual({ tooLarge: true, prefix: [Buffer.from('x')] });
      const empty = response();
      const none = wirescryReadBounded(empty, 'GET', limit);
      empty.body.end();
      expect(await none).toEqual({ body: Buffer.alloc(0) });
    }
  });

  it('settles at once for a body that has already ended, or was aborted', async () => {
    const ended = response();
    ended.body.end();
    ended.body.resume();
    await new Promise((resolve) => ended.body.once('end', resolve));
    expect(await wirescryReadBounded(ended, 'GET', 10)).toEqual({ body: Buffer.alloc(0) });
    const aborted = response();
    aborted.body.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(aborted.body.readableAborted).toBe(true);
    await expect(wirescryReadBounded(aborted, 'GET', 10)).rejects.toThrow('Aborted');
  });

  it('reads as usual what has no body, whatever its Content-Length says', async () => {
    for (const [method, status] of [
      ['HEAD', 200],
      ['GET', 204],
      ['GET', 304],
    ] as const) {
      const res = response({ 'content-length': '5000000000' }, status);
      const read = wirescryReadBounded(res, method, 10);
      res.body.end();
      expect(await read).toEqual({ body: Buffer.alloc(0) });
    }
  });

  it('keeps Mockttp’s own reading for other content types and lengths', async () => {
    const res = response({ 'content-type': 'application/json', 'content-length': ' 4 ' });
    const read = wirescryReadBounded(res, 'GET', 4);
    res.body.end('{"a"');
    expect(await read).toEqual({ body: Buffer.from('{"a"') });
  });

  it('rejects when the body fails before the limit', async () => {
    const res = response();
    const read = wirescryReadBounded(res, 'GET', 10);
    res.body.destroy(new Error('gone'));
    await expect(read).rejects.toThrow('gone');
  });
});

const LIMIT = 1000;
const BIG = randomBytes(5000);
/** Larger than a socket's write buffer once a 20 KB limit has been read, so writing it waits. */
const HUGE = randomBytes(400 * 1024);
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** The upstream's answers, by path. `events` is ended by the test, and `broken` broken by it. */
let finishEvents: (() => void) | undefined;
let breakUpstream: (() => void) | undefined;
function answer(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = req.url ?? '/';
  if (url === '/small') {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '11' });
    res.end('hello world');
  } else if (url === '/big-length') {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(BIG.length) });
    res.end(req.method === 'HEAD' ? undefined : BIG);
  } else if (url === '/big-chunked') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    // In pieces, so the limit is crossed part way.
    let at = 0;
    const next = () => {
      if (at >= BIG.length) return res.end();
      res.write(BIG.subarray(at, at + 400));
      at += 400;
      setImmediate(next);
    };
    next();
  } else if (url === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
    finishEvents = () => res.end('data: last\n\n');
  } else if (url === '/grpc') {
    res.writeHead(200, { 'content-type': 'application/grpc', 'content-length': '5' });
    res.end(Buffer.alloc(5));
  } else if (url === '/no-content') {
    res.writeHead(204);
    res.end();
  } else if (url === '/broken') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.write(BIG.subarray(0, 1500));
    breakUpstream = () => req.socket.destroy();
  } else if (url === '/huge-chunked') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    let at = 0;
    const next = () => {
      if (at >= HUGE.length) return res.end();
      res.write(HUGE.subarray(at, at + 16 * 1024));
      at += 16 * 1024;
      setImmediate(next);
    };
    next();
  } else if (url === '/upload') {
    let size = 0;
    req.on('data', (chunk: Buffer) => (size += chunk.length));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(String(size));
    });
  } else {
    res.writeHead(404);
    res.end();
  }
}

interface Seen {
  path: string;
  tooLarge: boolean | undefined;
  bodySize: number;
}

/** A plugin with one rule: pass everything through, with bounded callbacks it records. */
function boundedPlugin(options: {
  limit?: number;
  respond?: (res: mockttp.requestSteps.PassThroughResponse) => unknown;
}) {
  const seen: Seen[] = [];
  const truncated: Array<{ path: string; truncated: boolean | undefined; bodySize: number }> = [];
  const plugin: BackendPlugin & { host?: BackendPluginHost; seen: Seen[]; truncated: typeof truncated } = {
    name: 'bounded',
    apiVersion: PLUGIN_API_VERSION,
    seen,
    truncated,
    async start(host) {
      plugin.host = host;
      const beforeResponse = Object.assign(
        async (
          res: mockttp.requestSteps.PassThroughResponse & WirescryCallbackResponse,
          req: mockttp.CompletedRequest,
        ) => {
          seen.push({ path: req.path, tooLarge: res.wirescryBodyTooLarge, bodySize: res.body.buffer.length });
          return options.respond?.(res) as never;
        },
        options.limit === undefined ? {} : { wirescryMaxBody: options.limit },
      ) satisfies BoundedBeforeResponse;
      await host.setProxyRules([
        {
          id: 'all',
          label: 'all',
          matchers: [new mockttp.matchers.WildcardMatcher()],
          steps: [
            host.passThroughStep({
              beforeRequest: (req: mockttp.CompletedRequest & WirescryCallbackRequest) => {
                truncated.push({
                  path: req.path,
                  truncated: req.wirescryBodyTruncated,
                  bodySize: req.body.buffer.length,
                });
                return undefined;
              },
              beforeResponse,
            }),
          ],
        },
      ]);
    },
    async handle() {
      return undefined;
    },
  };
  return plugin;
}

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** A request through the proxy, resolved when the response ends, rejected if it breaks. */
function viaProxy(
  proxyPort: number,
  url: string,
  options: { method?: string; body?: Buffer; onData?: (soFar: Buffer) => void } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        path: url,
        method: options.method ?? 'GET',
        headers: options.body ? { 'content-length': String(options.body.length) } : {},
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          options.onData?.(Buffer.concat(chunks));
        });
        res.on('end', () => {
          if (!res.complete) reject(new Error('The response was cut short'));
          else resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) });
        });
        res.on('error', reject);
        res.on('aborted', () => reject(new Error('aborted')));
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}

describe('Bounded callback bodies through the backend', () => {
  let dataDir: string;
  let upstream: http.Server;
  let tlsUpstream: https.Server;
  let upstreamPort: number;
  let tlsPort: number;
  let upstreamCA: { key: string; cert: string };
  let backend: RunningBackend | undefined;

  beforeAll(async () => {
    upstream = http.createServer(answer);
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamPort = (upstream.address() as net.AddressInfo).port;
    upstreamCA = await mockttp.generateCACertificate();
    const leaf = await localhostCertificate(upstreamCA);
    tlsUpstream = https.createServer({ key: leaf.key, cert: leaf.cert, ALPNProtocols: ['http/1.1'] }, answer);
    await new Promise<void>((resolve) => tlsUpstream.listen(0, '127.0.0.1', resolve));
    tlsPort = (tlsUpstream.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    upstream?.closeAllConnections();
    tlsUpstream?.closeAllConnections();
    upstream?.close();
    tlsUpstream?.close();
  });

  beforeEach(async () => {
    await backend?.stop();
    backend = undefined;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });
  afterAll(async () => {
    await backend?.stop();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  const start = async (plugin: BackendPlugin) => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-bounded-'));
    backend = await startBackend({
      dataDir,
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      plugins: [plugin],
      pluginsEnabled: true,
      upstreamCAs: [upstreamCA.cert],
    });
    return backend;
  };
  const url = (pathname: string) => `http://127.0.0.1:${upstreamPort}${pathname}`;

  it('tells a plugin its host has bounded bodies', async () => {
    const plugin = boundedPlugin({ limit: LIMIT });
    await start(plugin);
    expect(plugin.host?.boundedBodies).toBe(true);
  });

  it('gives a callback a body within its limit whole, and lets it replace it', async () => {
    const plugin = boundedPlugin({ limit: LIMIT, respond: () => ({ body: 'REPLACED' }) });
    const b = await start(plugin);
    const got = await viaProxy(b.proxyPort, url('/small'));
    expect(got.body.toString()).toBe('REPLACED');
    expect(got.headers['content-length']).toBe('8');
    expect(plugin.seen).toEqual([{ path: '/small', tooLarge: false, bodySize: 11 }]);
  });

  it('passes on a body over the limit by its length as it came, with the status and headers changed', async () => {
    const plugin = boundedPlugin({
      limit: LIMIT,
      respond: (res) => ({
        statusCode: 203,
        headers: { ...res.headers, 'x-edited': 'yes' },
        body: 'REPLACED',
      }),
    });
    const b = await start(plugin);
    const got = await viaProxy(b.proxyPort, url('/big-length'));
    expect(got.status).toBe(203);
    expect(got.headers['x-edited']).toBe('yes');
    expect(got.headers['content-length']).toBe(String(BIG.length));
    expect(sha(got.body)).toBe(sha(BIG));
    expect(plugin.seen).toEqual([{ path: '/big-length', tooLarge: true, bodySize: 0 }]);
  });

  it('passes on a body that crosses the limit while arriving, whole and in order', async () => {
    const plugin = boundedPlugin({
      limit: LIMIT,
      respond: (res) => ({ headers: { ...res.headers, 'x-edited': 'yes' } }),
    });
    const b = await start(plugin);
    const got = await viaProxy(b.proxyPort, url('/big-chunked'));
    expect(got.status).toBe(200);
    expect(got.headers['x-edited']).toBe('yes');
    expect(got.headers['transfer-encoding']).toBe('chunked');
    expect(sha(got.body)).toBe(sha(BIG));
    expect(plugin.seen).toEqual([{ path: '/big-chunked', tooLarge: true, bodySize: 0 }]);
  });

  it('reads a whole body for a callback with no limit, as before', async () => {
    const plugin = boundedPlugin({});
    const b = await start(plugin);
    const got = await viaProxy(b.proxyPort, url('/big-length'));
    expect(sha(got.body)).toBe(sha(BIG));
    expect(plugin.seen).toEqual([{ path: '/big-length', tooLarge: false, bodySize: BIG.length }]);
  });

  it('passes on an event stream as it arrives, not once it ends', async () => {
    const plugin = boundedPlugin({ limit: 1_000_000 });
    const b = await start(plugin);
    let sawFirst: () => void = () => undefined;
    const first = new Promise<void>((resolve) => (sawFirst = resolve));
    const got = viaProxy(b.proxyPort, url('/events'), {
      onData: (soFar) => {
        if (soFar.toString().includes('data: first')) sawFirst();
      },
    });
    // The first event reaches the client while the server is still sending.
    await first;
    finishEvents?.();
    expect((await got).body.toString()).toBe('data: first\n\ndata: last\n\n');
    expect(plugin.seen).toEqual([{ path: '/events', tooLarge: true, bodySize: 0 }]);
  });

  it('treats gRPC as a stream, and reads what has no body as usual', async () => {
    const plugin = boundedPlugin({ limit: LIMIT });
    const b = await start(plugin);
    expect((await viaProxy(b.proxyPort, url('/grpc'))).body).toHaveLength(5);
    const head = await viaProxy(b.proxyPort, url('/big-length'), { method: 'HEAD' });
    expect(head.headers['content-length']).toBe(String(BIG.length));
    expect(head.body).toHaveLength(0);
    expect((await viaProxy(b.proxyPort, url('/no-content'))).status).toBe(204);
    expect(plugin.seen).toEqual([
      { path: '/grpc', tooLarge: true, bodySize: 0 },
      { path: '/big-length', tooLarge: false, bodySize: 0 },
      { path: '/no-content', tooLarge: false, bodySize: 0 },
    ]);
  });

  it('breaks the client’s response when the server fails part way through a body too large', async () => {
    // The server fails once the callback has run, while the rest streams on.
    const plugin = boundedPlugin({
      limit: LIMIT,
      respond: () => {
        setImmediate(() => breakUpstream?.());
        return undefined;
      },
    });
    const b = await start(plugin);
    await expect(viaProxy(b.proxyPort, url('/broken'))).rejects.toThrow();
    expect(plugin.seen).toEqual([{ path: '/broken', tooLarge: true, bodySize: 0 }]);
  });

  it('answers 502 when the server fails while the callback has a body too large', async () => {
    const plugin = boundedPlugin({
      limit: LIMIT,
      respond: async () => {
        breakUpstream?.();
        await new Promise((resolve) => setTimeout(resolve, 300));
        return undefined;
      },
    });
    const b = await start(plugin);
    expect((await viaProxy(b.proxyPort, url('/broken'))).status).toBe(502);
    expect(plugin.seen).toEqual([{ path: '/broken', tooLarge: true, bodySize: 0 }]);
  });

  it('passes on a large first part and the rest, whole, when writing has to wait', async () => {
    const plugin = boundedPlugin({ limit: 20_000 });
    const b = await start(plugin);
    const got = await viaProxy(b.proxyPort, url('/huge-chunked'));
    expect(sha(got.body)).toBe(sha(HUGE));
    expect(plugin.seen).toEqual([{ path: '/huge-chunked', tooLarge: true, bodySize: 0 }]);
  });

  it('tells beforeRequest when an upload is longer than the proxy holds, and passes it on whole', async () => {
    const plugin = boundedPlugin({ limit: LIMIT });
    const b = await start(plugin);
    expect(
      (
        await viaProxy(b.proxyPort, url('/upload'), { method: 'POST', body: Buffer.alloc(10) })
      ).body.toString(),
    ).toBe('10');
    const big = 200 * 1024;
    expect(
      (
        await viaProxy(b.proxyPort, url('/upload'), { method: 'POST', body: Buffer.alloc(big, 7) })
      ).body.toString(),
    ).toBe(String(big));
    expect(plugin.truncated).toEqual([
      { path: '/upload', truncated: false, bodySize: 10 },
      { path: '/upload', truncated: true, bodySize: 0 },
    ]);
  });

  it('passes on a body too large to an HTTP/2 client whole, with its headers changed', async () => {
    const plugin = boundedPlugin({
      limit: LIMIT,
      respond: (res) => ({ headers: { ...res.headers, 'x-edited': 'yes' } }),
    });
    const b = await start(plugin);
    const ca = await readFile(b.caCertPath, 'utf8');
    const socket = await tunnelThroughProxy(b.proxyPort, `localhost:${tlsPort}`);
    const secure = tls.connect({ socket, servername: 'localhost', ca, ALPNProtocols: ['h2'] });
    socket.on('error', () => undefined);
    secure.on('error', () => undefined);
    const session = http2.connect(`https://localhost:${tlsPort}`, { createConnection: () => secure });
    session.on('error', () => undefined);
    try {
      for (const pathname of ['/big-chunked', '/big-length']) {
        const got = await new Promise<{ headers: http2.IncomingHttpHeaders; body: Buffer }>(
          (resolve, reject) => {
            const req = session.request({ ':path': pathname });
            let headers: http2.IncomingHttpHeaders = {};
            const chunks: Buffer[] = [];
            req.on('response', (h) => (headers = h));
            req.on('data', (chunk: Buffer) => chunks.push(chunk));
            req.on('end', () => resolve({ headers, body: Buffer.concat(chunks) }));
            req.on('error', reject);
            req.end();
          },
        );
        expect(got.headers[':status']).toBe(200);
        expect(got.headers['x-edited']).toBe('yes');
        expect(sha(got.body)).toBe(sha(BIG));
      }
    } finally {
      session.close();
    }
    await expect.poll(() => plugin.seen.length, SLOW_CI).toBe(2);
    expect(plugin.seen.every((s) => s.tooLarge === true && s.bodySize === 0)).toBe(true);
  });
});
