/**
 * A URL with a user name or password (`user:password@`) in an ordinary row: taken out of the URL
 * shown, since Wirescry sends the server only the path, with the detail saying what was there
 * (src/shared/failure.ts urlUserInfo, src/backend/proxy.ts). And a Host header holding them, as
 * Python's urllib sends it, is masked as a URL's authority is (src/shared/redact.ts).
 */
import net from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getLocal, type Mockttp } from 'mockttp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import type { ExchangeDetail } from '../src/shared/api';
import { urlUserInfo } from '../src/shared/failure';
import { redactHeader, redactHeaders } from '../src/shared/redact';
import { KnownValues } from '../src/shared/redact-body';
import { apiClient, exchangesIn, TOKEN, UI_ORIGIN, startUpstreamOnPickedPort } from './helpers';

describe('urlUserInfo', () => {
  it.each([
    ['http://alice:s3cret@a.test/p?q=1', 'http://a.test/p?q=1', 'both'],
    ['http://alice@a.test/p', 'http://a.test/p', 'user'],
    ['http://:s3cret@a.test/p', 'http://a.test/p', 'password'],
    // A colon with nothing after it is no password.
    ['http://alice:@a.test/p', 'http://a.test/p', 'user'],
    ['https://al%40ice:s3%3Acret@a.test:8443/', 'https://a.test:8443/', 'both'],
    ['ws://u:p@[::1]:8080/socket', 'ws://[::1]:8080/socket', 'both'],
    // The last @ ends them, as a URL parser reads it.
    ['http://a@b:c@a.test/', 'http://a.test/', 'both'],
    ['http://alice:s3cret@a.test', 'http://a.test', 'both'],
  ] as const)('takes them out of %s', (given, shown, userInfo) => {
    expect(urlUserInfo(given)).toEqual({ url: shown, userInfo });
  });

  it('ends them at a backslash, as a URL parser does: an @ after one is in the path', () => {
    expect(urlUserInfo('http://h.test\\a@b.test/c')).toEqual({ url: 'http://h.test\\a@b.test/c' });
    expect(urlUserInfo('http://u:p@h.test\\a@b.test/c')).toEqual({
      url: 'http://h.test\\a@b.test/c',
      userInfo: 'both',
    });
  });

  it('says nothing of an @ with nothing before it, but takes the @ out', () => {
    expect(urlUserInfo('http://@a.test/p')).toEqual({ url: 'http://a.test/p' });
  });

  it.each([
    'http://a.test/p',
    // An @ after the host is in the path, query or fragment, not the authority.
    'http://a.test/users/@me',
    'http://a.test/p?to=bob@b.test',
    'http://a.test/#x@y',
    'http://a.test:8080/a@b',
  ])('leaves %s as it is', (url) => {
    expect(urlUserInfo(url)).toEqual({ url });
  });
});

describe('a Host header with a user name and password', () => {
  it.each(['Host', 'host', ':authority'])('%s: masks the password, as in a URL', (name) => {
    const { value, records } = redactHeader(name, 'alice:s3cret@a.test:8080');
    expect(value).toBe('alice:[redacted]@a.test:8080');
    expect(records).toEqual([{ kind: 'URL password', count: 1 }]);
  });

  it('masks a user name that looks like a token, and learns the password', () => {
    const token = `ghp_${'a1'.repeat(18)}`;
    expect(redactHeader('Host', `${token}@a.test`).value).toBe('[redacted]@a.test');
    const known = new KnownValues();
    redactHeaders([['Host', 'alice:Zq7mWv2Rk9Tx@a.test']], known);
    expect(known.has('Zq7mWv2Rk9Tx')).toBe(true);
  });

  it('still masks a token anywhere in it, as before', () => {
    const token = `ghp_${'c3'.repeat(18)}`;
    expect(redactHeader('Host', `alice:pw@${token}.a.test`)).toEqual({
      value: 'alice:[redacted]@[redacted]',
      records: [
        { kind: 'URL password', count: 1 },
        { kind: 'GitHub token', count: 1 },
      ],
    });
  });

  it.each(['a.test', 'a.test:8080', '[::1]:8080', 'alice@a.test'])('leaves %s as it is', (host) => {
    expect(redactHeader('Host', host)).toEqual({ value: host, records: [] });
  });
});

