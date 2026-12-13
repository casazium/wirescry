/**
 * Mockttp's patch parts "early heads as latin1" (scripts/patch-mockttp.mjs) and Wirescry's own
 * flushHeadAsSent (src/backend/flush-head.ts). Node reads each header byte in as one character, and
 * flushHeaders() sends a head as UTF-8, so a header sent in UTF-8 ("café") was passed on as
 * "cafÃ©": every byte from 0x80 to 0xFF went out as two. Mockttp sends heads early that way, in
 * both directions. The parts as text, then the helpers, then the real backend.
 */
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { PassThrough } from 'node:stream';
import { generateCACertificate, getLocal } from 'mockttp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EDITS,
  EXCHANGE_EDITS,
  EXCHANGE_TARGET,
  FLUSH_AS_SENT_MARKER,
  patchText,
  TARGET,
  UTILS_EDITS,
  UTILS_TARGET,
  WS_EDITS,
  WS_TARGET,
} from '../scripts/patch-mockttp.mjs';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { flushHeadAsSent } from '../src/backend/flush-head';
import {
  localhostCertificate,
  startUpstreamOnPickedPort,
  TOKEN,
  tunnelThroughProxy,
  UI_ORIGIN,
} from './helpers';

const require = createRequire(import.meta.url);
const mockttpDir = path.dirname(path.dirname(require.resolve('mockttp')));
const { wirescryFlushHeadersAsSent } = require(path.join(mockttpDir, 'dist/util/request-utils.js')) as {
  wirescryFlushHeadersAsSent: (message: unknown) => void;
};

