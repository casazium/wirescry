/**
 * Security review 2's fixes for the known-values list end to end, each on a backend of its own:
 * traffic filling the list (F4, PR #228), and a known value cut off at the end of a stored body
 * (F8, PRs #226 and #236). Real HTTPS traffic through Wirescry's proxy, read as an agent, a HAR
 * and the window read it.
 */
import https from 'node:https';
import { PassThrough } from 'node:stream';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FULL_NOTE } from '../src/backend/mcp/reader';
import type { ExchangeDetail } from '../src/shared/api';
import { exchangesIn, tunnelThroughProxy } from './helpers';
import { startReview2, type Review2 } from './review2-harness';

// Traffic is sent in hooks: slow runners (Windows) need more than the default.
vi.setConfig({ hookTimeout: 60_000 });

describe('F4: traffic filling the known-values list (PR #228)', () => {
  let w: Review2;
  const S = 'Fk4Wm8Tq2Lp6Zs9Hx3';
  const OWN = 'Gq7Rn1Vb5Yc8Jd2Ke6';
  const TARGET = '{"password":"[redacted]","note":"[redacted]"}';
  let target: string;
  const fill: string[] = [];

  beforeAll(async () => {
    w = await startReview2('known-full');
    w.reply('/f4/target', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: S, note: S }),
    });
    target = await w.send('/f4/target');
  }, 60_000);

  afterAll(async () => {
    await w?.stop();
  });

  /** 16 characters, token-like, so a Cookie value is learned; 700 to a header stays under 16 KB. */
  const junk = (n: number) => 'Jk' + n.toString(36).padStart(6, '0') + 'Qz8Wm3Lp';

  it('says nothing about a full list before it’s full', async () => {
    const window = await w.windowBody(target, 'response');
    expect(window.masked).toMatchObject({ text: TARGET });
    expect(window.masked).not.toHaveProperty('full');
    const body = (await w.tool('get_body', { id: target, side: 'response' })).json!;
    expect(body).toMatchObject({ kind: 'text', text: TARGET });
    expect(body).not.toHaveProperty('note');
    expect((await w.tool('list_exchanges', {})).json).not.toHaveProperty('note');
  });

  it('still hides an exchange’s own secrets once 10,500 values fill the list, and says it’s full', async () => {
    for (let i = 0; i < 15; i++) {
      const cookie = Array.from({ length: 700 }, (_, j) => `a=${junk(700 * i + j)}`).join('; ');
      w.reply(`/f4/fill/${i}`, { body: 'ok' });
      fill.push(await w.send(`/f4/fill/${i}`, { headers: { cookie } }));
    }
    // A body's own named values, and its own exchange's header, are still hidden.
    const window = await w.windowBody(target, 'response');
    expect(window.masked).toMatchObject({ text: TARGET, full: true });
    w.reply('/f4/own', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ echo: OWN }),
    });
    const own = await w.send('/f4/own', { headers: { authorization: `Bearer ${OWN}` } });
    expect((await w.windowBody(own, 'response')).masked).toMatchObject({ text: '{"echo":"[redacted]"}' });
    // An agent is told, by every tool.
    expect((await w.tool('get_body', { id: target, side: 'response' })).json).toMatchObject({
      kind: 'text',
      text: TARGET,
      note: FULL_NOTE,
    });
    expect((await w.tool('get_body', { id: own, side: 'response' })).json).toMatchObject({
      text: '{"echo":"[redacted]"}',
      note: FULL_NOTE,
    });
    expect((await w.tool('get_exchange', { id: target })).json).toMatchObject({ note: FULL_NOTE });
    expect((await w.tool('list_exchanges', {})).json).toMatchObject({ note: FULL_NOTE });
    // A HAR of the traffic that filled it says so too.
    const { result, har } = await w.exportHar([...fill, target]);
    expect(result.redaction).toMatchObject({ full: true });
    expect(har.log.entries.at(-1)!.response.content.text).toBe(TARGET);
    expect(JSON.stringify(har).includes(S)).toBe(false);
  }, 60_000);

  it('says nothing once Clear has emptied the list', async () => {
    // Full until now (the test before filled it).
    expect((await w.tool('list_exchanges', {})).json).toMatchObject({ note: FULL_NOTE });
    await w.api.send({ command: 'clear' });
    w.reply('/f4/after', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: S }),
    });
    const after = await w.send('/f4/after');
    const window = await w.windowBody(after, 'response');
    expect(window.masked).toMatchObject({ text: '{"password":"[redacted]"}' });
    expect(window.masked).not.toHaveProperty('full');
    expect((await w.tool('get_body', { id: after, side: 'response' })).json).not.toHaveProperty('note');
  });
});