describe('a URL with a user name and password through the proxy', () => {
  let dir: string;
  let upstream: Mockttp;
  let backend: RunningBackend;
  let api: Awaited<ReturnType<typeof apiClient>>;
  const seen: Array<{ path: string; authorization?: string; host?: string }> = [];

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-user-info-'));
    upstream = getLocal();
    await startUpstreamOnPickedPort(upstream);
    await upstream.forAnyWebSocket().thenEcho();
    await upstream.forAnyRequest().thenCallback((r) => {
      const { authorization, host } = r.headers;
      seen.push({
        path: r.path,
        ...(authorization === undefined ? {} : { authorization: String(authorization) }),
        ...(host === undefined ? {} : { host: String(host) }),
      });
      return { statusCode: 200, body: 'ok' };
    });
    backend = await startBackend({ dataDir: dir, token: TOKEN, allowedOrigins: [UI_ORIGIN] });
    api = await apiClient(backend.apiPort);
  });

  afterAll(async () => {
    api?.close();
    await backend?.stop();
    await upstream?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  /** Sends a request's head as given, and gives its answer's first line. */
  const raw = (head: string) =>
    new Promise<string>((resolve) => {
      const socket = net.connect(backend.proxyPort, '127.0.0.1', () => socket.write(`${head}\r\n\r\n`));
      let got = '';
      socket.on('data', (d) => {
        got += d.toString('latin1');
        if (got.includes('\r\n')) {
          resolve(got.split('\r\n')[0] ?? '');
          socket.destroy();
        }
      });
      socket.on('error', () => resolve('error'));
    });

  /** The row for this path, once it's there, and its detail. */
  async function row(pathName: string) {
    const summary = await vi.waitFor(() => {
      const found = exchangesIn(api.messages).find((x) => x.path === pathName);
      expect(found).toBeDefined();
      return found!;
    });
    const detail = await api.send<ExchangeDetail>({ command: 'getExchange', exchangeId: summary.id });
    return { summary, detail };
  }

  it('shows the URL as sent, says what the client put there, and sends neither on (Java’s form)', async () => {
    const up = `localhost:${upstream.port}`;
    expect(await raw(`GET http://alice:s3cret@${up}/java HTTP/1.1\r\nHost: ${up}\r\nConnection: close`)).toBe(
      'HTTP/1.1 200 OK',
    );
    const { summary, detail } = await row('/java');
    expect(summary.url).toBe(`http://${up}/java`);
    expect(summary.host).toBe(up);
    expect(detail.summary.url).toBe(`http://${up}/java`);
    expect(detail.urlUserInfo).toBe('both');
    expect(JSON.stringify(detail)).not.toContain('s3cret');
    // The server got the path alone: no user details, no Authorization made from them.
    expect(seen.find((s) => s.path === '/java')).toEqual({ path: '/java', host: up });
  });

  it('says a user name alone was there, a token here, and keeps it out of the URL', async () => {
    const up = `localhost:${upstream.port}`;
    const token = `ghp_${'b2'.repeat(18)}`;
    await raw(`GET http://${token}@${up}/token HTTP/1.1\r\nHost: ${up}\r\nConnection: close`);
    const { summary, detail } = await row('/token');
    expect(summary.url).toBe(`http://${up}/token`);
    expect(detail.urlUserInfo).toBe('user');
    expect(JSON.stringify(detail)).not.toContain(token);
  });

  it('leaves a URL with an @ in its path as it was, with no note', async () => {
    const up = `localhost:${upstream.port}`;
    await raw(`GET http://${up}/users/@me HTTP/1.1\r\nHost: ${up}\r\nConnection: close`);
    const { summary, detail } = await row('/users/@me');
    expect(summary.url).toBe(`http://${up}/users/@me`);
    expect(detail.urlUserInfo).toBeUndefined();
  });

  it('does the same for a WebSocket', async () => {
    const up = `localhost:${upstream.port}`;
    const answer = await raw(
      [
        `GET http://u:pw@${up}/ws HTTP/1.1`,
        `Host: ${up}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
      ].join('\r\n'),
    );
    expect(answer).toBe('HTTP/1.1 101 Switching Protocols');
    const { summary, detail } = await row('/ws');
    expect(summary.websocket).toBe(true);
    expect(summary.url).toBe(`ws://${up}/ws`);
    expect(detail.urlUserInfo).toBe('both');
  });

  it('masks a Host header holding them in a redacted HAR, and keeps it in a plain one (Python’s form)', async () => {
    const up = `localhost:${upstream.port}`;
    await raw(
      `GET http://alice:Zq7mWv2Rk9Tx@${up}/python HTTP/1.1\r\nHost: alice:Zq7mWv2Rk9Tx@${up}\r\nConnection: close`,
    );
    const { summary, detail } = await row('/python');
    expect(summary.url).toBe(`http://${up}/python`);
    expect(detail.urlUserInfo).toBe('both');
    // The detail keeps the Host header as it came, which the note then names.
    expect(detail.requestHeaders).toContainEqual(['Host', `alice:Zq7mWv2Rk9Tx@${up}`]);
    // Forwarded as the client sent it: only the URL is changed.
    expect(seen.find((s) => s.path === '/python')?.host).toBe(`alice:Zq7mWv2Rk9Tx@${up}`);

    const redacted = path.join(dir, 'redacted.har');
    const plain = path.join(dir, 'plain.har');
    await backend.exportHar(redacted, [summary.id]);
    await backend.exportHar(plain, [summary.id], { redact: false });
    type Har = {
      log: { entries: Array<{ request: { url: string; headers: Array<{ name: string; value: string }> } }> };
    };
    const entry = async (file: string) =>
      (JSON.parse(await readFile(file, 'utf8')) as Har).log.entries[0]!.request;
    const r = await entry(redacted);
    expect(r.url).toBe(`http://${up}/python`);
    expect(r.headers.find((h) => h.name === 'Host')?.value).toBe(`alice:[redacted]@${up}`);
    expect(JSON.stringify(r)).not.toContain('Zq7mWv2Rk9Tx');
    const p = await entry(plain);
    expect(p.url).toBe(`http://${up}/python`);
    expect(p.headers.find((h) => h.name === 'Host')?.value).toBe(`alice:Zq7mWv2Rk9Tx@${up}`);
  });
});
