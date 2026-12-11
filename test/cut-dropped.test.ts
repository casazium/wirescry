/**
 * A body whose connection closed part way ends where it was cut, so a known value's start at its
 * end is hidden there, as at the end of a body past a limit (security review 2, F8; PR #226 said
 * so, but only limits counted). Real traffic through the proxy, read by the window, an agent and a
 * redacted HAR. Bodies that end where they should, or whose tail starts no known value, are kept.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { getLocal, type Mockttp } from 'mockttp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import type { BodyContent, ExchangeDetail, ExchangeSummary, McpStatus } from '../src/shared/api';
import {
  apiClient,
  exchangesIn,
  startUpstreamOnPickedPort,
  systemPickedPort,
  TOKEN,
  UI_ORIGIN,
} from './helpers';

// Fake secrets, built at run time so the file itself holds nothing a secret scanner flags. Their
// first 8 characters differ: a cut tail is matched by how a known value starts.
const S = 'Dq4Kx' + '8Vm2Tz6Hn9Lw';
const Y = 'Pg7Ry' + '3Cs5Bj1Fu8Ne';

describe('a body cut short by a closed connection', () => {
  let dir: string;
  let upstream: Mockttp;
  let upstreamStarted = false;
  let backend: RunningBackend;
  let api: Awaited<ReturnType<typeof apiClient>>;
  let mcp: McpStatus;
  const streams: PassThrough[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-cut-dropped-'));
    upstream = getLocal();
    await startUpstreamOnPickedPort(upstream);
    upstreamStarted = true;
    backend = await startBackend({
      dataDir: path.join(dir, 'data'),
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
    });
    api = await apiClient(backend.apiPort);
    mcp = await api.send<McpStatus>({ command: 'setMcp', enabled: true, port: await systemPickedPort() });
  }, 60_000);

  afterAll(async () => {
    for (const s of streams) s.destroy();
    api?.close();
    await backend?.stop();
    if (upstreamStarted) await upstream.stop();
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * A response that sends `start` and never ends, read through the proxy by a client that hangs up
   * once it has the start. Its request names `known` (Authorization), if given.
   */
  async function dropped(urlPath: string, start: string, known?: string): Promise<string> {
    const body = new PassThrough();
    streams.push(body);
    body.write(start);
    await upstream.forGet(urlPath).thenStream(200, body, { 'content-type': 'text/plain' });
    await new Promise<void>((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port: backend.proxyPort,
        path: `http://localhost:${upstream.port}${urlPath}`,
        headers: known ? { authorization: `Bearer ${known}` } : {},
      });
      req.on('error', () => resolve());
      req.on('response', (res) =>
        res.once('data', () => {
          req.destroy();
          resolve();
        }),
      );
      req.end();
    });
    return idOf(urlPath, true);
  }

  /** A response that ends as it should. */
  async function whole(urlPath: string, text: string, known?: string): Promise<string> {
    await upstream.forGet(urlPath).thenReply(200, text, { 'content-type': 'text/plain' });
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: backend.proxyPort,
          path: `http://localhost:${upstream.port}${urlPath}`,
          headers: known ? { authorization: `Bearer ${known}` } : {},
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      );
      req.on('error', reject);
      req.end();
    });
    return idOf(urlPath, false);
  }

  async function idOf(urlPath: string, broken: boolean): Promise<string> {
    let id: string | undefined;
    await vi.waitFor(
      async () => {
        const e = exchangesIn(api.messages).find(
          (x) => x.path === urlPath && x.responseSize !== undefined && (!broken || x.failure),
        );
        expect(e).toBeDefined();
        id = e!.id;
        if (broken) {
          const detail = await api.send<ExchangeDetail>({ command: 'getExchange', exchangeId: id });
          expect(detail.responseBody).toMatchObject({ incomplete: true });
        }
      },
      { timeout: 10_000 },
    );
    return id!;
  }

  const windowText = async (id: string) => {
    const body = await api.send<BodyContent>({
      command: 'getBody',
      exchangeId: id,
      side: 'response',
      mask: true,
    });
    return body.masked && 'text' in body.masked ? body.masked.text : undefined;
  };

  let nextId = 1;
  /** get_body's answer for a response, as an agent gets it. */
  const agentBody = async (id: string) => {
    const res = await fetch(mcp.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mcp.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'get_body',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/call',
        params: {
          name: 'get_body',
          arguments: { id, side: 'response' },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    const json = (await res.json()) as { result: { content: Array<{ text: string }> } };
    const text = json.result.content[0]!.text;
    return JSON.parse(text.slice(text.indexOf('\n') + 1)) as { text?: string; cut?: boolean };
  };
  const agentText = async (id: string) => (await agentBody(id)).text;

  const harText = async (ids: string[]) => {
    const file = path.join(dir, `export-${nextId++}.har`);
    await backend.exportHar(file, ids, { redact: true });
    const text = await readFile(file, 'utf8');
    const entries = (
      JSON.parse(text) as { log: { entries: Array<{ response: { content: { text?: string } } }> } }
    ).log.entries;
    return { text, bodies: entries.map((e) => e.response.content.text) };
  };

  it('hides a known value’s start at its end, in the window, from an agent and in a HAR', async () => {
    const id = await dropped('/dropped', `note ${S.slice(0, 12)}`, S);
    expect(await windowText(id)).toBe('note [redacted]');
    // The agent is told it's cut.
    expect(await agentBody(id)).toMatchObject({ text: 'note [redacted]', cut: true });
    const { text, bodies } = await harText([id]);
    expect(bodies[0]).toBe('note [redacted]');
    expect(text.includes(S.slice(0, 8))).toBe(false);
  });

  it('reads JSON lines cut short line by line, hiding what each names', async () => {
    const T = 'Zr5Nx' + '1Kq7Wb3Hm9';
    const body = new PassThrough();
    streams.push(body);
    body.write(`{"a":1}\n{"session":{"id":"${T}"}}\n{"note":"plain words","more":"`);
    await upstream.forGet('/lines').thenStream(200, body, { 'content-type': 'application/json' });
    await new Promise<void>((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port: backend.proxyPort,
        path: `http://localhost:${upstream.port}/lines`,
      });
      req.on('error', () => resolve());
      req.on('response', (res) =>
        res.once('data', () => {
          req.destroy();
          resolve();
        }),
      );
      req.end();
    });
    const id = await idOf('/lines', true);
    const expected = '{"a":1}\n{"session":{"id":"[redacted]"}}\n{"note":"plain words","more":"';
    expect(await windowText(id)).toBe(expected);
    expect(await agentText(id)).toBe(expected);
    expect((await harText([id])).bodies[0]).toBe(expected);
  });

  it('hides it where the server broke off part way', async () => {
    const server = net.createServer((socket) => {
      socket.once('data', () => {
        socket.write(
          `HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 100\r\n\r\nnote ${S.slice(0, 12)}`,
        );
        setTimeout(() => socket.destroy(), 100);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      await new Promise<void>((resolve) => {
        const req = http.request({
          host: '127.0.0.1',
          port: backend.proxyPort,
          path: `http://localhost:${port}/broke-off`,
          headers: { authorization: `Bearer ${S}` },
        });
        req.on('error', () => resolve());
        req.on('response', (res) => {
          res.resume();
          res.on('error', () => resolve());
          res.on('close', () => resolve());
        });
        req.end();
      });
      const id = await idOf('/broke-off', true);
      expect(await windowText(id)).toBe('note [redacted]');
      expect(await agentBody(id)).toMatchObject({ text: 'note [redacted]', cut: true });
      expect((await harText([id])).bodies[0]).toBe('note [redacted]');
    } finally {
      server.close();
    }
  });

  it('keeps a cut tail that starts no known value', async () => {
    const id = await dropped('/dropped-plain', `note ${Y.slice(0, 12)}`, S);
    expect(await windowText(id)).toBe(`note ${Y.slice(0, 12)}`);
    // Kept, but still cut.
    expect(await agentBody(id)).toMatchObject({ text: `note ${Y.slice(0, 12)}`, cut: true });
    expect((await harText([id])).bodies[0]).toBe(`note ${Y.slice(0, 12)}`);
  });

  it('keeps a dropped body cut when its HAR is imported again, and not one with the mark taken out', async () => {
    const id = await dropped('/dropped-again', `note ${S.slice(0, 12)}`, S);
    const file = path.join(dir, 'dropped-again.har');
    await backend.exportHar(file, [id], { redact: false });
    const har = JSON.parse(await readFile(file, 'utf8')) as {
      log: { entries: Array<Record<string, unknown>> };
    };
    expect(har.log.entries[0]!._wirescryCut).toEqual({ response: true });
    // Its own file, and the same file without the mark (as from another tool).
    const unmarked = path.join(dir, 'dropped-again-unmarked.har');
    delete har.log.entries[0]!._wirescryCut;
    delete har.log.entries[0]!._wirescryFailure;
    await writeFile(unmarked, JSON.stringify(har));
    const before = new Set(
      exchangesIn(api.messages)
        .filter((e) => e.imported)
        .map((e) => e.id),
    );
    const importedFrom = async (f: string) => {
      await backend.importHar(f);
      let found: string | undefined;
      await vi.waitFor(() => {
        found = exchangesIn(api.messages).find((e) => e.imported && !before.has(e.id))?.id;
        expect(found).toBeDefined();
      });
      before.add(found!);
      return found!;
    };
    const again = await importedFrom(file);
    expect(await windowText(again)).toBe('note [redacted]');
    expect(await agentText(again)).toBe('note [redacted]');
    // And exported again, redacted.
    expect((await harText([again])).bodies[0]).toBe('note [redacted]');
    const plain = await importedFrom(unmarked);
    expect(await windowText(plain)).toBe(`note ${S.slice(0, 12)}`);
  });

  it('reads a request body an imported file says was cut as cut', async () => {
    const file = path.join(dir, 'request-cut.har');
    const har = (mark: boolean) => ({
      log: {
        version: '1.2',
        entries: [
          {
            startedDateTime: '2026-11-28T00:00:00.000Z',
            time: 1,
            request: {
              method: 'POST',
              url: `https://example.com/sent-cut-${mark}`,
              httpVersion: 'HTTP/1.1',
              headers: [{ name: 'authorization', value: `Bearer ${S}` }],
              postData: { mimeType: 'text/plain', text: `note ${S.slice(0, 12)}` },
            },
            response: {
              status: 200,
              statusText: 'OK',
              httpVersion: 'HTTP/1.1',
              headers: [],
              content: { size: 0, mimeType: '' },
            },
            timings: { send: 0, wait: 0, receive: 0 },
            ...(mark ? { _wirescryCut: { request: true } } : {}),
          },
        ],
      },
    });
    for (const mark of [true, false]) {
      await writeFile(file, JSON.stringify(har(mark)));
      await backend.importHar(file);
      let id: string | undefined;
      await vi.waitFor(() => {
        id = exchangesIn(api.messages).find((e) => e.imported && e.path === `/sent-cut-${mark}`)?.id;
        expect(id).toBeDefined();
      });
      const body = await api.send<BodyContent>({
        command: 'getBody',
        exchangeId: id!,
        side: 'request',
        mask: true,
      });
      const text = body.masked && 'text' in body.masked ? body.masked.text : undefined;
      expect(text).toBe(mark ? 'note [redacted]' : `note ${S.slice(0, 12)}`);
    }
  });

  it('keeps a known value’s start at the end of a body that ended as it should', async () => {
    const id = await whole('/whole', `note ${S.slice(0, 12)}`, S);
    expect(await windowText(id)).toBe(`note ${S.slice(0, 12)}`);
    const agent = await agentBody(id);
    expect(agent.text).toBe(`note ${S.slice(0, 12)}`);
    expect(agent).not.toHaveProperty('cut');
    expect((await harText([id])).bodies[0]).toBe(`note ${S.slice(0, 12)}`);
  });
});

describe('a body kept only in part', () => {
  let dir: string;
  let upstream: Mockttp;
  let upstreamStarted = false;
  let backend: RunningBackend;
  let api: Awaited<ReturnType<typeof apiClient>>;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-cut-kept-'));
    upstream = getLocal();
    await startUpstreamOnPickedPort(upstream);
    upstreamStarted = true;
    // Bodies past 17 bytes are stored cut, as one past the store's limit is.
    backend = await startBackend({
      dataDir: path.join(dir, 'data'),
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      maxBodySize: 17,
    });
    api = await apiClient(backend.apiPort);
  }, 60_000);

  afterAll(async () => {
    api?.close();
    await backend?.stop();
    if (upstreamStarted) await upstream.stop();
    await rm(dir, { recursive: true, force: true });
  });

  async function shown(urlPath: string, text: string): Promise<string | undefined> {
    await upstream.forGet(urlPath).thenReply(200, text, { 'content-type': 'text/plain' });
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: backend.proxyPort,
          path: `http://localhost:${upstream.port}${urlPath}`,
          headers: { authorization: `Bearer ${S}` },
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      );
      req.on('error', reject);
      req.end();
    });
    let id: string | undefined;
    await vi.waitFor(
      () => {
        id = exchangesIn(api.messages).find((x) => x.path === urlPath && x.responseSize !== undefined)?.id;
        expect(id).toBeDefined();
      },
      { timeout: 10_000 },
    );
    const body = await api.send<BodyContent>({
      command: 'getBody',
      exchangeId: id!,
      side: 'response',
      mask: true,
    });
    return body.masked && 'text' in body.masked ? body.masked.text : undefined;
  }

  it('hides a known value’s start where the stored part ends, in the window', async () => {
    expect(await shown('/kept-part', `note ${S} and more`)).toBe('note [redacted]');
  });

  it('hides it at the end of a request body kept only in part, in the window', async () => {
    await upstream.forPost('/sent-part').thenReply(200, 'ok');
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: backend.proxyPort,
          method: 'POST',
          path: `http://localhost:${upstream.port}/sent-part`,
          headers: { authorization: `Bearer ${S}`, 'content-type': 'text/plain' },
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      );
      req.on('error', reject);
      req.end(`note ${S} and more`);
    });
    let id: string | undefined;
    await vi.waitFor(
      () => {
        id = exchangesIn(api.messages).find(
          (x) => x.path === '/sent-part' && x.responseSize !== undefined,
        )?.id;
        expect(id).toBeDefined();
      },
      { timeout: 10_000 },
    );
    const body = await api.send<BodyContent>({
      command: 'getBody',
      exchangeId: id!,
      side: 'request',
      mask: true,
    });
    expect(body.masked).toMatchObject({ text: 'note [redacted]' });
  });

  it('keeps a stored part whose end starts no known value', async () => {
    expect(await shown('/kept-plain', `note ${Y} and more`)).toBe(`note ${Y.slice(0, 12)}`);
  });
});

