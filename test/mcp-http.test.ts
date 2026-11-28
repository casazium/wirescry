/**
 * The MCP server's listener (src/backend/mcp/http.ts): what a request must be before the SDK sees
 * it, and serving both protocol eras. With a stand-in reader.
 */
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  hasToken,
  isOwnHost,
  MAX_BODY,
  MAX_BUSY,
  McpHttpServer,
  type Activity,
} from '../src/backend/mcp/http';
import { Reader, type ReaderBackend } from '../src/backend/mcp/reader';

const TOKEN = 'A'.repeat(42) + 'b';
const OTHER = 'C'.repeat(42) + 'd';

const backend: ReaderBackend = {
  summaries: () => [
    {
      id: 'a',
      method: 'GET',
      protocol: 'https',
      httpVersion: '1.1',
      host: 'h.test',
      path: '/x',
      url: 'https://h.test/x',
      startedAt: 0,
    },
  ],
  detail: () => undefined,
  maskFields: async (fields) => ({ fields: fields.map((f) => f.value), full: false }),
  part: () => ({}),
  body: async () => null,
  stamp: async () => undefined,
  bodySerial: () => undefined,
  wsPage: () => ({ messages: [], dropped: 0, total: 0 }),
  maskMessages: async (_d, page) => page,
  sseRead: async () => null,
  maskEvents: async (_d, view) => view,
  teachMessages: async () => undefined,
  teachEvents: async () => undefined,
  generation: () => 1,
};

const servers: McpHttpServer[] = [];
let calls: Activity[] = [];
async function started(token = TOKEN): Promise<{ server: McpHttpServer; port: number }> {
  calls = [];
  const server = new McpHttpServer({
    reader: new Reader(backend),
    log: () => undefined,
    onCall: (c) => calls.push(c),
  });
  servers.push(server);
  await server.start(0, token);
  return { server, port: server.listening! };
}
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
});

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
};
const listCall = {
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'list_exchanges', arguments: {}, _meta: META },
};
const modern = {
  'mcp-protocol-version': '2026-07-28',
  'mcp-method': 'tools/call',
  'mcp-name': 'list_exchanges',
};

/**
 * A raw HTTP/1.1 request, so Host and Origin can be anything. The answer is read even if the
 * server closes before the whole body is sent (as it does for one too large). `chunked` sends the
 * body without a Content-Length.
 */
function raw(
  port: number,
  lines: string[],
  body = '',
  chunked = false,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    let data = '';
    const socket = net.connect(port, '127.0.0.1', () => {
      const head = [
        ...lines,
        chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${Buffer.byteLength(body)}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      const payload = chunked ? `${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n0\r\n\r\n` : body;
      socket.write(head + payload);
    });
    socket.on('data', (chunk) => (data += chunk.toString('utf8')));
    socket.on('close', () =>
      resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0), text: data }),
    );
    // A reset after the answer came is fine; before it, it's a failure.
    socket.on('error', (error) => (data ? undefined : reject(error)));
  });
}

function post(
  port: number,
  opts: {
    host?: string;
    origin?: string;
    token?: string | null;
    path?: string;
    headers?: Record<string, string>;
    body?: unknown;
    method?: string;
  } = {},
) {
  const body =
    opts.body === undefined
      ? JSON.stringify(listCall)
      : typeof opts.body === 'string'
        ? opts.body
        : JSON.stringify(opts.body);
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...modern,
    ...opts.headers,
  };
  return raw(
    port,
    [
      `${opts.method ?? 'POST'} ${opts.path ?? '/mcp'} HTTP/1.1`,
      `Host: ${opts.host ?? `127.0.0.1:${port}`}`,
      ...(opts.origin !== undefined ? [`Origin: ${opts.origin}`] : []),
      ...(opts.token === null ? [] : [`Authorization: Bearer ${opts.token ?? TOKEN}`]),
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
    ],
    opts.method && opts.method !== 'POST' ? '' : body,
  );
}