describe('The early heads as latin1 parts of the Mockttp patch', () => {
  const parts = [
    { target: UTILS_TARGET, edits: UTILS_EDITS, name: 'flush-as-sent-helper' },
    { target: TARGET, edits: EDITS, name: 'flush-as-sent-trailers' },
    { target: TARGET, edits: EDITS, name: 'flush-as-sent-stream' },
    { target: TARGET, edits: EDITS, name: 'flush-as-sent-passthrough' },
    { target: EXCHANGE_TARGET, edits: EXCHANGE_EDITS, name: 'flush-as-sent-upstream' },
    { target: WS_TARGET, edits: WS_EDITS, name: 'flush-as-sent-ws-rejection' },
  ];
  for (const { target, edits, name } of parts) {
    const installed = () => readFileSync(path.join(mockttpDir, target), 'utf8');
    const part = edits.find((edit) => edit.name === name)!;

    it(`"${name}" is in the installed Mockttp, carries the marker, and applies once`, () => {
      expect(part.tag).toContain(FLUSH_AS_SENT_MARKER);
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

  it('leaves no flushHeaders() call in the files it patches', () => {
    // A new one in a later Mockttp would send its head as UTF-8 again.
    for (const target of [TARGET, EXCHANGE_TARGET]) {
      expect(readFileSync(path.join(mockttpDir, target), 'utf8')).not.toMatch(/\.flushHeaders\(\)/);
    }
  });
});

/** "café" in UTF-8, as Node gives it: one character a byte. */
const CAFE = Buffer.from('café', 'utf8').toString('latin1');
const CAFE_BYTES = '636166c3a9';

/** The bytes of one header line in a raw HTTP message, as hex, or undefined. */
function headerBytes(raw: Buffer, name: string): string | undefined {
  const start = raw.indexOf(`\r\n${name}: `);
  if (start < 0) return undefined;
  const from = start + name.length + 4;
  return raw.subarray(from, raw.indexOf('\r\n', from)).toString('hex');
}

/** A raw server that keeps what it's sent, and answers once a head has come. */
async function rawServer(answer: (socket: net.Socket) => void = (s) => s.end(OK)) {
  const got: Buffer[] = [];
  const server = net.createServer((socket) => {
    // Each connection's own bytes say when its head is complete.
    const mine: Buffer[] = [];
    socket.on('data', (data) => {
      got.push(data);
      mine.push(data);
      if (!socket.writableEnded && Buffer.concat(mine).includes('\r\n\r\n')) answer(socket);
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as net.AddressInfo).port, got: () => Buffer.concat(got) };
}
const OK = 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';

/** Reads a raw answer from a server until it closes, or until `until` is in it. */
function readRaw(port: number, request: string | Buffer, until?: string): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
    socket.on('data', (data) => {
      chunks.push(data);
      if (until && Buffer.concat(chunks).includes(until)) socket.destroy();
    });
    socket.on('error', () => undefined);
    socket.on('close', () => resolve(Buffer.concat(chunks)));
    setTimeout(() => socket.destroy(), 10_000);
  });
}

describe.each([
  ['Mockttp patch helper', wirescryFlushHeadersAsSent],
  ["Wirescry's flushHeadAsSent", flushHeadAsSent as (message: unknown) => void],
])('%s', (_name, flush) => {
  it('sends a response head now, one byte to a character', async () => {
    let finish: () => void = () => undefined;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'X-Name': CAFE, 'X-Plain': 'ascii' });
      flush(res);
      // The head goes before the body, which waits for the client to have it.
      finish = () => res.end('body');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const head = await readRaw(port, 'GET / HTTP/1.1\r\nHost: x\r\n\r\n', '\r\n\r\n');
      expect(headerBytes(head, 'X-Name')).toBe(CAFE_BYTES);
      expect(headerBytes(head, 'X-Plain')).toBe(Buffer.from('ascii').toString('hex'));
      finish();
    } finally {
      server.close();
    }
  });

  it('sends a head queued for Expect: 100-continue one byte to a character', async () => {
    const upstream = await rawServer();
    try {
      // Node queues this head, as UTF-8, as it builds the request: before any flush.
      const request = http.request({
        host: '127.0.0.1',
        port: upstream.port,
        method: 'POST',
        headers: { 'X-Name': CAFE, Expect: '100-continue', 'Content-Length': '0' },
      });
      request.on('error', () => undefined);
      flush(request);
      request.end();
      await expect.poll(() => upstream.got().includes('\r\n\r\n'), { timeout: 5000 }).toBe(true);
      expect(headerBytes(upstream.got(), 'X-Name')).toBe(CAFE_BYTES);
    } finally {
      upstream.server.close();
    }
  });

  it('sends a request head now, one byte to a character, and only once', async () => {
    // Answers only once the body has come, so the head is seen on its own first.
    const upstream = await rawServer((socket) => {
      if (upstream.got().toString('latin1').endsWith('body')) socket.end(OK);
    });
    try {
      const request = http.request({
        host: '127.0.0.1',
        port: upstream.port,
        method: 'POST',
        headers: { 'X-Name': CAFE, 'Content-Length': '4' },
      });
      request.on('error', () => undefined);
      flush(request);
      flush(request);
      await expect.poll(() => upstream.got().includes('\r\n\r\n'), { timeout: 5000 }).toBe(true);
      request.end('body');
      await expect
        .poll(() => upstream.got().toString('latin1').endsWith('body'), { timeout: 5000 })
        .toBe(true);
      const raw = upstream.got();
      expect(headerBytes(raw, 'X-Name')).toBe(CAFE_BYTES);
      expect(raw.toString('latin1').match(/^POST /gm)).toHaveLength(1);
    } finally {
      upstream.server.close();
    }
  });
});

