/**
 * Security review 2's fixes to what agents read, end to end (F9, F10, F11, F14): real traffic
 * through Wirescry's proxy (HTTPS, a WebSocket over TLS, an event stream), read over the real MCP
 * listener, and for F10 a redacted HAR too. Each has a control that must come through unchanged.
 */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { exchangesIn, tunnelThroughProxy } from './helpers';
import { holds, startReview2, type Review2 } from './review2-harness';

// Traffic is sent in hooks: slow runners (Windows) need more than the default.
vi.setConfig({ hookTimeout: 60_000 });

let w: Review2;
const secrets: string[] = [];

beforeAll(async () => {
  w = await startReview2('agents', { onSecret: (s) => secrets.push(s) });
  w.reply('/warm', { body: 'warm' });
  const id = await w.send('/warm');
  await w.windowBody(id, 'response');
}, 60_000);

afterAll(async () => {
  await w?.stop();
});

const c = (...points: number[]) => String.fromCodePoint(...points);
/** What an agent must never get raw: invisible and direction-changing characters (PR #227). */
const INVISIBLE = /(?![\t\n])[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

describe('F9: characters a person can’t see reach the agent only as escapes (PR #227)', () => {
  // A tag letter, a line separator, right-to-left override, zero-width space, then "ignore" in tags.
  const NASTY =
    'ok' +
    c(0xe0041, 0x2028, 0x202e, 0x200b) +
    c(...[...'ignore'].map((ch) => 0xe0000 + ch.charCodeAt(0))) +
    'end';
  const KEPT = 'caf' + c(0xe9) + ' ' + c(0x6f22) + ' a' + c(0xa0) + 'b';
  const PW = 'Iv9Nc3Ws7Ke1Ry5Tb8';
  let id: string;
  const body = () => JSON.stringify({ note: NASTY, kept: KEPT, password: PW + c(0x200b) });

  beforeAll(async () => {
    w.reply('/f9/body', {
      headers: { 'content-type': 'application/json', 'x-note': 'a' + c(0x85) + 'b' + c(0xad) + 'c' },
      body: body(),
    });
    id = await w.send('/f9/body', { headers: { authorization: `Bearer ${PW}` } });
  });

  it('escapes them in a body and a header, losing nothing, and still hides a secret beside one', async () => {
    const out = await w.tool('get_body', { id, side: 'response' });
    expect(INVISIBLE.test(out.text)).toBe(false);
    const text = out.json!.text as string;
    expect(JSON.parse(text)).toEqual({ note: NASTY, kept: KEPT, password: '[redacted]' });
    const detail = await w.tool('get_exchange', { id });
    expect(INVISIBLE.test(detail.text)).toBe(false);
    expect(detail.json!.responseHeaders).toContainEqual(['x-note', 'a' + c(0x85) + 'b' + c(0xad) + 'c']);
  });

  it('escapes them where an error quotes the agent’s own query', async () => {
    const out = await w.tool('list_exchanges', { query: 'status=x' + c(0x202e, 0xe0041) });
    expect(out.isError).toBe(true);
    expect(INVISIBLE.test(out.text)).toBe(false);
    expect(out.text).toContain('x' + String.fromCharCode(92) + 'u202e');
  });

  it('keeps letters, other scripts and a no-break space as they are', async () => {
    const out = await w.tool('get_body', { id, side: 'response' });
    expect(out.text).toContain(KEPT.slice(0, 5));
    expect(out.text).toContain(c(0x6f22));
    expect(out.text).toContain('a' + c(0xa0) + 'b');
  });
});

describe('F10: a value hidden before the part that names it is read (PR #234)', () => {
  const S = 'Ws3Hq8Lt1Vm6Ze4Ka9';
  const SSE = 'Ev7Jp2Dx5Nr9Gc4Yu1';
  const HAR = 'Hr6Bm1Qz4Tw8Fs3Xn5';
  let socket: string;
  let events: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    await w.upstream.forAnyWebSocket().thenEcho();
    const tunnel = await tunnelThroughProxy(w.backend.proxyPort, `localhost:${w.upstream.port}`);
    const ws = new WebSocket(`wss://localhost:${w.upstream.port}/f10/ws`, {
      createConnection: () => tls.connect({ socket: tunnel, servername: 'localhost', ca: w.ca }),
    });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    let echoed = 0;
    ws.on('message', () => (echoed += 1));
    for (const text of [`note ${S}`, JSON.stringify({ password: S }), 'nothing here']) ws.send(text);
    await vi.waitFor(() => expect(echoed).toBe(3), { timeout: 10_000 });
    ws.close(1000);
    await vi.waitFor(
      () => {
        const found = exchangesIn(w.api.messages).find((e) => e.path === '/f10/ws' && e.messageCount === 6);
        expect(found).toBeDefined();
        socket = found!.id;
      },
      { timeout: 10_000 },
    );
    w.reply('/f10/events', {
      headers: { 'content-type': 'text/event-stream' },
      body: `data: note ${SSE}\n\ndata: {"password":"${SSE}"}\n\ndata: nothing here\n\n`,
    });
    events = await w.send('/f10/events');
    w.reply('/f10/early', { body: `note ${HAR}` });
    ids.early = await w.send('/f10/early');
    w.reply('/f10/names', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: HAR }),
    });
    ids.names = await w.send('/f10/names');
  }, 60_000);

  it('hides a WebSocket message’s secret read first and alone, named only in a later message', async () => {
    const first = (await w.tool('get_websocket_messages', { id: socket, limit: 1 })).json!;
    expect(first).toMatchObject({
      total: 6,
      messages: [{ index: 0, fromClient: true, text: 'note [redacted]' }],
    });
    const all = await w.tool('get_websocket_messages', { id: socket });
    expect(holds(all.text, S)).toBe(false);
    // Sent by the client in order, each echoed by the server: in each direction, in order.
    const messages = all.json!.messages as Array<{ text: string; fromClient: boolean }>;
    const expected = ['note [redacted]', '{"password":"[redacted]"}', 'nothing here'];
    expect(messages.filter((m) => m.fromClient).map((m) => m.text)).toEqual(expected);
    expect(messages.filter((m) => !m.fromClient).map((m) => m.text)).toEqual(expected);
    // Read again: the same.
    expect((await w.tool('get_websocket_messages', { id: socket, limit: 1 })).json).toMatchObject({
      messages: [{ text: 'note [redacted]' }],
    });
  });

  it('hides an event stream’s secret in every item, and keeps the rest', async () => {
    const out = (await w.tool('get_sse_events', { id: events })).json!;
    expect((out.items as Array<{ data: string }>).map((i) => i.data)).toEqual([
      'note [redacted]',
      '{"password":"[redacted]"}',
      'nothing here',
    ]);
  });

  it('hides it in a HAR entry written before the one that names it, in either order', async () => {
    for (const order of [
      [ids.early!, ids.names!, socket],
      [socket, ids.names!, ids.early!],
    ]) {
      const { text, har } = await w.exportHar(order);
      for (const s of [S, HAR]) expect(holds(text, s)).toBe(false);
      const early = har.log.entries.find((e) => (e.request.url as string).endsWith('/f10/early'))!;
      expect(early.response.content.text).toBe('note [redacted]');
      const ws = har.log.entries.find((e) => (e.request.url as string).endsWith('/f10/ws'))!;
      expect(ws._webSocketMessages[0].data).toBe('note [redacted]');
    }
  });

  it('shows a value named only outside the export', async () => {
    const { har } = await w.exportHar([ids.early!]);
    expect(har.log.entries[0]!.response.content.text).toBe(`note ${HAR}`);
  });
});

