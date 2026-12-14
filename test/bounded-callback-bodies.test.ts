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
import { EventEmitter } from 'node:events';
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

type Bounded = { reserved: number } & (
  { body: Buffer } | { tooLarge: true; overBudget?: true; prefix: Buffer[] }
);
type Budget = { reserve?: unknown; release?: unknown };
const { wirescryReadBounded, wirescryReleaseWhenDone, wirescryCallHolding } = require(
  path.join(mockttpDir, 'dist/util/request-utils.js'),
) as {
  wirescryReleaseWhenDone: (clientRes: unknown, release: unknown, bytes: number) => unknown;
  wirescryCallHolding: <T>(state: unknown, call: () => T | Promise<T>) => Promise<T>;
  wirescryReadBounded: (
    serverRes: {
      body: PassThrough;
      statusCode: number;
      headers: Record<string, string>;
      endedWithHead?: boolean;
    },
    method: string,
    limit: number | undefined,
    budget?: Budget,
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
      'bounded-body-hold',
      'bounded-body-hold-end',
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
    const call = callback.indexOf('async () => this.beforeResponse({');
    expect(call).toBeGreaterThan(0);
    expect(callback.slice(0, call)).not.toContain('streamToBuffer');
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
    expect(await read).toEqual({ body: Buffer.from('0123456789'), reserved: 0 });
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
    expect(await wirescryReadBounded(res, 'GET', 10)).toEqual({ tooLarge: true, prefix: [], reserved: 0 });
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
        reserved: 0,
      });
    }
  });

  it('reads other types as usual, even ones that start like a stream’s', async () => {
    for (const type of ['application/grpcx', 'text/event-stream-x', 'application/grpc-webx', 'text/plain']) {
      const res = response({ 'content-type': type });
      const read = wirescryReadBounded(res, 'GET', 10);
      res.body.end('short');
      expect(await read).toEqual({ body: Buffer.from('short'), reserved: 0 });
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
        reserved: 0,
      });
    }
  });

  it('takes a limit that isn’t a number of 0 or more as 0, never as no limit', async () => {
    for (const limit of [0, Number.NaN, -1, '5' as unknown as number, null as unknown as number]) {
      const res = response();
      const read = wirescryReadBounded(res, 'GET', limit);
      res.body.write('x');
      expect(await read).toEqual({ tooLarge: true, prefix: [Buffer.from('x')], reserved: 0 });
      const empty = response();
      const none = wirescryReadBounded(empty, 'GET', limit);
      empty.body.end();
      expect(await none).toEqual({ body: Buffer.alloc(0), reserved: 0 });
    }
  });

  it('settles at once for a body that has already ended, or was aborted', async () => {
    const ended = response();
    ended.body.end();
    ended.body.resume();
    await new Promise((resolve) => ended.body.once('end', resolve));
    expect(await wirescryReadBounded(ended, 'GET', 10)).toEqual({ body: Buffer.alloc(0), reserved: 0 });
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
      expect(await read).toEqual({ body: Buffer.alloc(0), reserved: 0 });
    }
  });

  it('keeps Mockttp’s own reading for other content types and lengths', async () => {
    const res = response({ 'content-type': 'application/json', 'content-length': ' 4 ' });
    const read = wirescryReadBounded(res, 'GET', 4);
    res.body.end('{"a"');
    expect(await read).toEqual({ body: Buffer.from('{"a"'), reserved: 0 });
  });

  it('rejects when the body fails before the limit', async () => {
    const res = response();
    const read = wirescryReadBounded(res, 'GET', 10);
    res.body.destroy(new Error('gone'));
    await expect(read).rejects.toThrow('gone');
  });
});

