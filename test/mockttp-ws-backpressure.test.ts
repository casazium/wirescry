/**
 * Wirescry's Mockttp patch part "WebSocket backpressure" (scripts/patch-mockttp.mjs): Mockttp's
 * pipeWebSocket sent every message, ping and pong on as soon as it was read, so a peer that reads
 * slowly, or not at all, made Wirescry hold everything the other sent, without limit. The part
 * stops reading a side while what it sent on and is still waiting to be written counts WS_HIGH or
 * more (each its bytes and WS_OVERHEAD), and reads it again at WS_LOW, or when the other side
 * closes. The part as text, its helper on its own, then the real backend: a sender to a reader
 * that doesn't read is held back, everything still arrives in order, and an ordinary conversation
 * is as before.
 */
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  patchText,
  WS_BACKPRESSURE_HELPER,
  WS_BACKPRESSURE_MARKER,
  WS_EDITS,
  WS_HIGH,
  WS_LOW,
  WS_OVERHEAD,
  WS_TARGET,
} from '../scripts/patch-mockttp.mjs';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { TOKEN, tunnelThroughProxy, UI_ORIGIN } from './helpers';

const require = createRequire(import.meta.url);
const mockttpDir = path.dirname(path.dirname(require.resolve('mockttp')));
const installed = () => readFileSync(path.join(mockttpDir, WS_TARGET), 'utf8');

/** The installed file without this part: its replacements put back, the other parts kept. */
function withoutPart(): string {
  let text = installed();
  for (const edit of WS_EDITS.filter((e) => e.name.startsWith('ws-backpressure')))
    text = text.replace(edit.replace, () => edit.find);
  return text;
}

describe('The WebSocket backpressure part of the Mockttp patch', () => {
  it('is in the installed Mockttp, and applies once', () => {
    expect(installed()).toContain(WS_BACKPRESSURE_MARKER);
    const original = withoutPart();
    expect(original).not.toContain(WS_BACKPRESSURE_MARKER);
    const once = patchText(original, WS_EDITS, WS_TARGET);
    expect(once).toBe(installed());
    expect(patchText(once, WS_EDITS, WS_TARGET)).toBe(once);
  });

  it('puts the helper in whole, before pipeWebSocket', () => {
    const text = installed();
    expect(
      text.slice(text.indexOf(`// ${WS_BACKPRESSURE_MARKER} (`), text.indexOf('function pipeWebSocket(')),
    ).toBe(WS_BACKPRESSURE_HELPER);
  });

  it('refuses a file where a part no longer fits', () => {
    const changed = withoutPart().replace("outSocket.ping(data, undefined, onPipeFailed('ping'))", 'x()');
    expect(() => patchText(changed, WS_EDITS, WS_TARGET)).toThrow(/"ws-backpressure-ping" part/);
  });

  it('counts messages, pings and pongs, each through the same counter', () => {
    const text = installed();
    const pipe = text.slice(text.indexOf('function pipeWebSocket('));
    expect(
      pipe.indexOf('const wirescryCounted = wirescryWebSocketBackpressure(inSocket, outSocket);'),
    ).toBeGreaterThan(0);
    for (const call of [
      "outSocket.send(msg, { binary: isBinary }, wirescryCounted(msg, onPipeFailed('message')))",
      "outSocket.ping(data, undefined, wirescryCounted(data, onPipeFailed('ping')))",
      "outSocket.pong(data, undefined, wirescryCounted(data, onPipeFailed('pong')))",
    ])
      expect(pipe).toContain(call);
    // Nothing is sent on uncounted.
    expect(pipe.slice(0, pipe.indexOf('\n}\n'))).not.toMatch(
      /(\}|undefined), onPipeFailed\('(message|ping|pong)'\)\)/,
    );
  });
});

/** A socket as the helper sees one: pause, resume, and a close event. */
class FakeSocket extends EventEmitter {
  pauses = 0;
  resumes = 0;
  isPaused = false;
  pause(): void {
    this.pauses++;
    this.isPaused = true;
  }
  resume(): void {
    this.resumes++;
    this.isPaused = false;
  }
}

