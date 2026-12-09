/**
 * A WebSocket peer that floods pings while it stops reading (GHSA-37g9-w4hg-h9qr, fixed in ws
 * 8.23.0): Wirescry answers each ping with a pong, which piles up unsent until its memory runs
 * out. With the fix, Wirescry cuts such a connection once 60 automatic pongs wait, and goes on
 * working; a peer that pings a lot but reads is left alone, its pings passed on. Wirescry answers
 * pings itself on two sockets: a client's through the proxy, and its own API's. Toward a server
 * it answers none (Mockttp builds that socket without automatic pongs): a server's pings go to
 * the client, whose pongs are passed back.
 *
 * Toward a peer that doesn't read, Wirescry's pongs are sent only once what it wrote before has
 * gone; so the cut tests first fill the way to it (how much that takes varies by OS), and the
 * cut comes at the 61st ping after that.
 *
 * The steady pings come 5 at a time every 5 ms. ws cuts a connection when one read holds more
 * than 60 (reading or not; the last test), so toward a peer that reads, the pings wait for answers
 * whenever 30 are unanswered: on a busy computer, the proxy and the server can fall behind and
 * read many turns' pings at once.
 *
 * Not covered here, and not this advisory: Mockttp's pipe passes frames on without regard to
 * whether the other side reads, so a peer that stops reading while the other sends (messages,
 * or pings and the pongs passed back) still makes Wirescry hold them.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { apiClient, connectApi, httpViaProxy, TOKEN, UI_ORIGIN } from './helpers';

function tunnel(proxyPort: number, target: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: target });
    req.once('connect', (_res, socket) => resolve(socket));
    req.once('error', reject);
    req.end();
  });
}

/**
 * A WebSocket client through the proxy to a server on this computer, with its socket. Unless
 * `autoPong`, it sends no pongs of its own, so it never cuts a connection itself: any cut is
 * Wirescry's.
 */
async function through(
  proxyPort: number,
  port: number,
  route: string,
  autoPong = false,
): Promise<{ ws: WebSocket; socket: net.Socket }> {
  const target = `127.0.0.1:${port}`;
  const socket = await tunnel(proxyPort, target);
  const ws = new WebSocket(`ws://${target}${route}`, { createConnection: () => socket, autoPong });
  await opened(ws);
  return { ws, socket };
}

function opened(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
}

/** A server on a free port; `onConnection` runs for each WebSocket. */
async function serve(onConnection: (ws: WebSocket) => void, autoPong = true): Promise<WebSocketServer> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, autoPong });
  await new Promise((resolve) => wss.once('listening', resolve));
  wss.on('connection', onConnection);
  return wss;
}
/** More than the OS holds between two sockets on one computer, written toward a peer that doesn't read. */
const FILL = 24 * 1024 * 1024;
const portOf = (wss: WebSocketServer) => (wss.address() as net.AddressInfo).port;
const socketOf = (ws: WebSocket) => (ws as unknown as { _socket: net.Socket })._socket;

/** Pings 5 at a time every 5 ms until a ping fails, the connection closes, or `ms` pass. */
function pingSteadily(ws: WebSocket, ms: number): Promise<{ cut: boolean; pings: number; code?: number }> {
  const data = Buffer.alloc(125);
  const stopAt = Date.now() + ms;
  return new Promise((resolve) => {
    let pings = 0;
    let done = false;
    // With the close code, if it closed: 1006 when Wirescry cut it, 1005 when the far end closed.
    const finish = (cut: boolean, code?: number) => {
      if (done) return;
      done = true;
      resolve({ cut, pings, ...(code === undefined ? {} : { code }) });
    };
    ws.once('close', (code: number) => finish(true, code));
    const turn = () => {
      if (done) return;
      if (Date.now() > stopAt) return finish(false);
      for (let i = 0; i < 5; i++) ws.ping(data, undefined, (err) => (err ? finish(true) : pings++));
      setTimeout(turn, 5);
    };
    turn();
  });
}

/** At most this many pings unanswered while pinging a peer that reads: well under ws's 60. */
const MAX_UNANSWERED = 30;

/**
 * Pings 5 at a time every 5 ms for `ms`, as pingSteadily does, but never with more than
 * MAX_UNANSWERED unanswered: not yet answered by Wirescry's pong, or not yet come to the server
 * (`arrived`, when there is one). However slow the computer, then, no read by Wirescry or the
 * server can hold 60 pings, the most ws answers in one read before it cuts the connection.
 */