describe('wirescryReadBounded with reservations', () => {
  const response = (headers: Record<string, string> = {}, statusCode = 200) => ({
    body: new PassThrough(),
    statusCode,
    headers,
  });
  /** A budget of `room` bytes, recording each call. */
  const budget = (room: number) => {
    const calls: string[] = [];
    let held = 0;
    return {
      calls,
      held: () => held,
      reserve: (bytes: number) => {
        calls.push(`reserve ${bytes}`);
        if (held + bytes > room) return false;
        held += bytes;
        return true;
      },
      release: (bytes: number) => {
        calls.push(`release ${bytes}`);
        held -= bytes;
      },
    };
  };

  it('reserves a Content-Length once, before reading, and reports it held', async () => {
    const b = budget(100);
    const res = response({ 'content-length': '10' });
    const read = wirescryReadBounded(res, 'GET', 10, b);
    expect(b.calls).toEqual(['reserve 10']);
    res.body.write('01234');
    res.body.end('56789');
    expect(await read).toEqual({ body: Buffer.from('0123456789'), reserved: 10 });
    expect(b.calls).toEqual(['reserve 10']);
  });

  it('is too large, over budget, when a Content-Length is refused, reading nothing', async () => {
    const b = budget(9);
    const res = response({ 'content-length': '10' });
    res.body.write('x');
    expect(await wirescryReadBounded(res, 'GET', 10, b)).toEqual({
      tooLarge: true,
      overBudget: true,
      prefix: [],
      reserved: 0,
    });
    expect(res.body.read()?.toString()).toBe('x');
    expect(b.held()).toBe(0);
  });

  it('reserves each chunk without a length, and stops when one is refused', async () => {
    const b = budget(8);
    const res = response();
    const read = wirescryReadBounded(res, 'GET', 100, b);
    res.body.write('0123');
    await new Promise((resolve) => setImmediate(resolve));
    res.body.write('4567');
    await new Promise((resolve) => setImmediate(resolve));
    res.body.write('89');
    const result = await read;
    expect(result).toEqual({
      tooLarge: true,
      overBudget: true,
      prefix: [Buffer.from('0123'), Buffer.from('4567'), Buffer.from('89')],
      reserved: 8,
    });
    expect(b.calls).toEqual(['reserve 4', 'reserve 4', 'reserve 2']);
    expect(res.body.isPaused()).toBe(true);
    expect(res.body.listenerCount('data')).toBe(0);
  });

  it('reserves only past a Content-Length when more arrives than it said', async () => {
    const b = budget(100);
    const res = response({ 'content-length': '4' });
    const read = wirescryReadBounded(res, 'GET', 100, b);
    res.body.end('012345');
    expect(await read).toEqual({ body: Buffer.from('012345'), reserved: 6 });
    expect(b.calls).toEqual(['reserve 4', 'reserve 2']);
  });

  it('counts a reserve that throws, or answers other than true, as refused', async () => {
    for (const reserve of [
      () => {
        throw new Error('no');
      },
      () => 1,
    ]) {
      const res = response({ 'content-length': '3' });
      expect(await wirescryReadBounded(res, 'GET', 10, { reserve, release: () => undefined })).toMatchObject({
        overBudget: true,
        reserved: 0,
      });
    }
  });

  it('uses the hooks only as a pair', async () => {
    const b = budget(0);
    for (const half of [{ reserve: b.reserve }, { release: b.release }]) {
      const res = response({ 'content-length': '3' });
      const read = wirescryReadBounded(res, 'GET', 10, half);
      res.body.end('abc');
      expect(await read).toEqual({ body: Buffer.from('abc'), reserved: 0 });
    }
    expect(b.calls).toEqual([]);
  });

  it('reserves the chunk that goes past the limit, refused or not, since it’s held', async () => {
    for (const roomFor of [100, 3000]) {
      const b = budget(roomFor);
      const res = response();
      const read = wirescryReadBounded(res, 'GET', 4096, b);
      res.body.write(Buffer.alloc(3000));
      await new Promise((resolve) => setImmediate(resolve));
      res.body.write(Buffer.alloc(3000));
      const result = await read;
      expect(result).toMatchObject({ tooLarge: true });
      expect('overBudget' in result).toBe(roomFor === 100);
      expect(b.calls).toEqual(roomFor === 100 ? ['reserve 3000'] : ['reserve 3000', 'reserve 3000']);
    }
  });

  it('gives back what it reserved when the read fails', async () => {
    const b = budget(100);
    const res = response({ 'content-length': '10' });
    const read = wirescryReadBounded(res, 'GET', 10, b);
    res.body.destroy(new Error('gone'));
    await expect(read).rejects.toThrow('gone');
    expect(b.calls).toEqual(['reserve 10', 'release 10']);
    expect(b.held()).toBe(0);
  });

  it('asks nothing for a read with no limit, no body, a stream, or a length over the limit', async () => {
    const b = budget(1_000_000);
    const reads = [
      [response({ 'content-length': '5' }), 'GET', undefined],
      [response({ 'content-length': '5' }), 'HEAD', 10],
      [response({ 'content-length': '5' }, 204), 'GET', 10],
      [response({ 'content-type': 'text/event-stream' }), 'GET', 10],
      [response({ 'content-length': '11' }), 'GET', 10],
      [response({ 'content-length': '0' }), 'GET', 10],
    ] as const;
    for (const [res, method, limit] of reads) {
      const read = wirescryReadBounded(res, method, limit, b);
      res.body.end(method === 'GET' && limit === undefined ? '01234' : undefined);
      expect((await read).reserved).toBe(0);
    }
    expect(b.calls).toEqual([]);
  });

  it('waits for the callback holding the body to settle, even after the client has gone', async () => {
    const calls: number[] = [];
    const client = Object.assign(new EventEmitter(), { closed: false });
    const hold = wirescryReleaseWhenDone(client, (bytes: number) => calls.push(bytes), 9);
    let finish!: (value: string) => void;
    const call = wirescryCallHolding(hold, () => new Promise<string>((resolve) => (finish = resolve)));
    client.emit('close');
    expect(calls).toEqual([]);
    finish('ok');
    expect(await call).toBe('ok');
    expect(calls).toEqual([9]);
  });

  it('waits for the callback when the client had gone before it was called', async () => {
    const calls: number[] = [];
    const hold = wirescryReleaseWhenDone({ closed: true }, (bytes: number) => calls.push(bytes), 5);
    expect(calls).toEqual([]);
    await wirescryCallHolding(hold, async () => {
      expect(calls).toEqual([]);
    });
    expect(calls).toEqual([5]);
  });

  it('settles when the call fails, its arguments included, and releases at the close after', async () => {
    const calls: number[] = [];
    const later = Object.assign(new EventEmitter(), { closed: false });
    const hold = wirescryReleaseWhenDone(later, (bytes: number) => calls.push(bytes), 4);
    await expect(
      wirescryCallHolding(hold, () => {
        throw new Error('arguments failed');
      }),
    ).rejects.toThrow('arguments failed');
    expect(calls).toEqual([]);
    later.emit('close');
    expect(calls).toEqual([4]);
  });

  it('releases once, after the callback, when the client’s response closes or already has', async () => {
    const calls: number[] = [];
    const release = (bytes: number) => calls.push(bytes);
    const done = (hold: unknown) => wirescryCallHolding(hold, async () => undefined);
    const open = Object.assign(new EventEmitter(), { closed: false });
    const hold = wirescryReleaseWhenDone(open, release, 7);
    await done(hold);
    expect(calls).toEqual([]);
    open.emit('close');
    open.emit('close');
    await done(hold);
    expect(calls).toEqual([7]);
    await done(wirescryReleaseWhenDone({ closed: true }, release, 3));
    await done(wirescryReleaseWhenDone({ destroyed: true }, release, 1));
    await done(
      wirescryReleaseWhenDone({ closed: false, destroyed: false, stream: { closed: true } }, release, 2),
    );
    expect(calls).toEqual([7, 3, 1, 2]);
    const unused = Object.assign(new EventEmitter(), { closed: false });
    await done(wirescryReleaseWhenDone(unused, release, 0));
    await done(wirescryReleaseWhenDone(unused, undefined, 5));
    expect(unused.listenerCount('close')).toBe(0);
    expect(calls).toEqual([7, 3, 1, 2]);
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
  budget?: { reserve: (bytes: number) => boolean; release: (bytes: number) => void };
}) {
  const seen: Seen[] = [];
  const truncated: Array<{ path: string; truncated: boolean | undefined; bodySize: number }> = [];
  const overBudget: Array<boolean | undefined> = [];
  const plugin: BackendPlugin & {
    host?: BackendPluginHost;
    seen: Seen[];
    truncated: typeof truncated;
    overBudget: typeof overBudget;
  } = {
    name: 'bounded',
    apiVersion: PLUGIN_API_VERSION,
    seen,
    truncated,
    overBudget,
    async start(host) {
      plugin.host = host;
      const beforeResponse = Object.assign(
        async (
          res: mockttp.requestSteps.PassThroughResponse & WirescryCallbackResponse,
          req: mockttp.CompletedRequest,
        ) => {
          seen.push({ path: req.path, tooLarge: res.wirescryBodyTooLarge, bodySize: res.body.buffer.length });
          overBudget.push(res.wirescryBodyOverBudget);
          return options.respond?.(res) as never;
        },
        options.limit === undefined ? {} : { wirescryMaxBody: options.limit },
        options.budget
          ? { wirescryReserve: options.budget.reserve, wirescryRelease: options.budget.release }
          : {},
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

  it('tells a plugin its host has bounded bodies, with reservations', async () => {
    const plugin = boundedPlugin({ limit: LIMIT });
    await start(plugin);
    expect(plugin.host?.boundedBodies).toBe(true);
    expect(plugin.host?.bodyReservations).toBe(true);
  });

  /** A budget of `room` bytes that records what it gave out. */
  const room = (bytes: number) => {
    const state = { held: 0, most: 0, asked: 0 };
    return {
      state,
      reserve: (n: number) => {
        state.asked += n;
        if (state.held + n > bytes) return false;
        state.held += n;
        state.most = Math.max(state.most, state.held);
        return true;
      },
      release: (n: number) => {
        state.held -= n;
      },
    };
  };

  it('reserves what it reads for a callback, and gives it all back when the response is done', async () => {
    const budget = room(1_000_000);
    const plugin = boundedPlugin({ limit: 10_000, budget, respond: () => ({ body: 'REPLACED' }) });
    const b = await start(plugin);
    for (const pathname of ['/big-length', '/big-chunked']) {
      const got = await viaProxy(b.proxyPort, url(pathname));
      expect(got.body.toString()).toBe('REPLACED');
      expect(budget.state.most).toBe(BIG.length);
      await expect.poll(() => budget.state.held).toBe(0);
      budget.state.most = 0;
    }
    expect(plugin.overBudget).toEqual([false, false]);
  });

  it('passes on a body whose reservation is refused as it came, telling the callback why', async () => {
    const budget = room(BIG.length - 1);
    const plugin = boundedPlugin({
      limit: 10_000,
      budget,
      respond: (res) => ({ headers: { ...res.headers, 'x-edited': 'yes' }, body: 'REPLACED' }),
    });
    const b = await start(plugin);
    for (const pathname of ['/big-length', '/big-chunked']) {
      const got = await viaProxy(b.proxyPort, url(pathname));
      expect(got.headers['x-edited']).toBe('yes');
      expect(sha(got.body)).toBe(sha(BIG));
      await expect.poll(() => budget.state.held).toBe(0);
    }
    expect(plugin.seen.map((s) => s.tooLarge)).toEqual([true, true]);
    expect(plugin.overBudget).toEqual([true, true]);
    // A body that fits is read, reserving its length.
    budget.state.asked = 0;
    const small = await viaProxy(b.proxyPort, url('/small'));
    expect(small.body.toString()).toBe('REPLACED');
    expect(budget.state.asked).toBe(11);
  });

  it('keeps a reservation while the callback holds the body, though the client has gone', async () => {
    const budget = room(1_000_000);
    let resume!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => (started = resolve));
    const plugin = boundedPlugin({
      limit: 10_000,
      budget,
      respond: () => {
        started();
        return new Promise<undefined>((resolve) => (resume = () => resolve(undefined)));
      },
    });
    const b = await start(plugin);
    const req = http.get({
      host: '127.0.0.1',
      port: b.proxyPort,
      path: url('/big-length'),
      headers: { host: `127.0.0.1:${upstreamPort}` },
    });
    req.on('error', () => undefined);
    await begun;
    req.destroy();
    // Long enough for the proxy to see the client go.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(budget.state.held).toBe(BIG.length);
    resume();
    await expect.poll(() => budget.state.held).toBe(0);
  });

  it('gives back what it reserved when the client goes before the response is done', async () => {
    const budget = room(1_000_000);
    const plugin = boundedPlugin({ limit: 10_000, budget });
    const b = await start(plugin);
    await new Promise<void>((resolve, reject) => {
      const req = http.get(url('/big-chunked'), {
        host: '127.0.0.1',
        port: b.proxyPort,
        path: url('/big-chunked'),
        headers: { host: `127.0.0.1:${upstreamPort}` },
      });
      req.on('response', (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', (error) => (error.message.includes('socket hang up') ? resolve() : reject(error)));
    });
    await expect.poll(() => budget.state.held).toBe(0);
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

  it('gives back an HTTP/2 response’s reservation when its stream is done', async () => {
    const budget = room(1_000_000);
    const plugin = boundedPlugin({ limit: 10_000, budget, respond: () => ({ body: 'REPLACED' }) });
    const b = await start(plugin);
    const ca = await readFile(b.caCertPath, 'utf8');
    const socket = await tunnelThroughProxy(b.proxyPort, `localhost:${tlsPort}`);
    const secure = tls.connect({ socket, servername: 'localhost', ca, ALPNProtocols: ['h2'] });
    socket.on('error', () => undefined);
    secure.on('error', () => undefined);
    const session = http2.connect(`https://localhost:${tlsPort}`, { createConnection: () => secure });
    session.on('error', () => undefined);
    try {
      const body = await new Promise<string>((resolve, reject) => {
        const req = session.request({ ':path': '/big-chunked' });
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => resolve(Buffer.concat(chunks).toString()));
        req.on('error', reject);
        req.end();
      });
      expect(body).toBe('REPLACED');
      expect(budget.state.most).toBe(BIG.length);
      // Released while the session is still open: by the stream, not the connection.
      await expect.poll(() => budget.state.held, SLOW_CI).toBe(0);
    } finally {
      session.close();
    }
  });
});