/** The helper as it is in the installed Mockttp (the part's test above checks it is the script's). */
function helper(): {
  size: (data: unknown) => number;
  counter: (
    inSocket: FakeSocket,
    outSocket: FakeSocket,
  ) => (data: unknown, cb: (err?: Error) => void) => (err?: Error) => void;
} {
  const text = installed();
  const code = text.slice(
    text.indexOf(`// ${WS_BACKPRESSURE_MARKER} (`),
    text.indexOf('function pipeWebSocket('),
  );
  const make = new Function(
    'buffer_1',
    `${code}\nreturn { size: wirescryWebSocketSize, counter: wirescryWebSocketBackpressure };`,
  );
  return make(require('buffer'));
}

describe('The part’s counter', () => {
  // Made in each test, so a Mockttp without the part fails these tests, not the whole file.
  const size = (data: unknown) => helper().size(data);
  const counter = (inSocket: FakeSocket, outSocket: FakeSocket) => helper().counter(inSocket, outSocket);
  const noop = () => {};

  it('measures a Buffer, an ArrayBuffer, a string and a list of them, and nothing as 0', () => {
    expect(size(Buffer.alloc(10))).toBe(10);
    expect(size(new ArrayBuffer(7))).toBe(7);
    expect(size('é')).toBe(2);
    expect(size([Buffer.alloc(3), Buffer.alloc(4)])).toBe(7);
    expect(size(undefined)).toBe(0);
    expect(size(null)).toBe(0);
    expect(size(Buffer.alloc(0))).toBe(0);
  });

  it('pauses the side it reads once WS_HIGH waits, and not before', () => {
    const inSocket = new FakeSocket();
    const count = counter(inSocket, new FakeSocket());
    const each = 64 * 1024;
    const fit = Math.ceil(WS_HIGH / (each + WS_OVERHEAD));
    for (let i = 0; i < fit - 1; i++) count(Buffer.alloc(each), noop);
    expect(inSocket.pauses).toBe(0);
    count(Buffer.alloc(each), noop);
    expect(inSocket.pauses).toBe(1);
    // Paused once, however many more wait.
    for (let i = 0; i < 10; i++) count(Buffer.alloc(each), noop);
    expect(inSocket.pauses).toBe(1);
  });

  it('counts an empty message, a ping or a pong for its overhead: a flood of them pauses too', () => {
    const inSocket = new FakeSocket();
    const count = counter(inSocket, new FakeSocket());
    const enough = WS_HIGH / WS_OVERHEAD;
    for (let i = 0; i < enough - 1; i++) count(Buffer.alloc(0), noop);
    expect(inSocket.pauses).toBe(0);
    count(undefined, noop);
    expect(inSocket.pauses).toBe(1);
  });

  it('reads again once what waits is down to WS_LOW, and not before', () => {
    const inSocket = new FakeSocket();
    const count = counter(inSocket, new FakeSocket());
    const each = 64 * 1024;
    const done: Array<(err?: Error) => void> = [];
    // At most enough to reach WS_HIGH, and one more: a counter that never pauses fails, not loops.
    for (let i = 0; i <= WS_HIGH / each && inSocket.pauses === 0; i++)
      done.push(count(Buffer.alloc(each), noop));
    expect(inSocket.pauses).toBe(1);
    const waiting = done.length * (each + WS_OVERHEAD);
    // Written one by one: still paused while more than WS_LOW waits.
    let left = waiting;
    while (left - (each + WS_OVERHEAD) > WS_LOW) {
      done.shift()!();
      left -= each + WS_OVERHEAD;
      expect(inSocket.resumes, `${left} left`).toBe(0);
    }
    done.shift()!();
    expect(inSocket.resumes).toBe(1);
    // The rest written: no second resume.
    for (const cb of done) cb();
    expect(inSocket.resumes).toBe(1);
  });

  it('counts each send once, if its callback runs twice, and passes every call on', () => {
    const inSocket = new FakeSocket();
    const count = counter(inSocket, new FakeSocket());
    const calls: Array<Error | undefined> = [];
    const big = count(Buffer.alloc(WS_HIGH), (err) => calls.push(err));
    expect(inSocket.pauses).toBe(1);
    // A second send that waits: the first's callback twice must not take it off too.
    count(Buffer.alloc(WS_LOW + 1), noop);
    big();
    big(new Error('again'));
    expect(inSocket.resumes).toBe(0);
    expect(calls).toEqual([undefined, new Error('again')]);
  });

  it('counts a failed send as written, so a failure doesn’t leave the side paused', () => {
    const inSocket = new FakeSocket();
    const count = counter(inSocket, new FakeSocket());
    const errors: Array<Error | undefined> = [];
    const cb = count(Buffer.alloc(WS_HIGH), (err) => errors.push(err));
    cb(new Error('closed'));
    expect(inSocket.resumes).toBe(1);
    expect(errors.map((e) => e?.message)).toEqual(['closed']);
  });

  it('reads again when the other side closes, and forgets what waited', () => {
    const inSocket = new FakeSocket();
    const outSocket = new FakeSocket();
    const count = counter(inSocket, outSocket);
    count(Buffer.alloc(WS_HIGH), noop);
    expect(inSocket.pauses).toBe(1);
    outSocket.emit('close');
    expect(inSocket.resumes).toBe(1);
    // Nothing waits now: one more small message doesn't pause.
    count(Buffer.alloc(10), noop);
    expect(inSocket.pauses).toBe(1);
  });

  it('keeps its own flag: doesn’t resume a socket something else paused, or pause one twice', () => {
    const inSocket = new FakeSocket();
    const outSocket = new FakeSocket();
    const count = counter(inSocket, outSocket);
    inSocket.pause();
    const cb = count(Buffer.alloc(10), noop);
    cb();
    outSocket.emit('close');
    expect(inSocket.resumes).toBe(0);
    // Paused by the part, resumed by something else: the part still resumes it once, at WS_LOW.
    const other = new FakeSocket();
    const c2 = counter(other, new FakeSocket());
    const big = c2(Buffer.alloc(WS_HIGH), noop);
    other.resume();
    big();
    expect(other.resumes).toBe(2);
  });

  it('works on one socket both ways, as Mockttp’s echo step pipes it', () => {
    const ws = new FakeSocket();
    const count = counter(ws, ws);
    const cb = count(Buffer.alloc(WS_HIGH), noop);
    expect(ws.pauses).toBe(1);
    cb();
    expect(ws.resumes).toBe(1);
  });
});