describe('F8: a known value cut off at the end of a stored body (PR #226)', () => {
  let w: Review2;
  // Distinct first 8 characters: a cut tail is matched by how a known value starts.
  const S = 'Ct8Hv3Mw6Xq1Bn5Rz9';
  const Y = 'Uy2Pk7Dg4Lf9Sa3Wc6';

  beforeAll(async () => {
    // Bodies past 17 bytes are stored cut, as a body past the store's limit is.
    w = await startReview2('known-cut', { maxBodySize: 17 });
  }, 60_000);

  afterAll(async () => {
    await w?.stop();
  });

  it('hides the start of a known value where a HAR’s body was cut, and keeps a cut tail nothing names', async () => {
    w.reply('/f8/cut', { body: `note ${S} and more` });
    const cut = await w.send('/f8/cut', { headers: { authorization: `Bearer ${S}` } });
    w.reply('/f8/cut-plain', { body: `note ${Y} and more` });
    const plain = await w.send('/f8/cut-plain');
    const { text, har } = await w.exportHar([cut, plain]);
    expect(har.log.entries[0]!.response.content.text).toBe('note [redacted]');
    expect(text.includes(S.slice(0, 8))).toBe(false);
    expect(har.log.entries[1]!.response.content.text).toBe(`note ${Y.slice(0, 12)}`);
  });
});

describe('F8: a known value cut off where the window and agents stop reading (PR #226)', () => {
  let w: Review2;
  const S = 'Wt5Gn8Qc2Hy7Kv4Pm1';
  // The window and agents read 5 MiB of a body (MAX_BODY_TO_UI): the value starts just before.
  const LIMIT = 5 * 1024 * 1024;
  const filler = 'filler line\n'.repeat(Math.ceil(LIMIT / 12)).slice(0, LIMIT - 17);
  let id: string;

  beforeAll(async () => {
    w = await startReview2('known-ui-cut');
    // The mask worker started first, so the big body's time is masking only.
    w.reply('/warm', { body: 'warm' });
    await w.windowBody(await w.send('/warm'), 'response');
    w.reply('/f8/big', {
      headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' },
      body: zlib.gzipSync(`${filler}note ${S} rest`),
    });
    id = await w.send('/f8/big', { headers: { authorization: `Bearer ${S}` } });
  }, 60_000);

  afterAll(async () => {
    await w?.stop();
  });

  it('hides it in the window and from an agent, and both say the body was cut', async () => {
    const window = await w.windowBody(id, 'response');
    expect(window.truncated).toBe(true);
    const text = window.masked && 'text' in window.masked ? window.masked.text! : '';
    expect(text.endsWith('note [redacted]')).toBe(true);
    expect(text.includes(S.slice(0, 8))).toBe(false);
    const end = (await w.tool('get_body', { id, side: 'response', offset: LIMIT - 200, maxChars: 1000 }))
      .json!;
    expect(end).toMatchObject({ kind: 'text', cut: true });
    expect((end.text as string).endsWith('note [redacted]')).toBe(true);
  }, 120_000);
});

