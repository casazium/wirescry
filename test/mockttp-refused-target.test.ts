import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getLocal, type Mockttp } from 'mockttp';
import { startUpstreamOnPickedPort } from './helpers';

// Wirescry tells a refused request's URL that Mockttp built from a host (for a target that is a
// path) from one the client sent, by the path Mockttp gives with it: the target as sent, by its
// patch "target as sent", for a request Node couldn't read. For one Node read and Mockttp then
// refused, the path comes from Mockttp's own code, unpatched: these check it still can't make a
// URL the client sent look built, so a Mockttp upgrade that changes it is caught.

describe("the path Mockttp gives with a refused request's URL", () => {
  let server: Mockttp;
  const errors: { code?: string; url?: unknown; path?: unknown }[] = [];

  beforeAll(async () => {
    server = getLocal();
    await startUpstreamOnPickedPort(server);
    await server.forAnyRequest().thenReply(200, 'ok');
    await server.on('client-error', (e) => {
      errors.push({ code: e.errorCode, url: e.request.url, path: (e.request as { path?: unknown }).path });
    });
  });

  afterAll(async () => {
    await server?.stop();
  });

  const send = async (head: string) => {
    const before = errors.length;
    const client = net.connect(server.port, '127.0.0.1');
    client.on('error', () => undefined);
    await new Promise((r) => client.once('connect', r));
    client.write(head);
    await expect.poll(() => errors.length, { timeout: 5_000 }).toBeGreaterThan(before);
    client.destroy();
    return errors[errors.length - 1]!;
  };

  it('gives no path with a URL the client sent, when Node read the request and Mockttp refused it', async () => {
    // Node reads these; Mockttp refuses the port, or the URL.
    for (const target of ['http://a.test:abc/secret', 'http://a.test:99999/secret']) {
      const error = await send(`GET ${target} HTTP/1.1\r\nHost: a.test\r\n\r\n`);
      expect(error.url, target).toBe(target);
      // Not /secret: with a URL that is absolute, a path that isn't would read as built.
      expect(error.path === undefined || error.path === target, target).toBe(true);
    }
  });

  it('gives the target as sent with the URL it built, when Node could not read the request', async () => {
    const error = await send('GET /secret HTTP/1.1\r\nHost: x.test\\evil\r\nBad Header: x\r\n\r\n');
    expect(error).toMatchObject({ url: 'http://x.test\\evil/secret', path: '/secret' });
    const absolute = await send(
      'GET http://u@a.test/secret HTTP/1.1\r\nHost: u@a.test\r\nBad Header: x\r\n\r\n',
    );
    expect(absolute).toMatchObject({ url: 'http://u@a.test/secret', path: 'http://u@a.test/secret' });
    const empty = await send('GET  HTTP/1.1\r\nHost: x.test\r\nBad Header: x\r\n\r\n');
    expect(empty).toMatchObject({ url: 'http://x.test/', path: '' });
  });
});

// Before Mockttp 4.8.0, a refused WebSocket request's socket had no error listener while Mockttp
// wrote its 400, so a client that reset the connection then was an uncaught error (EPIPE or
// ECONNRESET), which stops Wirescry's backend. Vitest fails this file on an uncaught error.
describe('a WebSocket request Mockttp refuses, whose client resets the connection', () => {
  let server: Mockttp;

  beforeAll(async () => {
    server = getLocal();
    await startUpstreamOnPickedPort(server);
    await server.forAnyWebSocket().thenEcho();
    await server.forAnyRequest().thenReply(200, 'still here');
  });

  afterAll(async () => {
    await server?.stop();
  });

  const upgrade = (host: string) =>
    `GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
    'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';

  const connect = async (): Promise<net.Socket> => {
    const socket = net.connect(server.port, '127.0.0.1');
    socket.on('error', () => undefined);
    await new Promise((resolve) => socket.once('connect', resolve));
    return socket;
  };

  it('is not an uncaught error, whenever the reset comes', async () => {
    let refused = 0;
    await server.on('client-error', () => void refused++);
    for (let i = 0; i < 40; i++) {
      const socket = await connect();
      const closed = new Promise((resolve) => socket.once('close', resolve));
      socket.write(upgrade('x.test:abc'));
      if (i % 4 > 0) await new Promise((resolve) => setTimeout(resolve, (i % 4) - 1));
      socket.resetAndDestroy();
      await closed;
    }
    // Some were read and refused, not all reset before Mockttp saw them.
    await expect.poll(() => refused).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).toBe('still here');
  });

  it('still gets its 400 when the client waits for it, and a good one is still accepted', async () => {
    const answer = async (host: string): Promise<string> => {
      const socket = await connect();
      try {
        const first = new Promise<string>((resolve) => socket.once('data', (d) => resolve(String(d))));
        socket.write(upgrade(host));
        return await first;
      } finally {
        socket.destroy();
      }
    };
    expect(await answer('x.test:abc')).toMatch(/^HTTP\/1\.1 400 /);
    expect(await answer('x.test')).toMatch(/^HTTP\/1\.1 101 /);
  });
});