describe('hasToken and isOwnHost', () => {
  it('takes the right token only, as a Bearer header', () => {
    expect(hasToken(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(hasToken(`bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(hasToken(`Bearer ${OTHER}`, TOKEN)).toBe(false);
    expect(hasToken(`Bearer ${TOKEN.slice(1)}`, TOKEN)).toBe(false);
    expect(hasToken(TOKEN, TOKEN)).toBe(false);
    expect(hasToken(`Basic ${TOKEN}`, TOKEN)).toBe(false);
    expect(hasToken(`Bearer  ${TOKEN}`, TOKEN)).toBe(false);
    expect(hasToken(undefined, TOKEN)).toBe(false);
    expect(hasToken('Bearer ', '')).toBe(false);
  });

  it('takes only this server’s names, on its port', () => {
    expect(isOwnHost('127.0.0.1:45450', 45450)).toBe(true);
    expect(isOwnHost('LOCALHOST:45450', 45450)).toBe(true);
    expect(isOwnHost('127.0.0.1:45451', 45450)).toBe(false);
    expect(isOwnHost('127.0.0.1', 45450)).toBe(false);
    expect(isOwnHost('evil.test:45450', 45450)).toBe(false);
    expect(isOwnHost('127.0.0.1.evil.test:45450', 45450)).toBe(false);
    expect(isOwnHost('[::1]:45450', 45450)).toBe(false);
    expect(isOwnHost(undefined, 45450)).toBe(false);
  });
});

describe('the listener', () => {
  it('serves a 2026-07-28 client that sends the token', async () => {
    const { port } = await started();
    const res = await post(port);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Captured network traffic follows');
    expect(res.text).toContain('https://h.test/x');
    expect(calls.map((c) => [c.tool, c.ok])).toEqual([['list_exchanges', true]]);
  });

  it('serves a 2025-11-25 client: initialize, then a call', async () => {
    const { port } = await started();
    const init = await post(port, {
      headers: { 'mcp-method': '', 'mcp-name': '', 'mcp-protocol-version': '2025-11-25' },
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'old', version: '1' },
        },
      },
    });
    expect(init.status).toBe(200);
    expect(init.text).toContain('"serverInfo"');
    const call = await post(port, {
      headers: { 'mcp-method': '', 'mcp-name': '', 'mcp-protocol-version': '2025-11-25' },
      body: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_exchanges', arguments: {} },
      },
    });
    expect(call.status).toBe(200);
    expect(call.text).toContain('h.test');
  });

  it('refuses a Host that isn’t this server: DNS rebinding', async () => {
    const { port } = await started();
    for (const host of ['evil.test', `evil.test:${port}`, `127.0.0.1:${port + 1}`, '127.0.0.1']) {
      const res = await post(port, { host });
      expect(res.status, host).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  it('refuses any request from a browser page, even one on this computer', async () => {
    const { port } = await started();
    for (const origin of ['https://evil.test', `http://127.0.0.1:${port}`, 'http://localhost:3000', 'null']) {
      expect((await post(port, { origin })).status, origin).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  it('refuses a request without the right token', async () => {
    const { port } = await started();
    expect((await post(port, { token: null })).status).toBe(401);
    const wrong = await post(port, { token: OTHER });
    expect(wrong.status).toBe(401);
    expect(wrong.text.toLowerCase()).toContain('www-authenticate: bearer');
    expect(calls).toEqual([]);
  });

  it('answers only POST on /mcp', async () => {
    const { port } = await started();
    expect((await post(port, { path: '/' })).status).toBe(404);
    expect((await post(port, { path: '/mcp/x' })).status).toBe(404);
    for (const method of ['GET', 'DELETE', 'OPTIONS', 'PUT']) {
      expect((await post(port, { method })).status, method).toBe(405);
    }
  });

  it('refuses a body over 1 MiB, and a subscription stream', async () => {
    const { port } = await started();
    const big = JSON.stringify({
      ...listCall,
      params: { ...listCall.params, arguments: { query: 'x'.repeat(MAX_BODY) } },
    });
    expect((await post(port, { body: big })).status).toBe(413);
    // Without a Content-Length: read until it's too much, then answered just the same.
    const chunked = await raw(
      port,
      [
        'POST /mcp HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        `Authorization: Bearer ${TOKEN}`,
        'Content-Type: application/json',
      ],
      big,
      true,
    );
    expect(chunked.status).toBe(413);
    const listen = await post(port, {
      headers: { 'mcp-method': 'subscriptions/listen', 'mcp-name': '' },
      body: { jsonrpc: '2.0', id: 3, method: 'subscriptions/listen', params: { _meta: META } },
    });
    expect(listen.status).toBe(404);
    // With a BOM, as the SDK would still read it.
    const bom = await post(port, {
      headers: { 'mcp-method': 'subscriptions/listen', 'mcp-name': '' },
      body:
        '\uFEFF' +
        JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'subscriptions/listen',
          params: { _meta: META, notifications: { toolsListChanged: true } },
        }),
    });
    expect(bom.status).toBe(404);
  });

  it('just closes the connection when a too-large body keeps coming', async () => {
    const { port } = await started();
    const huge = 'x'.repeat(20 * 1024 * 1024);
    const outcome = await post(port, { body: huge }).then(
      (r) => r.status,
      () => 'closed',
    );
    // No answer, or one cut off: never a 200.
    expect([0, 'closed']).toContain(outcome);
  });

  it('tells an agent to slow down past a few calls at once', async () => {
    calls = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: ReaderBackend = {
      ...backend,
      maskFields: async (fields) => (await gate, { fields: fields.map((f) => f.value), full: false }),
    };
    const server = new McpHttpServer({
      reader: new Reader(slow),
      log: () => undefined,
      onCall: () => undefined,
    });
    servers.push(server);
    await server.start(0, TOKEN);
    const port = server.listening!;
    const all = Array.from({ length: MAX_BUSY + 3 }, () => post(port));
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    const statuses = (await Promise.all(all)).map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(MAX_BUSY);
    expect(statuses.filter((s) => s === 429)).toHaveLength(3);
    // Once they're done, it takes more.
    expect((await post(port)).status).toBe(200);
  });

  it('listens on 127.0.0.1 only', async () => {
    const { port } = await started();
    const refused = await new Promise<boolean>((resolve) => {
      const s = net.connect({ port, host: '::1' }, () => {
        s.destroy();
        resolve(false);
      });
      s.on('error', () => resolve(true));
    });
    expect(refused).toBe(true);
  });

  it('stops taking the old token once restarted with a new one, and stops entirely when stopped', async () => {
    const { server, port } = await started();
    expect((await post(port)).status).toBe(200);
    await server.start(port, OTHER);
    expect((await post(port)).status).toBe(401);
    expect((await post(port, { token: OTHER })).status).toBe(200);
    await server.stop();
    expect(server.listening).toBeUndefined();
    await expect(post(port, { token: OTHER })).rejects.toThrow();
  });

  it('fails to start on a port that’s taken, and tries no other', async () => {
    const holder = net.createServer();
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve));
    const port = (holder.address() as net.AddressInfo).port;
    const server = new McpHttpServer({
      reader: new Reader(backend),
      log: () => undefined,
      onCall: () => undefined,
    });
    servers.push(server);
    await expect(server.start(port, TOKEN)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect(server.listening).toBeUndefined();
    holder.close();
  });
});

describe('when serving goes wrong', () => {
  const SECRET = 'Q2xA9fK3' + 'mZ7pL1sW8eR4tY6u';
  type Fetch = (request: Request) => Promise<Response>;

  async function withHandler(fetch: Fetch): Promise<{ port: number; lines: string[] }> {
    const lines: string[] = [];
    const server = new McpHttpServer({
      reader: new Reader(backend),
      log: (l) => lines.push(l),
      onCall: () => undefined,
    });
    servers.push(server);
    await server.start(0, TOKEN);
    (server as unknown as { handler: { fetch: Fetch } }).handler.fetch = fetch;
    return { port: server.listening!, lines };
  }

  it('answers 500 when the SDK throws, and logs why without a secret', async () => {
    const { port, lines } = await withHandler(async () => {
      throw new Error(`bad input: password=${SECRET}`);
    });
    const answer = await post(port);
    expect(answer.status).toBe(500);
    expect(answer.text).toContain('Something went wrong.');
    expect(answer.text).not.toContain(SECRET);
    expect(lines.some((l) => l.startsWith('MCP: bad input'))).toBe(true);
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  it('closes the connection when the answer fails after it started', async () => {
    const { port, lines } = await withHandler(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('stream broke'));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const answer = await post(port).catch(() => ({ status: -1, text: '' }));
    // The answer had started, so it can only be cut off: the client gets a head and no body, or nothing.
    expect(answer.text.split('\r\n\r\n')[1] ?? '').toBe('');
    expect(answer.text).not.toMatch(/\r\n0\r\n/);
    expect(lines).toContain('MCP: stream broke');
  });

  it('sweeps secrets out of every error it logs, Error or not', async () => {
    const lines: string[] = [];
    const server = new McpHttpServer({
      reader: new Reader(backend),
      log: (l) => lines.push(l),
      onCall: () => undefined,
    });
    server.logError(new Error(`parse failed near password=${SECRET}`));
    server.logError(`token=${SECRET}`);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^MCP: parse failed near password=/);
    expect(lines[1]).toMatch(/^MCP: token=/);
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  it('answers 413 for a body over 1 MiB that keeps arriving in pieces', async () => {
    const { port } = await started();
    // Sent in pieces, without a Content-Length: the server reads past the limit and drops the rest.
    const answer = await new Promise<{ status: number }>((resolve, reject) => {
      let data = '';
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          [
            'POST /mcp HTTP/1.1',
            `Host: 127.0.0.1:${port}`,
            `Authorization: Bearer ${TOKEN}`,
            'Content-Type: application/json',
            'Transfer-Encoding: chunked',
            'Connection: close',
            '',
            '',
          ].join('\r\n'),
        );
        const piece = 'x'.repeat(64 * 1024);
        for (let i = 0; i < 40; i++) socket.write(`${piece.length.toString(16)}\r\n${piece}\r\n`);
        socket.write('0\r\n\r\n');
      });
      socket.on('data', (chunk) => (data += chunk.toString('utf8')));
      socket.on('close', () => resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0) }));
      socket.on('error', (error) => (data ? undefined : reject(error)));
    });
    expect(answer.status).toBe(413);
  });

  it('closes a too-large request that stops sending, within a few seconds', { timeout: 15_000 }, async () => {
    const { port } = await started();
    const start = Date.now();
    const closed = await new Promise<{ ms: number; data: string }>((resolve) => {
      let data = '';
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          [
            'POST /mcp HTTP/1.1',
            `Host: 127.0.0.1:${port}`,
            `Authorization: Bearer ${TOKEN}`,
            'Content-Type: application/json',
            `Content-Length: ${MAX_BODY * 2}`,
            '',
            'x'.repeat(1000),
          ].join('\r\n'),
        );
        // ...and then nothing more.
      });
      socket.on('data', (chunk) => (data += chunk.toString('utf8')));
      socket.on('error', () => undefined);
      socket.on('close', () => resolve({ ms: Date.now() - start, data }));
    });
    expect(closed.ms).toBeGreaterThanOrEqual(4_500);
    // Just closed: no answer at all, not even a 413.
    expect(closed.data).toBe('');
  });
});