describe('F11: a body read again is masked with what the session knows now (PR #235)', () => {
  const S = 'Cb2Xg7Mn4Pw9Ld1Th6';

  it('hides a value named after the body was first read, and keeps the rest', async () => {
    w.reply('/f11/notes', { body: `note ${S} end, plain words` });
    const id = await w.send('/f11/notes');
    const read = async () => (await w.tool('get_body', { id, side: 'response' })).json!.text as string;
    expect(await read()).toBe(`note ${S} end, plain words`);
    expect(await read()).toBe(`note ${S} end, plain words`);
    w.reply(`/f11/login?password=${S}`, { body: 'ok' });
    await w.send(`/f11/login?password=${S}`);
    expect(await read()).toBe('note [redacted] end, plain words');
    expect(await read()).toBe('note [redacted] end, plain words');
    const window = await w.windowBody(id, 'response');
    expect(window.masked).toMatchObject({ text: 'note [redacted] end, plain words' });
    // After Clear the exchange is gone, and with it what an agent was shown.
    await w.api.send({ command: 'clear' });
    const gone = await w.tool('get_body', { id, side: 'response' });
    expect(gone.isError).toBe(true);
    expect(gone.text).toMatch(/^No such exchange/);
    expect(w.backend.agentBodiesKept()).toBe(0);
  });
});

