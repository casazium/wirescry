import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { apiClient, latestExchange, TOKEN, UI_ORIGIN } from './helpers';

// Ordinary rows keep what was sent, every character: Copy as curl, Edit and resend and HAR export
// must send exactly that. The window shows the characters a person doesn't see as marks
// (test/ui/hidden-marks.test.tsx). These tests pin the data down, so they pass with or without the
// marks: they fail if anything starts changing what's recorded. Node reads header values one byte to a character, so a soft
// hyphen (0xAD) or a C1 control (0x80 to 0x9F) can be in one; HTTP/2 paths carry bytes the same way.

describe('hidden characters in requests the proxy passes on', () => {
  let dataDir: string;
  let backend: RunningBackend;
  let upstream: http.Server;
  let port: number;
  let client: Awaited<ReturnType<typeof apiClient>>;
  const seen: { url: string; headers: string[] }[] = [];

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-hidden-ordinary-'));
    upstream = http.createServer((req, res) => {
      seen.push({ url: req.url!, headers: req.rawHeaders });
      req.resume();
      req.on('end', () => res.end('ok'));
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    port = (upstream.address() as net.AddressInfo).port;
    backend = await startBackend({ dataDir, token: TOKEN, allowedOrigins: [UI_ORIGIN] });
    client = await apiClient(backend.apiPort);
  });

  afterAll(async () => {
    client?.close();
    await backend?.stop();
    upstream?.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const send = (bytes: Buffer): Promise<string> =>
    new Promise((resolve) => {
      let answer = '';
      const s = net.connect(backend.proxyPort, '127.0.0.1', () => s.write(bytes));
      s.setEncoding('latin1');
      s.on('data', (d: string) => {
        answer += d;
        if (answer.includes('\r\n\r\n')) s.destroy();
      });
      s.on('error', () => undefined);
      s.on('close', () => resolve(answer.split('\r\n')[0]!));
      setTimeout(() => s.destroy(), 3000);
    });
  const headersOf = async (id: string) =>
    (await client.send<{ requestHeaders: [string, string][] }>({ command: 'getExchange', exchangeId: id }))
      .requestHeaders;

  it('keeps hidden characters in header values as recorded, and passes the request on', async () => {
    const answer = await send(
      Buffer.from(
        `GET /ord-headers HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Shy: a\xadb\r\nX-C1: a\x85b\x9bc\r\nX-Seen: \xe9\xa0\r\n\r\n`,
        'latin1',
      ),
    );
    expect(answer).toBe('HTTP/1.1 200 OK');
    await expect
      .poll(() => latestExchange(client.messages, (e) => e.path === '/ord-headers')?.status)
      .toBe(200);
    const row = latestExchange(client.messages, (e) => e.path === '/ord-headers')!;
    expect(row.failure).toBeUndefined();
    const headers = await headersOf(row.id);
    expect(headers).toContainEqual(['X-Shy', 'a\u00adb']);
    expect(headers).toContainEqual(['X-C1', 'a\u0085b\u009bc']);
    expect(headers).toContainEqual(['X-Seen', '\u00e9\u00a0']);
    expect(seen.some((s) => s.url === '/ord-headers')).toBe(true);
  });

  it("shows a host with a soft hyphen as the host the request went to, keeping the Host header's own", async () => {
    // URL drops a soft hyphen from a host, and Mockttp sends the request there: this row's host is
    // localhost, which is true. The Host header keeps the character, marked in the window.
    const answer = await send(
      Buffer.from(`GET /ord-host HTTP/1.1\r\nHost: local\xadhost:${port}\r\n\r\n`, 'latin1'),
    );
    expect(answer).toBe('HTTP/1.1 200 OK');
    await expect.poll(() => latestExchange(client.messages, (e) => e.path === '/ord-host')?.status).toBe(200);
    const row = latestExchange(client.messages, (e) => e.path === '/ord-host')!;
    expect(row.host).toBe(`localhost:${port}`);
    expect(await headersOf(row.id)).toContainEqual(['Host', `local\u00adhost:${port}`]);
  });

  it('keeps hidden characters in an HTTP/2 path as sent', async () => {
    const session = http2.connect(`http://127.0.0.1:${backend.proxyPort}`);
    session.on('error', () => undefined);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = session.request({
          ':method': 'GET',
          ':authority': `127.0.0.1:${port}`,
          ':scheme': 'http',
          ':path': '/ord-h2-p\xadath\x85',
        });
        req.on('response', (h) => resolve(Number(h[':status'])));
        req.on('error', reject);
        req.resume();
        req.end();
      });
      expect(status).toBeGreaterThan(0);
    } finally {
      session.close();
    }
    await expect
      .poll(() => latestExchange(client.messages, (e) => e.path.startsWith('/ord-h2-'))?.status)
      .toBeDefined();
    const row = latestExchange(client.messages, (e) => e.path.startsWith('/ord-h2-'))!;
    expect(row.path).toBe('/ord-h2-p\u00adath\u0085');
    expect(row.url).toBe(`http://127.0.0.1:${port}/ord-h2-p\u00adath\u0085`);
  });
});