describe('The Mockttp patch helper on a head that is not HTTP/1', () => {
  it('leaves it to flushHeaders()', () => {
    let flushed = 0;
    wirescryFlushHeadersAsSent({ flushHeaders: () => flushed++ });
    expect(flushed).toBe(1);
  });

  it('still sends an HTTP/2 head now', async () => {
    const server = http2.createServer((_req, res) => {
      res.writeHead(200, { 'x-name': CAFE });
      wirescryFlushHeadersAsSent(res);
      setTimeout(() => res.end(), 200);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const session = http2.connect(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`);
    try {
      const headers = await new Promise<http2.IncomingHttpHeaders>((resolve, reject) => {
        const req = session.request({ ':path': '/' });
        req.on('response', resolve);
        req.on('error', reject);
        req.end();
      });
      expect(headers['x-name']).toBe(CAFE);
    } finally {
      session.close();
      server.close();
    }
  });
});

describe("A rule's reply whose head is sent early", () => {
  const server = getLocal();
  beforeAll(() => startUpstreamOnPickedPort(server));
  afterAll(() => server.stop());

  it("sends a callback reply's head before its trailers one byte to a character", async () => {
    await server.forGet('/trailers').thenCallback(() => ({
      statusCode: 200,
      headers: { 'X-Name': CAFE, 'Transfer-Encoding': 'chunked' },
      body: 'body',
      trailers: { 'X-Trailer': 'done' },
    }));
    const raw = await readRaw(server.port, 'GET /trailers HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    expect(headerBytes(raw, 'X-Name')).toBe(CAFE_BYTES);
    expect(raw.toString('latin1')).toContain('X-Trailer: done');
  });

  it("sends a streamed reply's head one byte to a character, before the stream", async () => {
    const stream = new PassThrough();
    await server.forGet('/stream').thenStream(200, stream, { 'X-Name': CAFE });
    const head = await readRaw(server.port, 'GET /stream HTTP/1.1\r\nHost: x\r\n\r\n', '\r\n\r\n');
    expect(headerBytes(head, 'X-Name')).toBe(CAFE_BYTES);
    stream.end('later');
  });
});

describe('Header values in UTF-8, through Wirescry', () => {
  let dataDir: string;
  let backend: RunningBackend;
  let upstream: Awaited<ReturnType<typeof rawServer>>;
  let tlsUpstream: tls.Server;
  let tlsPort: number;
  const tlsGot: Buffer[] = [];
  let ca: string;

  /** Answers with the given header value, then a body that comes later. */
  const answerWith = (value: string) => (socket: net.Socket) => {
    socket.write(
      Buffer.from(
        `HTTP/1.1 200 OK\r\nX-Reply: ${value}\r\nX-Plain: ascii\r\nContent-Length: 2\r\nConnection: close\r\n\r\n`,
        'latin1',
      ),
    );
    setTimeout(() => socket.end('ok'), 50);
  };
  let reply = answerWith(CAFE);

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-early-heads-'));
    upstream = await rawServer((socket) => reply(socket));
    const upstreamCA = await generateCACertificate();
    const leaf = await localhostCertificate(upstreamCA);
    tlsUpstream = tls.createServer(
      { key: leaf.key, cert: leaf.cert, ALPNProtocols: ['http/1.1'] },
      (socket) => {
        socket.on('data', (data) => {
          tlsGot.push(data);
          if (Buffer.concat(tlsGot).includes('\r\n\r\n')) socket.end(OK);
        });
        socket.on('error', () => undefined);
      },
    );
    await new Promise<void>((resolve) => tlsUpstream.listen(0, '127.0.0.1', resolve));
    tlsPort = (tlsUpstream.address() as net.AddressInfo).port;
    backend = await startBackend({
      dataDir,
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      upstreamCAs: [upstreamCA.cert],
    });
    ca = await readFile(backend.caCertPath, 'utf8');
  });

  afterAll(async () => {
    await backend?.stop();
    upstream?.server.close();
    tlsUpstream?.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const viaProxy = (pathname: string, value: string) =>
    readRaw(
      backend.proxyPort,
      Buffer.from(
        `GET http://127.0.0.1:${upstream.port}${pathname} HTTP/1.1\r\nHost: 127.0.0.1:${upstream.port}\r\n` +
          `X-Name: ${value}\r\nX-Plain: ascii\r\nConnection: close\r\n\r\n`,
        'latin1',
      ),
    );
  /** What the server got for the request at this path. */
  const serverGot = (pathname: string): Buffer => {
    const raw = upstream.got();
    const at = raw.indexOf(`GET ${pathname} `);
    expect(at, `the server got GET ${pathname}`).toBeGreaterThanOrEqual(0);
    return raw.subarray(at, raw.indexOf('\r\n\r\n', at) + 4);
  };

  it('passes on the bytes sent, both ways', async () => {
    reply = answerWith(CAFE);
    const answer = await viaProxy('/utf8', CAFE);
    expect(answer.toString('latin1')).toMatch(/^HTTP\/1\.1 200/);
    expect(headerBytes(serverGot('/utf8'), 'X-Name')).toBe(CAFE_BYTES);
    expect(headerBytes(answer, 'X-Reply')).toBe(CAFE_BYTES);
  });

  it('passes on a byte that is not UTF-8 as the one byte it is', async () => {
    reply = answerWith('café');
    const answer = await viaProxy('/latin1', 'café');
    expect(headerBytes(serverGot('/latin1'), 'X-Name')).toBe('636166e9');
    expect(headerBytes(answer, 'X-Reply')).toBe('636166e9');
  });

  it('passes on the bytes of a request that expects 100-continue', async () => {
    reply = answerWith('plain');
    const answer = await readRaw(
      backend.proxyPort,
      Buffer.from(
        `POST http://127.0.0.1:${upstream.port}/expect HTTP/1.1\r\nHost: 127.0.0.1:${upstream.port}\r\n` +
          `X-Name: ${CAFE}\r\nExpect: 100-continue\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
        'latin1',
      ),
      'ok',
    );
    expect(answer.toString('latin1')).toMatch(/^HTTP\/1\.1 (100|200)/);
    const raw = upstream.got();
    const at = raw.indexOf('POST /expect ');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(headerBytes(raw.subarray(at), 'X-Name')).toBe(CAFE_BYTES);
  });

  it("passes on a server's refusal of a WebSocket as it came", async () => {
    reply = (socket) =>
      socket.end(
        Buffer.from(
          `HTTP/1.1 403 Forbidden\r\nX-Reply: ${CAFE}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
          'latin1',
        ),
      );
    const answer = await readRaw(
      backend.proxyPort,
      `GET http://127.0.0.1:${upstream.port}/ws-refused HTTP/1.1\r\nHost: 127.0.0.1:${upstream.port}\r\n` +
        'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      '\r\n\r\n',
    );
    expect(answer.toString('latin1')).toMatch(/^HTTP\/1\.1 403/);
    expect(headerBytes(answer, 'X-Reply')).toBe(CAFE_BYTES);
  });

  it('passes on ASCII headers as they were', async () => {
    reply = answerWith('plain');
    const answer = await viaProxy('/ascii', 'plain');
    expect(headerBytes(serverGot('/ascii'), 'X-Name')).toBe(Buffer.from('plain').toString('hex'));
    expect(headerBytes(serverGot('/ascii'), 'X-Plain')).toBe(Buffer.from('ascii').toString('hex'));
    expect(headerBytes(answer, 'X-Reply')).toBe(Buffer.from('plain').toString('hex'));
  });

  it("passes on an HTTP/2 client's bytes to an HTTP/1 server", async () => {
    const socket = await tunnelThroughProxy(backend.proxyPort, `localhost:${tlsPort}`);
    const secure = tls.connect({ socket, servername: 'localhost', ca, ALPNProtocols: ['h2'] });
    // Wirescry resets the tunnel when the backend stops.
    socket.on('error', () => undefined);
    secure.on('error', () => undefined);
    const session = http2.connect(`https://localhost:${tlsPort}`, { createConnection: () => secure });
    session.on('error', () => undefined);
    try {
      // Node's HTTP/2 client sends a header one character a byte, as it reads one.
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = session.request({ ':path': '/h2', 'x-name': CAFE });
        req.on('response', (headers) => resolve(headers[':status']));
        req.on('error', reject);
        req.resume();
        req.end();
      });
      expect(status).toBe(200);
    } finally {
      session.close();
    }
    const raw = Buffer.concat(tlsGot);
    expect(raw.toString('latin1')).toMatch(/^GET \/h2 HTTP\/1\.1/);
    expect(headerBytes(raw, 'x-name')).toBe(CAFE_BYTES);
  });
});