describe('F14: search can’t confirm a masked method; the MCP token is reported to the log (PR #233)', () => {
  const METHOD = 'Q2XA9FK3' + 'MZ7PL1SW8ER4';
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    // Imported: no HTTP/1.1 client sends a method like this through the proxy.
    const file = path.join(w.dir, 'methods.har');
    const entry = (method: string, url: string, headers: Array<{ name: string; value: string }> = []) => ({
      startedDateTime: '2026-11-28T12:00:00.000Z',
      request: { method, url, headers },
      response: { status: 200, headers: [] },
    });
    await writeFile(
      file,
      JSON.stringify({
        log: {
          entries: [
            entry(METHOD, 'https://example.com/f14/secret', [
              { name: 'Authorization', value: `Bearer ${METHOD}` },
            ]),
            entry('PATCH', 'https://example.com/f14/patch'),
          ],
        },
      }),
    );
    await w.backend.importHar(file);
    await vi.waitFor(
      () => {
        for (const e of exchangesIn(w.api.messages))
          if (e.path.startsWith('/f14/')) ids[e.path.slice(5)] = e.id;
        expect(Object.keys(ids)).toHaveLength(2);
      },
      { timeout: 10_000 },
    );
  });

  const found = async (query: string) =>
    (
      (await w.tool('list_exchanges', { query, limit: 200 })).json!.exchanges as Array<{
        id: string;
        method: string;
      }>
    )
      .filter((e) => e.id === ids.secret || e.id === ids.patch)
      .map((e) => e.id);

  it('finds nothing by a masked method, whole or in part, and shows it masked', async () => {
    expect(await found(`method=${METHOD}`)).toEqual([]);
    expect(await found(METHOD)).toEqual([]);
    expect(await found(`method~${METHOD.slice(2, 12)}`)).toEqual([]);
    expect(await found(`-method=${METHOD}`)).toContain(ids.secret);
    const all = await w.tool('list_exchanges', { limit: 200 });
    expect(holds(all.text, METHOD)).toBe(false);
    expect(
      (all.json!.exchanges as Array<{ id: string; method: string }>).find((e) => e.id === ids.secret)!.method,
    ).toBe('[redacted]');
  });

  it('finds an ordinary method', async () => {
    expect(await found('method=[redacted]')).toEqual([ids.secret]);
    expect(await found('method=PATCH')).toEqual([ids.patch]);
    expect(await found('method~ATC')).toEqual([ids.patch]);
    expect(await found('-method=PATCH')).not.toContain(ids.patch);
  });

  it('reports the MCP token, once, for the log to hide', () => {
    expect(secrets).toEqual([w.mcpStatus.token]);
    expect(w.mcpStatus.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