describe('a request body cut short, learned before its response is masked', () => {
  // A request body's values are learned before its response is masked, so a response echoing them
  // has them hidden. A body cut short is read as cut there too: a character cut in half at its end
  // is left off, rather than the whole body being unreadable.
  const P = 'Rk5Wd' + '2Xn8Gb4Js7';
  // Text that starts like JSON, of a type that isn't text: read as JSON if it decodes.
  const HEAD = `{"password":"${P}","note":"`;
  let dir: string;
  let upstream: Mockttp;
  let upstreamStarted = false;
  let backend: RunningBackend;
  let api: Awaited<ReturnType<typeof apiClient>>;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-cut-learn-'));
    upstream = getLocal();
    await startUpstreamOnPickedPort(upstream);
    upstreamStarted = true;
    // Kept to the value and the first byte of a two-byte character after it.
    backend = await startBackend({
      dataDir: path.join(dir, 'data'),
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      maxBodySize: Buffer.byteLength(HEAD) + 1,
    });
    api = await apiClient(backend.apiPort);
  }, 60_000);

  afterAll(async () => {
    api?.close();
    await backend?.stop();
    if (upstreamStarted) await upstream.stop();
    await rm(dir, { recursive: true, force: true });
  });

  /** The response, as the window shows it, to a POST of `body` answered with `reply`. */
  async function echoed(
    urlPath: string,
    body: string | Buffer,
    contentType: string,
    reply = `you sent ${P}`,
    resetsAllowed = 1,
  ): Promise<string | undefined> {
    await upstream.forPost(urlPath).thenReply(200, reply, { 'content-type': 'text/plain' });
    let id: string | undefined;
    // A connection on to the upstream server can be reset as it's reused (a timing race in this
    // setup, seen on a loaded CI runner): sent again after a reset, up to `resetsAllowed` times, then
    // any failure is reported as itself.
    for (let attempt = 1; id === undefined; attempt++) {
      const before = new Set(exchangesIn(api.messages).map((x) => x.id));
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: backend.proxyPort,
            method: 'POST',
            path: `http://localhost:${upstream.port}${urlPath}`,
            headers: { 'content-type': contentType },
            // A connection of its own, never one kept from an earlier request.
            agent: false,
          },
          (res) => {
            res.resume();
            res.on('end', resolve);
          },
        );
        req.on('error', reject);
        req.end(body);
      });
      let done: ExchangeSummary | undefined;
      await vi.waitFor(
        () => {
          done = exchangesIn(api.messages).find(
            (x) =>
              !before.has(x.id) &&
              x.path === urlPath &&
              (x.responseSize !== undefined || x.failure !== undefined),
          );
          // On a timeout, says what the window had for this path.
          expect(
            done,
            `${urlPath}: ${JSON.stringify(exchangesIn(api.messages).filter((x) => x.path === urlPath))}`,
          ).toBeDefined();
        },
        { timeout: 10_000 },
      );
      const failure = done!.failure;
      if (!failure) id = done!.id;
      else if (attempt > resetsAllowed || failure.kind !== 'reset') {
        throw new Error(`${urlPath} failed: ${failure.code}, ${failure.message}`);
      }
    }
    const shown = await api.send<BodyContent>({
      command: 'getBody',
      exchangeId: id!,
      side: 'response',
      mask: true,
    });
    lastId = id!;
    return shown.masked && 'text' in shown.masked ? shown.masked.text : undefined;
  }

  let lastId = '';
  let exports = 0;
  /** The last exchange in a redacted HAR: its request body's bytes and its response's text. */
  async function exported(): Promise<{ request: Buffer; response: string }> {
    const file = path.join(dir, `export-${exports++}.har`);
    await backend.exportHar(file, [lastId], { redact: true });
    const entry = (
      JSON.parse(await readFile(file, 'utf8')) as {
        log: {
          entries: Array<{
            request: { postData?: { text: string; _encoding?: string } };
            response: { content: { text?: string; encoding?: string } };
          }>;
        };
      }
    ).log.entries[0]!;
    const post = entry.request.postData!;
    const bytes = (text: string | undefined, encoding: string | undefined) =>
      Buffer.from(text ?? '', encoding === 'base64' ? 'base64' : 'utf8');
    return {
      request: bytes(post.text, post._encoding),
      response: bytes(entry.response.content.text, entry.response.content.encoding).toString('utf8'),
    };
  }

  it('learns a value from a request body kept whole (the control)', async () => {
    expect(await echoed('/learn-whole', `{"password":"${P}"}`, 'application/x-custom')).toBe(
      'you sent [redacted]',
    );
  });

  it('learns it from a request body kept only in part, cut inside a character', async () => {
    expect(await echoed('/learn-cut', `${HEAD}\u00e9 and more"}`, 'application/x-custom')).toBe(
      'you sent [redacted]',
    );
    // And in a redacted HAR, where the request body is written as base64 (it isn't whole UTF-8).
    const har = await exported();
    expect(har.response).toBe('you sent [redacted]');
    expect(har.request.includes(P)).toBe(false);
    expect(har.request.toString('latin1').startsWith('{"password":"[redacted]"')).toBe(true);
  });

  it('learns a value with a character past ASCII, from a JSON body kept only in part', async () => {
    // As many bytes as P, so the cut falls in the same place.
    const value = 'Mx4Tp\u00e47Hc2Wn9L';
    expect(Buffer.byteLength(value)).toBe(Buffer.byteLength(P));
    expect(
      await echoed(
        '/learn-json',
        `{"password":"${value}","note":"\u00e9 and more"}`,
        'application/json',
        `you sent ${value}`,
      ),
    ).toBe('you sent [redacted]');
    // A HAR reads it as UTF-8 too, not as Latin-1.
    const har = await exported();
    expect(har.response).toBe('you sent [redacted]');
    expect(har.request.includes(Buffer.from(value))).toBe(false);
  });

  // A known limit, not a choice: a whole body that isn't UTF-8 is hidden whole when masked itself,
  // and nothing in it is learned. Pinned so only a body cut short drops a broken end.
  it('learns nothing from a whole request body ending in half a character', async () => {
    // Kept whole (the limit is one byte past the value), so not cut: its broken end isn't left off.
    const whole = Buffer.concat([Buffer.from(`{"password":"${P}"}`), Buffer.from([0xc3])]);
    expect(whole.length).toBeLessThanOrEqual(Buffer.byteLength(HEAD) + 1);
    expect(await echoed('/learn-broken', whole, 'application/x-custom')).toBe(`you sent ${P}`);
  });

  it('doesn’t learn a value cut off at a request body’s end', async () => {
    const other = 'Hm3Qv' + '9Tc1Ly6Bd2';
    // Kept to the first 10 characters of the value.
    const body = `{"note":"${'x'.repeat(20)}${other}"}`;
    expect(body.slice(0, Buffer.byteLength(HEAD) + 1).endsWith(other.slice(0, 10))).toBe(true);
    expect(await echoed('/learn-part', body, 'application/x-custom', `you sent ${other}`)).toBe(
      `you sent ${other}`,
    );
    expect((await exported()).response).toBe(`you sent ${other}`);
  });

  it('sends a request again once when the connection on to the server is reset', async () => {
    // First, a reset (Mockttp takes rules in order; this one only once), then echoed's own reply.
    await upstream.forPost('/reset-once').once().thenResetConnection();
    const whole = `{"password":"${P}"}`;
    // This reset and, on a loaded runner, the race's own (both seen once on macOS CI).
    expect(await echoed('/reset-once', whole, 'application/x-custom', undefined, 2)).toBe(
      'you sent [redacted]',
    );
  });

  it('reports a second reset as the failure it is, rather than wait for a response', async () => {
    await upstream.forPost('/reset-twice').twice().thenResetConnection();
    await expect(echoed('/reset-twice', '{"note":"x"}', 'application/x-custom')).rejects.toThrow(
      /\/reset-twice failed: ECONNRESET/,
    );
  });

  it('shows a value no request body held', async () => {
    const other = 'Wc8Nz' + '1Pf5Kq3Dv7';
    expect(
      await echoed('/learn-none', '{"note":"nothing"}', 'application/x-custom', `you sent ${other}`),
    ).toBe(`you sent ${other}`);
  });
});