describe('WebSockets through Wirescry, a side that doesn’t read', () => {
  let dataDir: string;
  let backend: RunningBackend;
  let server: WebSocketServer;
  let serverPort: number;
  /** What the server does with each connection, by path. */
  const onConnection = new Map<string, (ws: WebSocket) => void>();

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-ws-backpressure-'));
    server = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
    server.on('connection', (ws, req) => onConnection.get(req.url ?? '')?.(ws));
    await new Promise((resolve) => server.once('listening', resolve));
    serverPort = (server.address() as net.AddressInfo).port;
    backend = await startBackend({ dataDir, token: TOKEN, allowedOrigins: [UI_ORIGIN] });
  });

  /** Every client this suite opened: ended after each test, so one that fails leaves nothing held. */
  const opened: WebSocket[] = [];
  afterEach(() => {
    for (const ws of opened.splice(0)) ws.terminate();
    for (const ws of server.clients) ws.terminate();
  });

  afterAll(async () => {
    await backend?.stop();
    for (const ws of server?.clients ?? []) ws.terminate();
    await new Promise((resolve) => server?.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });

  /** A client through a tunnel to the server at `wanted`, its TCP socket given too. */
  async function connect(
    wanted: string,
    options: { deflate?: boolean; port?: number; onMessage?: (data: Buffer, binary: boolean) => void } = {},
  ): Promise<{ ws: WebSocket; socket: net.Socket }> {
    const port = options.port ?? serverPort;
    const socket = await tunnelThroughProxy(backend.proxyPort, `127.0.0.1:${port}`);
    const ws = new WebSocket(`ws://127.0.0.1:${port}${wanted}`, {
      createConnection: () => socket,
      perMessageDeflate: options.deflate ?? false,
    });
    opened.push(ws);
    // Before it opens: messages that come in the same read as the upgrade's reply are given at once.
    if (options.onMessage) ws.on('message', options.onMessage);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    return { ws, socket };
  }

  /** Waits until `value` hasn't changed for `quiet` ms (or `most` ms have passed); gives it. */
  async function settled(value: () => number, quiet = 1_000, most = 20_000): Promise<number> {
    const startedAt = Date.now();
    let last = value();
    let since = Date.now();
    while (Date.now() - since < quiet && Date.now() - startedAt < most) {
      await new Promise((r) => setTimeout(r, 50));
      if (value() !== last) {
        last = value();
        since = Date.now();
      }
    }
    return last;
  }

  /**
   * Sends `count` messages in batches, each once the last is written, as a sender that minds its
   * own buffer does. On Windows a send queued among many is called written once the kernel has it,
   * whether or not the other side reads (probe: 256 MiB queued at once to a client that never
   * read, with no proxy between); a sender that waits for each batch is held back.
   */
  async function sendInBatches(
    ws: WebSocket,
    count: number,
    batch: number,
    make: (i: number) => Buffer,
    onWritten: () => void,
  ): Promise<void> {
    for (let sent = 0; sent < count && ws.readyState === WebSocket.OPEN;) {
      const size = Math.min(batch, count - sent);
      await new Promise<void>((resolve) => {
        let left = size;
        for (let i = 0; i < size; i++)
          ws.send(make(sent + i), { binary: true }, (err) => {
            if (!err) onWritten();
            if (--left === 0) resolve();
          });
      });
      sent += size;
    }
  }

  const MESSAGE = 64 * 1024;
  const COUNT = 1024; // 64 MiB in all.
  const BATCH = 16; // 1 MiB.
  /** A message holding its number, so order and content can be checked. */
  const numbered = (i: number) => {
    const b = Buffer.alloc(MESSAGE, i & 0xff);
    b.writeUInt32BE(i, 0);
    return b;
  };

  it('holds back a server sending to a client that doesn’t read, then delivers all of it in order', async () => {
    let written = 0;
    let serverSide: WebSocket | undefined;
    onConnection.set('/down', (ws) => {
      serverSide = ws;
      void sendInBatches(ws, COUNT, BATCH, numbered, () => written++);
    });
    const got: number[] = [];
    let bad = 0;
    const { ws } = await connect('/down', {
      onMessage: (data) => {
        const n = data.readUInt32BE(0);
        if (data.length !== MESSAGE || data[MESSAGE - 1] !== (n & 0xff)) bad++;
        got.push(n);
      },
    });
    ws.pause();
    // Not reading, the client takes only what the kernel holds; Wirescry holds about WS_HIGH more.
    const stalled = await settled(() => written);
    expect(stalled * MESSAGE).toBeLessThan((COUNT * MESSAGE) / 2);
    expect(got.length).toBeLessThan(COUNT / 2);
    ws.resume();
    await expect.poll(() => got.length, { timeout: 30_000 }).toBe(COUNT);
    expect(got).toEqual(Array.from({ length: COUNT }, (_, i) => i));
    expect(bad).toBe(0);
    expect(written).toBe(COUNT);
    ws.close();
    serverSide?.close();
  }, 60_000);

  it('holds back a client sending to a server that doesn’t read, then delivers all of it in order', async () => {
    const got: number[] = [];
    let serverSocket: net.Socket | undefined;
    onConnection.set('/up', (ws) => {
      serverSocket = (ws as unknown as { _socket: net.Socket })._socket;
      serverSocket.pause();
      ws.on('message', (data: Buffer) => got.push(data.readUInt32BE(0)));
    });
    const { ws } = await connect('/up');
    let written = 0;
    void sendInBatches(ws, COUNT, BATCH, numbered, () => written++);
    const stalled = await settled(() => written);
    expect(stalled * MESSAGE).toBeLessThan((COUNT * MESSAGE) / 2);
    serverSocket!.resume();
    await expect.poll(() => got.length, { timeout: 30_000 }).toBe(COUNT);
    expect(got).toEqual(Array.from({ length: COUNT }, (_, i) => i));
    ws.close();
  }, 60_000);

  it('holds back compressed messages too (permessage-deflate on both sides)', async () => {
    const deflating = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: true });
    await new Promise((resolve) => deflating.once('listening', resolve));
    let written = 0;
    let extensions = '';
    deflating.on('connection', (ws) => {
      extensions = ws.extensions;
      // Random bytes don't compress: what waits is as large as what was sent.
      void sendInBatches(
        ws,
        COUNT,
        BATCH,
        () => randomBytes(MESSAGE),
        () => written++,
      );
    });
    try {
      let count = 0;
      const { ws } = await connect('/deflate', {
        deflate: true,
        port: (deflating.address() as net.AddressInfo).port,
        onMessage: () => count++,
      });
      expect(ws.extensions).toContain('permessage-deflate');
      ws.pause();
      const stalled = await settled(() => written);
      expect(extensions).toContain('permessage-deflate');
      expect(stalled * MESSAGE).toBeLessThan((COUNT * MESSAGE) / 2);
      ws.resume();
      await expect.poll(() => count, { timeout: 30_000 }).toBe(COUNT);
      ws.close();
    } finally {
      for (const c of deflating.clients) c.terminate();
      await new Promise((resolve) => deflating.close(resolve));
    }
  }, 60_000);

  it('holds back a flood of small messages to a client that doesn’t read', async () => {
    // 200,000 of 512 bytes, about 100 MiB: far more than the kernel's buffers on the way hold (a
    // few MiB each), so a sender that isn't held back writes them all. Each counts its bytes and
    // WS_OVERHEAD; that the overhead alone pauses a flood is checked on the counter above.
    const SMALL = 512;
    const MANY = 200_000;
    let written = 0;
    onConnection.set('/small', (ws) => {
      void sendInBatches(
        ws,
        MANY,
        1_000,
        (i) => Buffer.alloc(SMALL, i & 0xff),
        () => written++,
      );
    });
    let count = 0;
    let bad = 0;
    const { ws } = await connect('/small', {
      onMessage: (data) => {
        if (data.length !== SMALL || data[0] !== (count & 0xff)) bad++;
        count++;
      },
    });
    ws.pause();
    const stalled = await settled(() => written);
    expect(stalled).toBeLessThan(MANY / 2);
    ws.resume();
    await expect.poll(() => count, { timeout: 60_000 }).toBe(MANY);
    expect(bad).toBe(0);
    ws.close();
  }, 120_000);

  it('tells the server at once when the client it was held back for is gone', async () => {
    let serverClosed = 0;
    let serverSide: WebSocket | undefined;
    onConnection.set('/gone', (ws) => {
      serverSide = ws;
      ws.on('close', () => serverClosed++);
      for (let i = 0; i < COUNT; i++) ws.send(numbered(i), { binary: true });
    });
    const { ws, socket } = await connect('/gone');
    socket.pause();
    await settled(() => serverSide?.bufferedAmount ?? 0, 500);
    // The client goes away while Wirescry has stopped reading the server: the server hears of it soon.
    const startedAt = Date.now();
    socket.destroy();
    await expect.poll(() => serverClosed, { timeout: 10_000 }).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    ws.terminate();
  }, 60_000);

  it('passes an ordinary conversation on as before: text, binary, empty, pings and pongs, in order', async () => {
    const pings: string[] = [];
    onConnection.set('/chat', (ws) => {
      ws.on('message', (data, binary) => ws.send(data, { binary }));
      ws.on('ping', (data) => pings.push(String(data)));
    });
    const replies: string[] = [];
    let pongs = 0;
    const { ws } = await connect('/chat', {
      onMessage: (data, binary) => replies.push(`${binary ? 'b' : 't'}:${String(data)}`),
    });
    ws.on('pong', () => pongs++);
    for (let i = 0; i < 50; i++) {
      ws.send(`text ${i}`);
      ws.send(Buffer.from(`bin ${i}`), { binary: true });
    }
    ws.send('');
    ws.ping('hello');
    await expect.poll(() => replies.length, { timeout: 10_000 }).toBe(101);
    expect(replies.slice(0, 4)).toEqual(['t:text 0', 'b:bin 0', 't:text 1', 'b:bin 1']);
    expect(replies.at(-1)).toBe('t:');
    // Mockttp's side answers the ping itself, and the server's pong is passed on too.
    await expect.poll(() => pongs, { timeout: 5_000 }).toBe(2);
    expect(pings).toEqual(['hello']);
    ws.close();
  });
});
