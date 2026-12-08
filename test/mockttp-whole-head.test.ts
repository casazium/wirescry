import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getLocal, type Mockttp } from 'mockttp';
import { startUpstreamOnPickedPort } from './helpers';

// Wirescry patches Mockttp (scripts/patch-mockttp.mjs, "whole heads for client errors") to keep an
// HTTP/1 request head's chunks until the head is complete, so a client error has all of it. These
// check what is kept, on Mockttp itself: a head's chunks while it arrives, never a body, nothing
// once a socket becomes a tunnel, and nothing after it closes.

interface HeadState {
  chunks: Buffer[];
  bytes: number;
  open: boolean;
  inFlight: number;
  listening: boolean;
  onData: (data: Buffer) => void;
}

const stateOf = (socket: net.Socket): HeadState | undefined => {
  const key = Object.getOwnPropertySymbols(socket).find((s) => s.description === 'wirescry-head');
  return key ? (socket as unknown as Record<symbol, HeadState>)[key] : undefined;
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Mockttp's HTTP/1 server, patched to keep whole heads", () => {
  let server: Mockttp;
  const sockets: net.Socket[] = [];
  const errors: { code?: string; method?: string; url?: string; headers?: [string, string][] }[] = [];

  beforeAll(async () => {
    server = getLocal();
    await startUpstreamOnPickedPort(server);
    await server.forAnyRequest().thenReply(200, 'ok');
    const internal = (server as unknown as { server: { _httpServer: import('node:http').Server } }).server;
    internal._httpServer.on('connection', (socket: net.Socket) => sockets.push(socket));
    await server.on('client-error', (e) => {
      errors.push({
        code: e.errorCode,
        method: e.request.method,
        url: e.request.url,
        headers: e.request.rawHeaders as [string, string][],
      });
    });
  });

  afterAll(async () => {
    await server?.stop();
  });

  /** Opens a connection, and returns it with the server's side of it once that has arrived. */
  const open = async () => {
    const before = sockets.length;
    const client = net.connect(server.port, '127.0.0.1');
    client.on('error', () => undefined);
    let answer = '';
    client.setEncoding('latin1');
    client.on('data', (d: string) => (answer += d));
    await new Promise((r) => client.once('connect', r));
    return {
      client,
      answer: () => answer,
      // Mockttp hands the socket to its HTTP/1 server once it has the first bytes.
      server: async () => {
        await expect.poll(() => sockets.length).toBeGreaterThan(before);
        return sockets[sockets.length - 1]!;
      },
    };
  };

  it("keeps a head's chunks while it arrives, and lets them go when it is complete", async () => {
    const c = await open();
    c.client.write('GET /kept HTTP/1.1\r\nHost: a.test\r\n');
    const socket = await c.server();
    await expect.poll(() => stateOf(socket)?.bytes).toBe('GET /kept HTTP/1.1\r\nHost: a.test\r\n'.length);
    expect(stateOf(socket)).toMatchObject({ open: true, listening: true, inFlight: 0 });
    c.client.write('X-More: 1\r\n');
    await expect.poll(() => stateOf(socket)?.chunks.length).toBe(2);
    c.client.write('\r\n');
    await expect.poll(() => c.answer()).toMatch(/^HTTP\/1\.1 200/);
    // Done: nothing kept, ready for the next head.
    expect(stateOf(socket)).toMatchObject({ chunks: [], bytes: 0, open: true, inFlight: 0 });
    c.client.destroy();
  });

  it('never keeps a body, in pieces or after a pipelined request', async () => {
    const c = await open();
    const body = 'b'.repeat(50_000);
    c.client.write(
      'GET /first HTTP/1.1\r\nHost: a.test\r\n\r\n' +
        `POST /second HTTP/1.1\r\nHost: a.test\r\nContent-Length: ${body.length}\r\n\r\n`,
    );
    const socket = await c.server();
    for (let i = 0; i < body.length; i += 5000) {
      c.client.write(body.slice(i, i + 5000));
      await wait(10);
      expect(stateOf(socket)!.bytes).toBe(0);
      // The first request's end doesn't reopen it while the second's body is arriving; the last
      // piece ends that body, and then it is open for the next head.
      if (i + 5000 < body.length) expect(stateOf(socket)!.open).toBe(false);
    }
    await expect.poll(() => c.answer().match(/HTTP\/1\.1 200/g)?.length).toBe(2);
    expect(stateOf(socket)).toMatchObject({ chunks: [], bytes: 0, open: true, inFlight: 0 });
    c.client.destroy();
  });

  it('keeps nothing of a body sent after Expect: 100-continue', async () => {
    const c = await open();
    c.client.write(
      'POST /expect HTTP/1.1\r\nHost: a.test\r\nContent-Length: 20000\r\nExpect: 100-continue\r\n\r\n',
    );
    const socket = await c.server();
    await expect.poll(() => stateOf(socket)?.inFlight).toBe(1);
    c.client.write('e'.repeat(20_000));
    await wait(100);
    expect(stateOf(socket)!.bytes).toBe(0);
    c.client.destroy();
  });

  it('stops at its limit for line breaks Node neither counts nor refuses, and starts again after', async () => {
    const c = await open();
    c.client.write('GET /first HTTP/1.1\r\nHost: a.test\r\n\r\n');
    const socket = await c.server();
    await expect.poll(() => c.answer()).toMatch(/^HTTP\/1\.1 200/);
    await expect.poll(() => stateOf(socket)?.open).toBe(true);
    // Node skips line breaks before a request line: 300 KB of them raise no error.
    for (let i = 0; i < 60; i++) {
      c.client.write('\r\n'.repeat(2500));
      await wait(2);
    }
    await wait(100);
    const state = stateOf(socket)!;
    expect(state.open).toBe(false);
    expect(state.bytes).toBeGreaterThan(80 * 1024);
    expect(state.bytes).toBeLessThanOrEqual(80 * 1024 + 64 * 1024);
    expect(c.client.destroyed).toBe(false);
    // The next request is answered, and the state starts again after it.
    c.client.write('GET /second HTTP/1.1\r\nHost: a.test\r\n\r\n');
    await expect.poll(() => c.answer().match(/HTTP\/1\.1 200/g)?.length).toBe(2);
    await expect.poll(() => stateOf(socket)?.open).toBe(true);
    expect(stateOf(socket)!.bytes).toBe(0);
    c.client.destroy();
  });

  it('lets a socket go once it becomes a tunnel, and starts again for plain HTTP inside it', async () => {
    const c = await open();
    c.client.write('CONNECT a.test:80 HTTP/1.1\r\nHost: a.test:80\r\n\r\n');
    const socket = await c.server();
    await expect.poll(() => c.answer()).toMatch(/^HTTP\/1\.1 200/);
    await expect.poll(() => stateOf(socket)?.listening).toBe(false);
    expect(socket.listeners('data')).not.toContain(stateOf(socket)!.onData);
    // Plain HTTP inside it comes to the HTTP/1 server again, as the same socket: one listener.
    c.client.write('GET http://a.test/inside HTTP/1.1\r\nHost: a.test\r\n');
    await expect.poll(() => stateOf(socket)?.listening).toBe(true);
    expect(socket.listeners('data').filter((l) => l === stateOf(socket)!.onData)).toHaveLength(1);
    await expect.poll(() => stateOf(socket)!.bytes).toBeGreaterThan(0);
    c.client.write('\r\n');
    await expect.poll(() => c.answer().match(/HTTP\/1\.1 200/g)?.length).toBe(2);
    c.client.destroy();
  });

  it('gives Mockttp the whole head when Node refuses it in a later chunk', async () => {
    errors.length = 0;
    const c = await open();
    c.client.write(`GET /whole HTTP/1.1\r\nHost: a.test\r\nX-Pad: ${'p'.repeat(5000)}\r\n`);
    await c.server();
    await wait(50);
    c.client.write('Bad Header: x\r\n\r\n');
    await expect.poll(() => errors.length).toBe(1);
    expect(errors[0]).toMatchObject({
      code: 'HPE_INVALID_HEADER_TOKEN',
      method: 'GET',
      url: 'http://a.test/whole',
    });
    c.client.destroy();
  });

  it('cuts a head too large at its last whole line', async () => {
    errors.length = 0;
    const c = await open();
    // Node refuses it part way through a header's value; that header isn't given, cut short.
    const many = Array.from(
      { length: 12 },
      (_, i) => `X-H${String(i).padStart(2, '0')}: ${'v'.repeat(3000)}\r\n`,
    ).join('');
    const head = `GET /overflow HTTP/1.1\r\nHost: a.test\r\n${many}\r\n`;
    const parts = head.match(/[\s\S]{1,1460}/g)!;
    c.client.write(parts[0]!);
    await c.server();
    for (const part of parts.slice(1)) {
      if (c.client.destroyed || errors.length) break;
      c.client.write(part);
      await wait(5);
    }
    await expect.poll(() => errors.length).toBe(1);
    expect(errors[0]).toMatchObject({
      code: 'HPE_HEADER_OVERFLOW',
      method: 'GET',
      url: 'http://a.test/overflow',
    });
    const values = errors[0]!.headers!.filter(([n]) => n.startsWith('X-H')).map(([, v]) => v.length);
    expect(values.length).toBeGreaterThan(3);
    expect(values.length).toBeLessThan(12);
    expect(new Set(values)).toEqual(new Set([3000]));
    c.client.destroy();
  });

  it('reports a connection closed part way through a head as before, with no method', async () => {
    errors.length = 0;
    const c = await open();
    c.client.write(`GET /closed HTTP/1.1\r\nHost: a.test\r\n`);
    const socket = await c.server();
    await expect.poll(() => stateOf(socket)?.bytes).toBeGreaterThan(0);
    c.client.end();
    await expect.poll(() => errors.length).toBe(1);
    expect(errors[0]!.method).toBeUndefined();
    await expect.poll(() => stateOf(socket)?.chunks.length).toBe(0);
    expect(stateOf(socket)!.open).toBe(false);
  });
});