function pingWhileAnswered(
  ws: WebSocket,
  ms: number,
  arrived: () => number = () => Infinity,
): Promise<{ cut: boolean; pings: number; code?: number }> {
  const stopAt = Date.now() + ms;
  const answered = new Set<number>();
  ws.on('pong', (data: Buffer) => {
    if (data.length === 4) answered.add(data.readUInt32BE(0));
  });
  return new Promise((resolve) => {
    let sent = 0;
    let pings = 0;
    let done = false;
    // With the close code, if it closed: 1006 when Wirescry cut it, 1005 when the far end closed.
    const finish = (cut: boolean, code?: number) => {
      if (done) return;
      done = true;
      resolve({ cut, pings, ...(code === undefined ? {} : { code }) });
    };
    ws.once('close', (code: number) => finish(true, code));
    const turn = () => {
      if (done) return;
      if (Date.now() > stopAt) return finish(false);
      for (let i = 0; i < 5 && sent - Math.min(answered.size, arrived()) < MAX_UNANSWERED; i++) {
        const data = Buffer.alloc(4);
        data.writeUInt32BE(sent++);
        ws.ping(data, undefined, (err) => (err ? finish(true) : pings++));
      }
      setTimeout(turn, 5);
    };
    turn();
  });
}

describe('a WebSocket peer that floods pings', () => {
  let dataDir: string;
  let backend: RunningBackend;

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-ping-flood-'));
    backend = await startBackend({ dataDir, token: TOKEN, allowedOrigins: [UI_ORIGIN] });
  });

  afterAll(async () => {
    await backend?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  /** A new connection through the proxy to an echo server still works. */
  async function echoStillWorks() {
    const echo = await serve((ws) => ws.on('message', (m) => ws.send(m)));
    try {
      const { ws } = await through(backend.proxyPort, portOf(echo), '/after');
      const reply = new Promise<string>((resolve) => ws.once('message', (m) => resolve(String(m))));
      ws.send('still here');
      expect(await reply).toBe('still here');
      ws.close();
    } finally {
      for (const ws of echo.clients) ws.terminate();
      echo.close();
    }
  }

  it('cuts a client that pings through the proxy without reading, and goes on working', async () => {
    let serverPings = 0;
    // The server first sends more than the computer holds between Wirescry and a client that
    // doesn't read, so Wirescry's pongs wait behind it from the start, whatever the OS.
    const server = await serve((ws) => {
      ws.on('ping', () => serverPings++);
      ws.send(Buffer.alloc(FILL));
    }, false);
    let client: WebSocket | undefined;
    try {
      let socket: net.Socket;
      ({ ws: client, socket } = await through(backend.proxyPort, portOf(server), '/flood'));
      client.on('error', () => {});
      socket.pause();
      expect(await pingSteadily(client, 45_000)).toMatchObject({ cut: true });
      // Its pings were passed on until then.
      expect(serverPings).toBeGreaterThan(0);
      await echoStillWorks();
    } finally {
      // Still paused, it never sees the cut.
      client?.terminate();
      for (const ws of server.clients) ws.terminate();
      server.close();
    }
  }, 90_000);

  it('leaves a client that pings a lot but reads alone, and passes its pings on', async () => {
    let serverPings = 0;
    const server = await serve((ws) => {
      ws.on('ping', () => serverPings++);
      ws.on('message', (m) => ws.send(m));
    });
    try {
      const { ws: client } = await through(backend.proxyPort, portOf(server), '/busy');
      client.on('error', () => {});
      let pongs = 0;
      client.on('pong', () => pongs++);
      const result = await pingWhileAnswered(client, 2_000, () => serverPings);
      expect(result).toMatchObject({ cut: false });
      // More than ws's 60: had Wirescry's pongs waited unsent, it would have cut at the 61st.
      expect(result.pings).toBeGreaterThan(60);
      // Two pongs for each ping: Wirescry's own, and the server's passed back.
      await expect
        .poll(() => serverPings === result.pings && pongs === 2 * result.pings, { timeout: 10_000 })
        .toBe(true);
      const reply = new Promise<string>((resolve) => client.once('message', (m) => resolve(String(m))));
      client.send('open still');
      expect(await reply).toBe('open still');
      client.close();
    } finally {
      for (const ws of server.clients) ws.terminate();
      server.close();
    }
  }, 60_000);

  it("cuts a client of Wirescry's own API that pings without reading, and the API goes on working", async () => {
    // A 2 MB body to ask for: replies the client doesn't read fill the way to it, so Wirescry's
    // pongs wait behind them from the start, whatever the OS.
    const upstream = http.createServer((_req, res) => res.end(Buffer.alloc(2 * 1024 * 1024, 0x61)));
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const helper = await apiClient(backend.apiPort);
    await httpViaProxy(
      backend.proxyPort,
      `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}/big`,
    );
    const exchangeId = await helper.completed('/big');
    helper.close();
    upstream.close();

    const hostile = connectApi(backend.apiPort, { token: TOKEN, origin: UI_ORIGIN });
    hostile.on('error', () => {});
    let next: WebSocket | undefined;
    try {
      await opened(hostile);
      socketOf(hostile).pause();
      for (let id = 1; id <= FILL / (2 * 1024 * 1024); id++) {
        hostile.send(JSON.stringify({ id, command: 'getBody', exchangeId, side: 'response' }));
      }
      expect(await pingSteadily(hostile, 45_000)).toMatchObject({ cut: true });

      next = connectApi(backend.apiPort, { token: TOKEN, origin: UI_ORIGIN });
      const hello = new Promise<string>((resolve) => next!.once('message', (m) => resolve(String(m))));
      await opened(next);
      expect(JSON.parse(await hello)).toMatchObject({ type: 'hello' });
    } finally {
      // Still paused, it never sees the cut.
      hostile.terminate();
      next?.terminate();
    }
  }, 90_000);

  it("leaves a client of Wirescry's own API that pings a lot but reads alone", async () => {
    const client = connectApi(backend.apiPort, { token: TOKEN, origin: UI_ORIGIN });
    client.on('error', () => {});
    let pongs = 0;
    client.on('pong', () => pongs++);
    try {
      await opened(client);
      const result = await pingWhileAnswered(client, 2_000);
      expect(result).toMatchObject({ cut: false });
      expect(result.pings).toBeGreaterThan(60);
      await expect.poll(() => pongs >= result.pings, { timeout: 10_000 }).toBe(true);
      expect(client.readyState).toBe(WebSocket.OPEN);
    } finally {
      client.terminate();
    }
  }, 60_000);

  /**
   * A server that pings `count` times, `perTurn` at a time, once the client says go; and reads.
   * Whether the connection stayed open, with what reached each side.
   */
  async function pinging(count: number, perTurn: number, clientPongs: boolean) {
    let pongs = 0;
    let server: WebSocket | undefined;
    const busy = await serve((ws) => {
      server = ws;
      ws.on('pong', () => pongs++);
      // Once the client says go, so its listener is there for every ping.
      ws.once('message', () => {
        let sent = 0;
        const send = () => {
          if (ws.readyState !== WebSocket.OPEN) return;
          for (let i = 0; i < perTurn && sent < count; i++) ws.ping(Buffer.from(String(sent++)));
          if (sent < count) setTimeout(send, 5);
        };
        send();
      });
    });
    let client: WebSocket | undefined;
    try {
      ({ ws: client } = await through(backend.proxyPort, portOf(busy), '/busy', clientPongs));
      client.on('error', () => {});
      let pings = 0;
      client.on('ping', () => pings++);
      let closed = false;
      client.once('close', () => (closed = true));
      client.send('go');
      await expect.poll(() => pings === count || closed, { timeout: 20_000 }).toBe(true);
      // The client's pongs, passed back. (Any pong of Wirescry's own would reach the server
      // before the message below, so `pongs` is final once that arrives.)
      if (clientPongs) await expect.poll(() => pongs >= count || closed, { timeout: 20_000 }).toBe(true);
      let echoed = false;
      if (!closed && server?.readyState === WebSocket.OPEN) {
        const reply = new Promise<string>((resolve) => server!.once('message', (m) => resolve(String(m))));
        client.send('open still');
        echoed = (await reply) === 'open still';
        client.close(1000);
      }
      return { pings, pongs, closed, echoed };
    } finally {
      client?.terminate();
      for (const ws of busy.clients) ws.terminate();
      busy.close();
    }
  }

  it('passes on the pings of a server that pings a lot, and the client’s pongs back', async () => {
    // A burst under ws's limit (which the client would apply), and many more spread over time.
    const runs: Array<[count: number, perTurn: number]> = [
      [50, 50],
      [1_000, 10],
    ];
    for (const [count, perTurn] of runs) {
      const r = await pinging(count, perTurn, true);
      expect(r, `${count} by ${perTurn}`).toMatchObject({ pings: count, closed: false, echoed: true });
      expect(r.pongs, `${count} by ${perTurn}`).toBeGreaterThanOrEqual(count);
    }
  }, 60_000);

  it('answers none of a server’s pings itself, so 1,000 in one read are passed on, not cut', async () => {
    const r = await pinging(1_000, 1_000, false);
    expect(r).toMatchObject({ pings: 1_000, pongs: 0, closed: false, echoed: true });
  }, 60_000);

  it('cuts a client that sends more than 60 pings in one read, even one that reads (ws’s limit)', async () => {
    // They arrive in one read: the 61st comes while 60 pongs wait to be sent. The server sends
    // no pongs, so it can't be the one that cuts.
    const server = await serve(() => {}, false);
    try {
      const { ws: client } = await through(backend.proxyPort, portOf(server), '/burst');
      client.on('error', () => {});
      const closed = new Promise<void>((resolve) => client.once('close', () => resolve()));
      for (let i = 0; i < 1_000; i++) client.ping(Buffer.from(String(i)));
      await closed;
      await echoStillWorks();
    } finally {
      for (const ws of server.clients) ws.terminate();
      server.close();
    }
  }, 60_000);
});
