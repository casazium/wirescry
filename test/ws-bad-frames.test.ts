/**
 * Two holes in ws, fixed in 8.23.2, that a program on the other end of a WebSocket could use
 * against Wirescry:
 *
 * - GHSA-w7p6-25gg-jppr: after a frame it refused, ws went on to read what had already arrived,
 *   and threw where nothing catches it. That stops Wirescry's backend. It takes a compressed
 *   message big enough that the next two chunks arrive while it's being decompressed: a frame that
 *   is refused once its data is read (here a close with a code that doesn't exist; bad UTF-8 won't
 *   do, as Mockttp turns that check off), then some more bytes.
 * - GHSA-rx28-c24h-x234: each fragment of an unfinished message kept the whole chunk it came in,
 *   of which it may be a single byte.
 *
 * On 8.23.1 a server's frames didn't crash it (they have no mask, and the throw was in reading
 * one); both directions are tested all the same.
 *
 * The backend runs in this process, so an error nothing catches comes to this process's handler.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import v8 from 'node:v8';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { TOKEN, UI_ORIGIN } from './helpers';

type Side = 'client' | 'server';

/** A frame, with a mask of zeros (which leaves the data as it is) when it's from a client. */
function frame(side: Side, opcode: number, data: Buffer, { fin = true, compressed = false } = {}): Buffer {
  const mask = side === 'client' ? 0x80 : 0;
  const first = (fin ? 0x80 : 0) | (compressed ? 0x40 : 0) | opcode;
  let head: Buffer;
  if (data.length < 126) {
    head = Buffer.from([first, mask | data.length]);
  } else if (data.length < 65_536) {
    head = Buffer.alloc(4);
    head[0] = first;
    head[1] = mask | 126;
    head.writeUInt16BE(data.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = first;
    head[1] = mask | 127;
    head.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([head, Buffer.alloc(mask ? 4 : 0), data]);
}

const TEXT = 1;
const CONTINUATION = 0;
const CLOSE = 8;
const PONG = 10;

/** Takes a while to decompress: about 10 ms on a fast computer. */
const BIG = 15 * 1024 * 1024;
const bigText = zlib
  .deflateRawSync(Buffer.alloc(BIG, 'a'), { finishFlush: zlib.constants.Z_SYNC_FLUSH })
  .subarray(0, -4);

const closeWith = (code: number) => Buffer.from([code >> 8, code & 0xff]);
const socketOf = (ws: WebSocket) => (ws as unknown as { _socket: net.Socket })._socket;

/** Frees what nothing holds any more, so what's left is what's kept. */
const collectGarbage = (() => {
  v8.setFlagsFromString('--expose-gc');
  return vm.runInNewContext('gc') as () => void;
})();

/**
 * Bytes held in buffers. Not `arrayBuffers`, which Electron's Node always gives as 0; `external`
 * counts them too, in both.
 */
function heldBytes(): number {
  collectGarbage();
  return process.memoryUsage().external;
}

/** heldBytes once what earlier work left behind has gone: the same, near enough, 3 times running. */
async function settledBytes(): Promise<number> {
  let last = heldBytes();
  for (let same = 0, i = 0; same < 3 && i < 100; i++) {
    await sleep(50);
    const now = heldBytes();
    same = Math.abs(now - last) < 1e6 ? same + 1 : 0;
    last = now;
  }
  return last;
}

/** What nothing caught while `run` ran. */
async function uncaughtDuring(run: () => Promise<void>): Promise<unknown[]> {
  const errors: unknown[] = [];
  const before = process.listeners('uncaughtException');
  const record = (error: unknown) => void errors.push(error);
  process.removeAllListeners('uncaughtException');
  process.on('uncaughtException', record);
  try {
    await run();
  } finally {
    process.off('uncaughtException', record);
    for (const listener of before) process.on('uncaughtException', listener);
  }
  return errors;
}

describe('WebSocket frames meant to break Wirescry', () => {
  let dataDir: string;
  let backend: RunningBackend;

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-bad-frames-'));
    backend = await startBackend({ dataDir, token: TOKEN, allowedOrigins: [UI_ORIGIN] });
  });

  afterAll(async () => {
    await backend?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  /**
   * Both ends of a WebSocket through the proxy, and what reaches each from the other. `raw` is
   * the socket under each: bytes written there are that end's frames.
   */
  async function connected(run: (ends: Record<Side, End>) => Promise<void>): Promise<void> {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: true });
    await new Promise((resolve) => wss.once('listening', resolve));
    const serverEnd = new Promise<End>((resolve) => wss.once('connection', (ws) => resolve(endOf(ws))));
    const target = `127.0.0.1:${(wss.address() as net.AddressInfo).port}`;
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: backend.proxyPort,
        method: 'CONNECT',
        path: target,
      });
      req.once('connect', (_res, s) => resolve(s));
      req.once('error', reject);
      req.end();
    });
    const ws = new WebSocket(`ws://${target}/`, { createConnection: () => socket, perMessageDeflate: true });
    const client = endOf(ws);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      expect(ws.extensions).toContain('permessage-deflate');
      await run({ client, server: await serverEnd });
    } finally {
      ws.terminate();
      for (const s of wss.clients) s.terminate();
      wss.close();
    }
  }

  interface End {
    ws: WebSocket;
    raw(): net.Socket;
    messages: string[];
    pongs: number;
    closed?: number;
  }

  function endOf(ws: WebSocket): End {
    const end: End = { ws, raw: () => socketOf(ws), messages: [], pongs: 0 };
    ws.on('error', () => {});
    ws.on('message', (m) => end.messages.push(String(m)));
    ws.on('pong', () => end.pongs++);
    ws.on('close', (code) => (end.closed = code));
    return end;
  }

  async function stillWorks() {
    await connected(async ({ client, server }) => {
      client.ws.send('still here');
      await expect.poll(() => server.messages, { timeout: 10_000 }).toEqual(['still here']);
      server.ws.send('and back');
      await expect.poll(() => client.messages, { timeout: 10_000 }).toEqual(['and back']);
    });
  }

  it('sees the memory buffers hold, here and in Electron (so the tests below can fail)', async () => {
    const before = await settledBytes();
    const held = Array.from({ length: 1_000 }, () => Buffer.allocUnsafeSlow(65_536));
    expect((heldBytes() - before) / 1e6).toBeGreaterThan(60);
    held.length = 0;
    await expect.poll(() => (heldBytes() - before) / 1e6, { timeout: 10_000 }).toBeLessThan(5);
  });

  for (const side of ['client', 'server'] as const) {
    const other = side === 'client' ? 'server' : 'client';

    it(`goes on working after a ${side} sends a bad close, then more, behind a big message`, async () => {
      // How long the decompressing takes varies, so the rest follows at several distances.
      for (const gap of [0, 1, 2, 3, 5, 8, 12, 20]) {
        const uncaught = await uncaughtDuring(() =>
          connected(async (ends) => {
            const raw = ends[side].raw();
            raw.on('error', () => {});
            raw.setNoDelay(true);
            raw.write(frame(side, TEXT, bigText, { compressed: true }));
            await sleep(gap);
            raw.write(frame(side, CLOSE, closeWith(0)));
            await sleep(gap);
            raw.write(Buffer.from('more'));
            // Wirescry ends the connection: the other end hears of it.
            await expect.poll(() => ends[other].closed, { timeout: 20_000 }).toBeDefined();
          }),
        );
        expect(uncaught, `${gap} ms apart`).toEqual([]);
      }
      await stillWorks();
    }, 120_000);

    it(`passes on what a ${side} rightly sends behind a big message`, async () => {
      await connected(async (ends) => {
        const raw = ends[side].raw();
        raw.setNoDelay(true);
        raw.write(frame(side, TEXT, bigText, { compressed: true }));
        for (const text of ['one', 'two']) {
          await sleep(2);
          raw.write(frame(side, TEXT, Buffer.from(text)));
        }
        await expect
          .poll(() => ends[other].messages.map((m) => (m.length === BIG ? 'big' : m)), { timeout: 20_000 })
          .toEqual(['big', 'one', 'two']);
        raw.write(frame(side, CLOSE, closeWith(4321)));
        await expect.poll(() => ends[other].closed, { timeout: 10_000 }).toBe(4321);
      });
    }, 60_000);

    it(`keeps only the data of a ${side}'s fragments, and passes the message on whole`, async () => {
      // Each chunk is one byte of the message and 500 pongs: about 64 KB.
      const CHUNKS = 1_500;
      const pongs = Buffer.concat(Array(500).fill(frame(side, PONG, Buffer.alloc(125))));
      await connected(async (ends) => {
        const raw = ends[side].raw();
        const before = await settledBytes();
        for (let i = 0; i < CHUNKS; i++) {
          const part = frame(side, i === 0 ? TEXT : CONTINUATION, Buffer.from('a'), { fin: false });
          if (!raw.write(Buffer.concat([part, pongs]))) {
            await new Promise((resolve) => raw.once('drain', resolve));
          }
        }
        // Every pong has come out the other side, so Wirescry has read every fragment.
        await expect.poll(() => ends[other].pongs, { timeout: 60_000 }).toBe(CHUNKS * 500);
        // Kept whole, they'd be about 95 MB.
        await expect.poll(() => (heldBytes() - before) / 1e6, { timeout: 10_000 }).toBeLessThan(30);
        raw.write(frame(side, CONTINUATION, Buffer.from('z')));
        await expect
          .poll(() => ends[other].messages, { timeout: 10_000 })
          .toEqual(['a'.repeat(CHUNKS) + 'z']);
      });
    }, 120_000);
  }
});
