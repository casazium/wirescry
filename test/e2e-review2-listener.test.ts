/**
 * Security review 2's fixes to the MCP listener on a real backend (F12, PR #231; F13, PR #232):
 * batches refused before any tool runs, and idle connections that never send a request can't
 * lock an agent out. Raw sockets, one request each, so pooled connections can't hide anything.
 * F12's other half (a client that hangs up still holds its place until its work ends) needs a call
 * held open on purpose, so it stays with test/mcp-limits.test.ts's stand-in backend.
 */
import net from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { startReview2, type Review2 } from './review2-harness';

let w: Review2;
let port: number;
const open: net.Socket[] = [];

beforeAll(async () => {
  w = await startReview2('listener');
  port = Number(new URL(w.mcpStatus.url).port);
  w.reply('/warm', { body: 'warm' });
  await w.send('/warm');
  // The mask worker started, so a tool call answers at once.
  await w.tool('list_exchanges', {});
  // And the window told of it, so counts taken from here on are settled.
  await vi.waitFor(() => expect(calls()).toBe(1), { timeout: 10_000 });
}, 60_000);

afterEach(() => {
  for (const s of open.splice(0)) s.destroy();
});

afterAll(async () => {
  await w?.stop();
});

/** One request on a fresh connection, closed after; its status line, headers and body. */
function request(
  body: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    open.push(socket);
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => (raw += chunk));
    socket.on('error', reject);
    socket.on('close', () => {
      const at = raw.indexOf('\r\n\r\n');
      resolve({
        status: Number(raw.slice(9, 12)),
        head: raw.slice(0, at).toLowerCase(),
        body: raw.slice(at + 4),
      });
    });
    const all: Record<string, string> = {
      host: `127.0.0.1:${port}`,
      authorization: `Bearer ${w.mcpStatus.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      connection: 'close',
      'content-length': String(Buffer.byteLength(body)),
      ...headers,
    };
    socket.write(
      `POST /mcp HTTP/1.1\r\n${Object.entries(all)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('')}\r\n${body}`,
    );
  });
}

const call = (id: number, meta = true) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: {
    name: 'list_exchanges',
    arguments: {},
    ...(meta
      ? {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        }
      : {}),
  },
});
const NEW_ERA = {
  'mcp-protocol-version': '2026-07-28',
  'mcp-method': 'tools/call',
  'mcp-name': 'list_exchanges',
};

/** How many tool calls the window has been told of: the latest MCP status's activity. */
const calls = (): number => {
  const latest = w.api.messages.filter((m) => m.type === 'mcp').at(-1) as
    { status: { activity: unknown[] } } | undefined;
  return latest?.status.activity.length ?? 0;
};

describe('F12: a batch is refused before any tool runs (PR #231)', () => {
  it('refuses a batch of 100 calls, or an empty one, in both protocol versions', async () => {
    const before = calls();
    for (const [headers, meta] of [
      [NEW_ERA, true],
      [{ 'mcp-protocol-version': '2025-11-25' }, false],
    ] as const) {
      for (const batch of [Array.from({ length: 100 }, (_, i) => call(i + 1, meta)), []]) {
        const out = await request(JSON.stringify(batch), headers);
        expect(out.status).toBe(400);
        expect(out.head).toContain('content-type: text/plain; charset=utf-8');
        // The body is sent chunked: its text is inside.
        expect(out.body).toMatch(/Bad request: batches aren.t served\. Send one message per request\./);
      }
    }
    // No tool ran. Each call is told to the window as it's made, in order: once a real call after
    // the batches is told, any call a batch had made would have been told before it.
    const one = await request(JSON.stringify(call(1)), NEW_ERA);
    expect(one.status).toBe(200);
    await vi.waitFor(() => expect(calls()).toBeGreaterThan(before), { timeout: 10_000 });
    expect(calls()).toBe(before + 1);
  });

  it('answers one call, and refuses a batch without the token as unauthorized', async () => {
    const before = calls();
    const one = await request(JSON.stringify(call(1)), NEW_ERA);
    expect(one.status).toBe(200);
    await vi.waitFor(() => expect(calls()).toBe(before + 1), { timeout: 10_000 });
    expect(one.body).toContain('exchanges');
    const anonymous = await request(JSON.stringify([call(1), call(2)]), { ...NEW_ERA, authorization: '' });
    expect(anonymous.status).toBe(401);
  });
});

describe('F13: idle connections can’t lock an agent out (PR #232)', () => {
  /** A connection that never sends a byte; resolves `closed` when the listener closes it. */
  function idle(): { socket: net.Socket; closed: () => boolean } {
    const socket = net.connect(port, '127.0.0.1');
    open.push(socket);
    let closed = false;
    socket.on('error', () => undefined);
    socket.on('close', () => (closed = true));
    return { socket, closed: () => closed };
  }

  /** Opens these one at a time, each taken by the listener before the next, so their order is known. */
  async function inOrder(n: number) {
    const sockets: Array<ReturnType<typeof idle>> = [];
    for (let i = 0; i < n; i++) {
      const s = idle();
      await new Promise((resolve) => s.socket.once('connect', resolve));
      await new Promise((resolve) => setTimeout(resolve, 5));
      sockets.push(s);
    }
    return sockets;
  }

  it('serves an agent past 40 idle connections, closing the oldest to make room', async () => {
    const sockets = await inOrder(40);
    const out = await request(JSON.stringify(call(1)), NEW_ERA);
    expect(out.status).toBe(200);
    // At most 16 wait: the 24 oldest went, then one more for the agent's own connection. The newest
    // 15 are still waiting (well inside the 5 s deadline).
    await vi.waitFor(() => expect(sockets.slice(0, 25).every((s) => s.closed())).toBe(true), {
      timeout: 3_000,
    });
    expect(sockets.slice(25).filter((s) => s.closed())).toHaveLength(0);
  });

  it('serves an agent while 16 connections hold half a request each', async () => {
    const slow = await inOrder(16);
    for (const s of slow) s.socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
    const out = await request(JSON.stringify(call(1)), NEW_ERA);
    expect(out.status).toBe(200);
    await vi.waitFor(() => expect(slow[0]!.closed()).toBe(true), { timeout: 3_000 });
  });

  it('refuses a 17th connection that sent the token, and keeps serving the other 16', async () => {
    // A port of its own, so no connection from earlier (fetch keeps them) counts as one of the 16.
    const moved = await w.api.send<{ url: string; listening: boolean }>({
      command: 'setMcp',
      enabled: true,
      port: await (await import('./helpers')).systemPickedPort(),
    });
    expect(moved.listening).toBe(true);
    port = Number(new URL(moved.url).port);
    /** A request on a connection kept open; resolves its first answer's status line. */
    const trusted = () => {
      const socket = net.connect(port, '127.0.0.1');
      open.push(socket);
      socket.on('error', () => undefined);
      socket.setEncoding('utf8');
      return new Promise<{ socket: net.Socket; first: string }>((resolve) => {
        socket.once('data', (chunk: string) => resolve({ socket, first: chunk }));
        socket.write(
          `GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${w.mcpStatus.token}\r\n\r\n`,
        );
      });
    };
    const kept: Array<{ socket: net.Socket; first: string }> = [];
    for (let i = 0; i < 16; i++) kept.push(await trusted());
    for (const k of kept) expect(k.first).toMatch(/^HTTP\/1\.1 405/);
    const refused = await trusted();
    expect(refused.first).toMatch(/^HTTP\/1\.1 429/);
    expect(refused.first).toContain('Too many connections: close some and try again.');
    // One of the 16 still answers.
    const again = new Promise<string>((resolve) => kept[0]!.socket.once('data', resolve));
    kept[0]!.socket.write(
      `GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${w.mcpStatus.token}\r\n\r\n`,
    );
    expect(await again).toMatch(/^HTTP\/1\.1 405/);
  });

  it('closes a connection that hasn’t finished its request within 5 seconds, and not before', async () => {
    const [slow] = await inOrder(1);
    let said = '';
    slow!.socket.setEncoding('utf8');
    slow!.socket.on('data', (chunk: string) => (said += chunk));
    slow!.socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(slow!.closed()).toBe(false);
    await vi.waitFor(() => expect(slow!.closed()).toBe(true), { timeout: 6_000 });
    expect(said).toMatch(/^HTTP\/1\.1 408/);
  }, 15_000);
});