describe('F8: a known value cut off where a connection dropped (PR #236)', () => {
  let w: Review2;
  const S = 'Dr4Pv9Kx2Hm7Tq5Wn8';
  const Y = 'Lb6Zc1Fj8Rs3Gu7Ey2';
  const streams: PassThrough[] = [];

  beforeAll(async () => {
    w = await startReview2('known-dropped');
  }, 60_000);

  afterAll(async () => {
    for (const s of streams) s.destroy();
    await w?.stop();
  });

  /**
   * A response that sends `start` and never ends, read over HTTPS through the proxy by a client that
   * hangs up once it has the start. Its request names `known` (Authorization), if given.
   */
  async function dropped(urlPath: string, start: string, known?: string): Promise<string> {
    const body = new PassThrough();
    streams.push(body);
    body.write(start);
    // Ahead of the harness's route for every path, which can only answer whole.
    await w.upstream.forGet(urlPath).asPriority(2).thenStream(200, body, { 'content-type': 'text/plain' });
    const tunnel = await tunnelThroughProxy(w.backend.proxyPort, `localhost:${w.upstream.port}`);
    await new Promise<void>((resolve, reject) => {
      const req = https.request({
        host: 'localhost',
        port: w.upstream.port,
        path: urlPath,
        headers: known ? { authorization: `Bearer ${known}` } : {},
        createConnection: () => tls.connect({ socket: tunnel, servername: 'localhost', ca: w.ca }),
      });
      req.on('error', () => resolve());
      req.on('response', (res) => {
        if (res.statusCode !== 200) reject(new Error(`${urlPath}: ${res.statusCode}`));
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.end();
    });
    let id: string | undefined;
    await vi.waitFor(
      async () => {
        id = exchangesIn(w.api.messages).find((e) => e.path === urlPath && e.failure)?.id;
        expect(id).toBeDefined();
        const detail = await w.api.send<ExchangeDetail>({ command: 'getExchange', exchangeId: id! });
        expect(detail.responseBody).toMatchObject({ incomplete: true });
      },
      { timeout: 10_000 },
    );
    return id!;
  }

  const windowText = async (id: string) => {
    const masked = (await w.windowBody(id, 'response')).masked;
    return masked && 'text' in masked ? masked.text : undefined;
  };

  it('hides the start of a known value at the end of a body whose connection dropped', async () => {
    const id = await dropped('/f8/dropped', `note ${S.slice(0, 12)}`, S);
    expect(await windowText(id)).toBe('note [redacted]');
    const agent = (await w.tool('get_body', { id, side: 'response' })).json!;
    expect(agent).toMatchObject({ kind: 'text', text: 'note [redacted]' });
    const { text, har } = await w.exportHar([id]);
    expect(har.log.entries[0]!.response.content.text).toBe('note [redacted]');
    expect(text.includes(S.slice(0, 8))).toBe(false);
  });

  it('keeps the same tail when the body ended as it should', async () => {
    w.reply('/f8/whole', { body: `note ${S.slice(0, 12)}` });
    const id = await w.send('/f8/whole', { headers: { authorization: `Bearer ${S}` } });
    expect(await windowText(id)).toBe(`note ${S.slice(0, 12)}`);
    const agent = (await w.tool('get_body', { id, side: 'response' })).json!;
    expect(agent).toMatchObject({ kind: 'text', text: `note ${S.slice(0, 12)}` });
    const { har } = await w.exportHar([id]);
    expect(har.log.entries[0]!.response.content.text).toBe(`note ${S.slice(0, 12)}`);
  });

  it('keeps a dropped body’s tail that starts no known value', async () => {
    const id = await dropped('/f8/dropped-plain', `note ${Y.slice(0, 12)}`);
    expect(await windowText(id)).toBe(`note ${Y.slice(0, 12)}`);
    const agent = (await w.tool('get_body', { id, side: 'response' })).json!;
    expect(agent).toMatchObject({ kind: 'text', text: `note ${Y.slice(0, 12)}` });
    const { har } = await w.exportHar([id]);
    expect(har.log.entries[0]!.response.content.text).toBe(`note ${Y.slice(0, 12)}`);
  });
});
