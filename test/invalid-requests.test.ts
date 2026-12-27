import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import os from 'node:os';
import path from 'node:path';
import { generateCACertificate } from 'mockttp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { MAX_HEADER_BYTES, MAX_PATH } from '../src/backend/invalid-request';
import type { ExchangeSummary } from '../src/shared/api';
import { MAX_QUOTED } from '../src/shared/failure';
import {
  apiClient,
  localhostCertificate,
  exchangesIn,
  latestExchange,
  TOKEN,
  tunnelThroughProxy,
  UI_ORIGIN,
} from './helpers';

// Requests Wirescry's proxy can't read (Mockttp's 'client-error' event) are shown in Traffic as
// "Invalid", with what could be read of them and why. Requests that are part of one already shown
// mark that one instead; connections with nothing usable in them aren't shown.

type Client = Awaited<ReturnType<typeof apiClient>>;

// The answer to headers too large: Node sends its 431 and closes with the client's bytes unread, so
// the connection can be reset before the client reads the 431 (seen on Windows, and about 1 in 20
// times on macOS). The row has the status that was sent, and the tests check it there.
const refusedPartWay = /^(HTTP\/1\.1 431|$)/;
// A head too large has the same note however its reads ended (which the kernel decides, and which
// decided between two notes before).
const headersCutNote = /Headers after its first 16 KB aren't shown\.$/;

/**
 * Writes each chunk to a new connection to the proxy, a moment apart, and returns what came back.
 * With `stopOnAnswer`, writes nothing more once anything has come back. The connection is closed
 * after `closeAfterMs` if the proxy hasn't closed it by then: long enough for an answer the proxy
 * closes after, on a busy machine, where a test waits on that answer.
 */
function rawExchange(
  port: number,
  chunks: (string | Buffer)[],
  gapMs = 150,
  stopOnAnswer = false,
  closeAfterMs = 2000,
): Promise<string> {
  return new Promise((resolve) => {
    let answer = '';
    const socket = net.connect(port, '127.0.0.1', async () => {
      for (const chunk of chunks) {
        if (socket.destroyed || (stopOnAnswer && answer)) break;
        socket.write(chunk);
        await new Promise((r) => setTimeout(r, gapMs));
      }
    });
    socket.setEncoding('latin1');
    socket.on('data', (data: string) => (answer += data));
    socket.on('error', () => undefined);
    socket.on('close', () => resolve(answer));
    setTimeout(() => socket.destroy(), closeAfterMs);
  });
}

describe('requests the proxy cannot read', () => {
  let dataDir: string;
  let backend: RunningBackend;
  let upstream: http.Server;
  let upstreamPort: number;
  let secure: https.Server;
  let securePort: number;
  let client: Client;
  /** What the server received: method and path. */
  const seen: string[] = [];

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-invalid-'));
    upstream = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      req.resume();
      req.on('end', () => {
        if (req.url!.startsWith('/very-slow')) setTimeout(() => res.end(`ok ${req.url}`), 5000);
        else if (req.url!.startsWith('/slow')) setTimeout(() => res.end(`ok ${req.url}`), 700);
        else if (req.url!.startsWith('/stream')) {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.write('part1-');
          setTimeout(() => res.end('part2'), 700);
        } else res.end(`ok ${req.url}`);
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamPort = (upstream.address() as net.AddressInfo).port;
    // An HTTPS server for requests inside a TLS tunnel, signed by a CA Wirescry trusts.
    const upstreamCA = await generateCACertificate();
    secure = https.createServer(await localhostCertificate(upstreamCA), (req, res) => {
      seen.push(`${req.method} ${req.url} (https)`);
      req.resume();
      req.on('end', () => {
        if (req.url!.startsWith('/slow')) setTimeout(() => res.end('ok'), 700);
        else res.end('ok');
      });
    });
    await new Promise<void>((resolve) => secure.listen(0, '127.0.0.1', resolve));
    securePort = (secure.address() as net.AddressInfo).port;
    backend = await startBackend({
      dataDir,
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      upstreamCAs: [upstreamCA.cert],
    });
    client = await apiClient(backend.apiPort);
  });

  afterAll(async () => {
    client?.close();
    await backend?.stop();
    upstream?.close();
    secure?.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const target = () => `127.0.0.1:${upstreamPort}`;
  const rowsFor = (pathPrefix: string): ExchangeSummary[] => {
    const byId = new Map<string, ExchangeSummary>();
    for (const e of exchangesIn(client.messages)) if (e.path.startsWith(pathPrefix)) byId.set(e.id, e);
    return [...byId.values()];
  };
  const invalidAt = async (pathPrefix: string): Promise<ExchangeSummary> => {
    await expect
      .poll(() => latestExchange(client.messages, (e) => e.path.startsWith(pathPrefix))?.failure?.kind)
      .toBe('invalid');
    return latestExchange(client.messages, (e) => e.path.startsWith(pathPrefix))!;
  };
  /** The latest invalid row for a host: a URL whose own host is refused shows path /. */
  const invalidOn = async (host: string): Promise<ExchangeSummary> => {
    await expect
      .poll(() => latestExchange(client.messages, (e) => e.host === host)?.failure?.kind)
      .toBe('invalid');
    return latestExchange(client.messages, (e) => e.host === host)!;
  };
  /** Sends a good request and waits for it: anything sent before it has been handled by then. */
  const settle = async (name: string): Promise<void> => {
    const answer = await rawExchange(backend.proxyPort, [
      `GET http://${target()}/settle-${name} HTTP/1.1\r\nHost: ${target()}\r\nConnection: close\r\n\r\n`,
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 200/);
    await client.completed(`/settle-${name}`);
    // Mockttp announces client errors after a tick; a last moment for any stray one.
    await new Promise((r) => setTimeout(r, 200));
  };
  const rowCount = () => new Set(exchangesIn(client.messages).map((e) => e.id)).size;

  it('shows a request with a header HTTP does not allow, answered 400', async () => {
    const answer = await rawExchange(backend.proxyPort, [
      `GET http://${target()}/bad-header?q=1 HTTP/1.1\r\nHost: ${target()}\r\nBad Header: x\r\n\r\n`,
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/bad-header');
    expect(row).toMatchObject({
      method: 'GET',
      protocol: 'http',
      httpVersion: '1.1',
      host: target(),
      path: '/bad-header?q=1',
      url: `http://${target()}/bad-header?q=1`,
      status: 400,
      responseSize: 0,
    });
    expect(row.failure).toMatchObject({ kind: 'invalid', code: 'HPE_INVALID_HEADER_TOKEN' });
    expect(row.failure!.message).toContain("a header has a character HTTP doesn't allow");
    expect(row.durationMs).toBeUndefined();
    expect(Math.abs(row.startedAt - Date.now())).toBeLessThan(10_000);
    const detail = await client.send<{ requestHeaders: [string, string][]; fromThisComputer?: true }>({
      command: 'getExchange',
      exchangeId: row.id,
    });
    expect(detail.requestHeaders).toContainEqual(['Host', target()]);
    expect(detail.fromThisComputer).toBe(true);
  });

  it('shows headers too large as 431, keeping only the first 16 KB of them', async () => {
    const big = 'a'.repeat(40_000);
    // Node answers 431 and closes the connection: waited for, however busy the machine.
    const answer = await rawExchange(
      backend.proxyPort,
      [
        `GET http://${target()}/too-big HTTP/1.1\r\nHost: ${target()}\r\nX-Small: 1\r\nCookie: ${big}\r\n\r\n`,
      ],
      150,
      false,
      10_000,
    );
    expect(answer).toMatch(refusedPartWay);
    const row = await invalidAt('/too-big');
    expect(row.status).toBe(431);
    expect(row.failure).toMatchObject({ kind: 'invalid', code: 'HPE_HEADER_OVERFLOW' });
    expect(row.failure!.message).toContain('larger than 16 KB');
    // A busy machine can split even one write into reads: the same note either way.
    expect(row.failure!.message).toMatch(headersCutNote);
    // Node's own text stays the detail, apart.
    expect(row.failure!.detail).not.toContain('16 KB');
    const detail = await client.send<{ requestHeaders: [string, string][] }>({
      command: 'getExchange',
      exchangeId: row.id,
    });
    const bytes = detail.requestHeaders.reduce((sum, [n, v]) => sum + n.length + v.length, 0);
    expect(bytes).toBeLessThanOrEqual(MAX_HEADER_BYTES);
    expect(detail.requestHeaders).toContainEqual(['X-Small', '1']);
    expect(detail.requestHeaders.some(([n]) => n === 'Cookie')).toBe(false);
  });

  it('says why a request whose host has no valid port was refused', async () => {
    const answer = await rawExchange(backend.proxyPort, [
      'GET /bad-port HTTP/1.1\r\nHost: example.com:abc\r\n\r\n',
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/bad-port');
    expect(row).toMatchObject({ method: 'GET', host: 'example.com:abc', status: 400 });
    expect(row.failure).toMatchObject({ kind: 'invalid', code: 'PREPROCESSING_FAILED' });
    // The reason, from Wirescry's patch ("client error reasons").
    expect(row.failure!.message).toMatch(/its destination isn't valid \(.*abc.*\)/);
  });

  it("reads a UTF-8 Host once, not twice, in a request Wirescry can't read", async () => {
    // Node refuses "Bad Header", so Mockttp reads the request itself; it read header values as UTF-8,
    // and Wirescry then read them back as UTF-8 again. Now both parsers give them byte by byte.
    const sent = (p: string, host: Buffer, extra = '') =>
      rawExchange(backend.proxyPort, [
        Buffer.concat([
          Buffer.from(`GET ${p} HTTP/1.1\r\nHost: `),
          host,
          Buffer.from(`\r\nBad Header: x\r\n${extra}\r\n`),
        ]),
      ]);
    expect(await sent('/twice-cafe', Buffer.from('café.test:abc'), 'X-Name: café ☕\r\n')).toMatch(
      /^HTTP\/1\.1 400/,
    );
    const row = await invalidAt('/twice-cafe');
    expect(row.host).toBe('xn--caf-dma.test:abc');
    // Other headers on the row are shown as sent too.
    const detail = await client.send<{ requestHeaders: [string, string][] }>({
      command: 'getExchange',
      exchangeId: row.id,
    });
    expect(detail.requestHeaders).toContainEqual(['X-Name', 'café ☕']);

    // "xÃ", a soft hyphen and ".test" in UTF-8 (78 C3 83 C2 AD …). Read as UTF-8 twice, it came out
    // as xí.test, a name never sent, with the hidden character gone. Read once, the soft hyphen is
    // there, and a name with a hidden character is no host.
    await sent('/twice-hidden', Buffer.from([0x78, 0xc3, 0x83, 0xc2, 0xad, 0x2e, 0x74, 0x65, 0x73, 0x74]));
    await sent('/twice-after', Buffer.from('after.test'));
    await invalidAt('/twice-after');
    expect(
      exchangesIn(client.messages).filter((e) => e.path === '/twice-hidden' || e.host === 'xn--x-jga.test'),
    ).toEqual([]);
  });

  it("keeps the path of a request Wirescry can't read whose Host has a port that isn't a number", async () => {
    // Before, Mockttp's guess gave no URL here, and the row's path was /.
    for (const [p, host] of [
      ['/ho-bad-port-host?q=1', 'example.com:abc'],
      ['/ho-lookalike-port', 'x:g\u043e\u043egle.com'],
    ] as const) {
      const answer = await rawExchange(backend.proxyPort, [
        Buffer.from(`GET ${p} HTTP/1.1\r\nHost: ${host}\r\nBad Header: x\r\n\r\n`, 'utf8'),
      ]);
      expect(answer).toMatch(/^HTTP\/1\.1 400/);
    }
    expect(await invalidAt('/ho-bad-port-host?q=1')).toMatchObject({
      host: 'example.com:abc',
      path: '/ho-bad-port-host?q=1',
    });
    expect(await invalidAt('/ho-lookalike-port')).toMatchObject({
      host: 'x:g\ufffd\ufffdgle.com',
      path: '/ho-lookalike-port',
    });
    // An absolute URL with that Host: its own host and path, not the Host header's host with the
    // URL's path.
    await rawExchange(backend.proxyPort, [
      'GET http://real.test/ho-secret HTTP/1.1\r\nHost: other.test:abc\r\nBad Header: x\r\n\r\n',
    ]);
    expect(await invalidAt('/ho-secret')).toMatchObject({ host: 'real.test', path: '/ho-secret' });
    // A Host whose port Mockttp reads as another, up to its first character that isn't a digit
    // (8e1 as 8): shown as sent, with the path. With a backslash after the port: no row, not x.test.
    await rawExchange(backend.proxyPort, [
      'GET /ho-port-8e1?q=1 HTTP/1.1\r\nHost: x.test:8e1\r\nBad Header: x\r\n\r\n',
    ]);
    expect(await invalidAt('/ho-port-8e1')).toMatchObject({ host: 'x.test:8e1', path: '/ho-port-8e1?q=1' });
    await rawExchange(backend.proxyPort, [
      'GET /ho-port-backslash HTTP/1.1\r\nHost: x.test:80\\evil\r\nBad Header: x\r\n\r\n',
    ]);
    await rawExchange(backend.proxyPort, [
      `GET /ho-port-after HTTP/1.1\r\nHost: ${target()}\r\nBad Header: x\r\n\r\n`,
    ]);
    await invalidAt('/ho-port-after');
    expect(rowsFor('/ho-port-backslash')).toEqual([]);
    // A port read right: as before.
    await rawExchange(backend.proxyPort, [
      'GET /ho-port-good HTTP/1.1\r\nHost: x.test:8080\r\nBad Header: x\r\n\r\n',
    ]);
    expect(await invalidAt('/ho-port-good')).toMatchObject({ host: 'x.test:8080', path: '/ho-port-good' });
    // A Host with a backslash: Mockttp joins it into its URL, which read as x.test with the path
    // /evil/ho-backslash. No host to show, so no row.
    await rawExchange(backend.proxyPort, [
      'GET /ho-backslash HTTP/1.1\r\nHost: x.test\\evil\r\nBad Header: x\r\n\r\n',
    ]);
    await rawExchange(backend.proxyPort, [
      `GET /ho-after-backslash HTTP/1.1\r\nHost: ${target()}\r\nBad Header: x\r\n\r\n`,
    ]);
    await invalidAt('/ho-after-backslash');
    expect(rowsFor('/evil')).toEqual([]);
    expect(rowsFor('/ho-backslash')).toEqual([]);
    // In brackets, as Mockttp writes it differently: the same, and no row reading evil.test.
    await rawExchange(backend.proxyPort, [
      'GET /ho-bracket HTTP/1.1\r\nHost: [::1]@evil.test\r\nBad Header: x\r\n\r\n',
    ]);
    await rawExchange(backend.proxyPort, [
      `GET /ho-after-bracket HTTP/1.1\r\nHost: ${target()}\r\nBad Header: x\r\n\r\n`,
    ]);
    await invalidAt('/ho-after-bracket');
    expect(rowsFor('/ho-bracket')).toEqual([]);
    // An absolute URL whose own host is refused (a % escape), with that Host: the Host header's
    // host, and path /, so the row doesn't read as other.test/secret.
    await rawExchange(backend.proxyPort, [
      'GET http://%67oogle.com/ho-pct-secret HTTP/1.1\r\nHost: pct-other.test:abc\r\nBad Header: x\r\n\r\n',
    ]);
    expect(await invalidOn('pct-other.test:abc')).toMatchObject({ path: '/' });
    expect(rowsFor('/ho-pct-secret')).toEqual([]);
    // A good port: the path as before, from the URL.
    await rawExchange(backend.proxyPort, [
      'GET /ho-good-port HTTP/1.1\r\nHost: example.com:8080\r\nBad Header: x\r\n\r\n',
    ]);
    expect(await invalidAt('/ho-good-port')).toMatchObject({
      host: 'example.com:8080',
      path: '/ho-good-port',
    });
  });

  it('keeps the path and says why, for a proxy request whose URL has a port that is not a number', async () => {
    const answer = await rawExchange(backend.proxyPort, [
      'GET http://example.com:abc/abs-bad-port?q=1 HTTP/1.1\r\nHost: example.com:abc\r\n\r\n',
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/abs-bad-port?q=1');
    expect(row).toMatchObject({
      method: 'GET',
      host: 'example.com:abc',
      path: '/abs-bad-port?q=1',
      status: 400,
    });
    // Node 26 refuses the URL itself (ERR_INVALID_ARG_VALUE); Node 24, as in the app and CI,
    // lets it through to Mockttp, which can't parse it (ERR_INVALID_URL).
    expect(['ERR_INVALID_ARG_VALUE', 'ERR_INVALID_URL']).toContain(row.failure!.code);
    expect(row.failure!.kind).toBe('invalid');
    expect(row.failure!.message).toMatch(
      /^Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid \((Invalid port in url|Invalid URL)\)\.$/,
    );
    expect(row.failure!.detail).toBeUndefined();
  });

  it('shows the host, not user details, for a proxy request whose URL has them and a bad port', async () => {
    const answer = await rawExchange(backend.proxyPort, [
      'GET http://user:hunter2@example.com:abc/abs-user HTTP/1.1\r\nHost: other.test\r\n\r\n',
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/abs-user');
    expect(row).toMatchObject({ host: 'example.com:abc', path: '/abs-user', status: 400 });
    expect(row.url).toBe('http://example.com:abc/abs-user');
    expect(JSON.stringify(row)).not.toContain('hunter2');
  });

  it('keeps the path of a bad-port URL sent inside a proxy tunnel, and after a good request on the same connection', async () => {
    const answer = await rawExchange(backend.proxyPort, [
      `GET http://127.0.0.1:${upstreamPort}/abs-ka HTTP/1.1\r\nHost: 127.0.0.1:${upstreamPort}\r\n\r\n`,
      'GET http://127.0.0.1:abc/abs-ka HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n',
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 200[^]*HTTP\/1\.1 400/);
    const row = await invalidAt('/abs-ka');
    expect(row).toMatchObject({ host: '127.0.0.1:abc', path: '/abs-ka', status: 400 });
    expect(rowsFor('/abs-ka').some((e) => e.status === 200 && !e.failure)).toBe(true);

    const tunnel = await rawExchange(backend.proxyPort, [
      `CONNECT 127.0.0.1:${upstreamPort} HTTP/1.1\r\nHost: 127.0.0.1:${upstreamPort}\r\n\r\n`,
      'GET http://127.0.0.1:abc/abs-tunnel?t=1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n',
    ]);
    expect(tunnel).toMatch(/^HTTP\/1\.1 200[^]*HTTP\/1\.1 400/);
    const inTunnel = await invalidAt('/abs-tunnel');
    expect(inTunnel).toMatchObject({ host: '127.0.0.1:abc', path: '/abs-tunnel?t=1', status: 400 });
  });

  it("refuses what is sent through a tunnel whose port isn't digits, and sends nothing on", async () => {
    // Mockttp read "<port>x" as <port>, and sent each request to it as if the client had asked.
    for (const [suffix, p] of [
      ['x', '/tun-port-x'],
      ['e1', '/tun-port-e1'],
    ] as const) {
      const tunnel = `localhost:${upstreamPort}${suffix}`;
      const answer = await rawExchange(backend.proxyPort, [
        `CONNECT ${tunnel} HTTP/1.1\r\nHost: ${tunnel}\r\n\r\n`,
        `GET ${p} HTTP/1.1\r\nHost: localhost:${upstreamPort}\r\n\r\n`,
      ]);
      expect(answer, tunnel).toMatch(/^HTTP\/1\.1 200 OK\r\n\r\nHTTP\/1\.1 400/);
      const row = await invalidAt(p);
      expect(row.failure, tunnel).toMatchObject({ kind: 'invalid', code: 'PREPROCESSING_FAILED' });
      expect(row.failure!.message, tunnel).toContain(`Invalid port: ${upstreamPort}${suffix}`);
    }
    expect(seen.some((line) => line.includes('/tun-port-'))).toBe(false);
  });

  it('refuses a request whose Host port is not digits, rather than sending it to the digits', async () => {
    const answer = await rawExchange(backend.proxyPort, [
      `GET /plain-port-e1 HTTP/1.1\r\nHost: localhost:${upstreamPort}e1\r\n\r\n`,
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/plain-port-e1');
    expect(row).toMatchObject({ host: `localhost:${upstreamPort}e1`, path: '/plain-port-e1', status: 400 });
    expect(row.failure!.message).toContain(`Invalid port: ${upstreamPort}e1`);
    expect(seen.some((line) => line.includes('/plain-port-e1'))).toBe(false);
  });

  it('shows a request whose Host port has digits outside ASCII, which left no row', async () => {
    // Arabic-Indic ٨٠ is D9 A8 D9 A0: read as latin1, A0 is a no-break space, which made the whole
    // Host no host to show. Read back as UTF-8, each digit shows as one U+FFFD.
    const answer = await rawExchange(backend.proxyPort, [
      Buffer.from('GET /arabic-port HTTP/1.1\r\nHost: localhost:\u0668\u0660\r\n\r\n', 'utf8'),
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/arabic-port');
    expect(row).toMatchObject({
      host: 'localhost:\uFFFD\uFFFD',
      path: '/arabic-port',
      status: 400,
    });
    expect(row.failure!.message).toContain('Invalid port');
    expect(seen.some((line) => line.includes('/arabic-port'))).toBe(false);
  });

  it('shows a refused request whose Host name is in raw UTF-8, which left no row', async () => {
    // café is 63 61 66 C3 A9: read as latin1 it's "cafÃ©", which is no name to show, so the 400
    // left nothing in Traffic. Read back as UTF-8, it's shown as punycode, as a name outside ASCII is.
    const answer = await rawExchange(backend.proxyPort, [
      Buffer.from('GET /utf8-name HTTP/1.1\r\nHost: café.test:abc\r\n\r\n', 'utf8'),
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/utf8-name');
    expect(row).toMatchObject({ host: 'xn--caf-dma.test:abc', path: '/utf8-name', status: 400 });
    expect(row.failure!.message).toContain('Invalid port');
    // A look-alike in raw UTF-8 (Cyrillic о) is shown as punycode too, never as the name it mimics.
    await rawExchange(backend.proxyPort, [
      Buffer.from('GET /utf8-lookalike HTTP/1.1\r\nHost: gооgle.com:abc\r\n\r\n', 'utf8'),
    ]);
    expect((await invalidAt('/utf8-lookalike')).host).toBe('xn--ggle-55da.com:abc');
    expect(seen.some((line) => line.includes('/utf8-'))).toBe(false);
  });

  it('refuses port 0, which Node took as none and sent on to port 80, and ports over 65535', async () => {
    for (const port of ['0', '65536']) {
      const tag = `/range-${port}`;
      const tunnel = `localhost:${port}`;
      const sent = [
        [`${tag}-host`, [`GET ${tag}-host HTTP/1.1\r\nHost: ${tunnel}\r\n\r\n`]],
        [`${tag}-abs`, [`GET http://${tunnel}${tag}-abs HTTP/1.1\r\nHost: ${tunnel}\r\n\r\n`]],
        [
          `${tag}-tun`,
          [
            `CONNECT ${tunnel} HTTP/1.1\r\nHost: ${tunnel}\r\n\r\n`,
            `GET ${tag}-tun HTTP/1.1\r\nHost: ${tunnel}\r\n\r\n`,
          ],
        ],
        [
          `${tag}-ws`,
          [
            `GET ${tag}-ws HTTP/1.1\r\nHost: ${tunnel}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
              'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
          ],
        ],
      ] as const;
      for (const [p, chunks] of sent) {
        const answer = await rawExchange(backend.proxyPort, [...chunks]);
        expect(answer, p).toMatch(/HTTP\/1\.1 400/);
        const row = await invalidAt(p);
        expect(row.failure, p).toMatchObject({ kind: 'invalid' });
        // An absolute URL over 65535 fails first as a URL; port 0 is named on every path.
        if (port === '0' || !p.endsWith('-abs'))
          expect(row.failure!.message, p).toContain(`Invalid port: ${port}`);
      }
    }
    const session = http2.connect('http://example.com', {
      createConnection: () => net.connect(backend.proxyPort, '127.0.0.1'),
    });
    session.on('error', () => undefined);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = session.request({ ':path': '/range-0-h2', ':authority': 'localhost:0' });
        req.on('response', (h) => resolve(Number(h[':status'])));
        req.on('error', reject);
        req.resume();
        req.end();
      });
      expect(status).toBe(400);
    } finally {
      session.close();
    }
    expect((await invalidAt('/range-0-h2')).failure!.message).toContain('Invalid port: 0');
    expect(seen.some((line) => line.includes('/range-'))).toBe(false);
  });

  it('still sends on to port 65535', async () => {
    const answer = await rawExchange(backend.proxyPort, [
      `GET /range-top HTTP/1.1\r\nHost: localhost:65535\r\n\r\n`,
    ]);
    // Nothing listens there here: the row says so, rather than refusing the port.
    expect(answer).toMatch(/^HTTP\/1\.1 502/);
    await expect.poll(() => rowsFor('/range-top')[0]?.failure?.kind).toBe('refused');
    expect(rowsFor('/range-top')[0]).toMatchObject({ host: 'localhost:65535', status: 502 });
  });

  it('still tunnels and sends on with a port of digits, a leading zero or space included', async () => {
    for (const [tunnel, p] of [
      [`localhost:${upstreamPort}`, '/tun-port-digits'],
      [`localhost:0${upstreamPort}`, '/tun-port-zero'],
    ] as const) {
      const answer = await rawExchange(backend.proxyPort, [
        `CONNECT ${tunnel} HTTP/1.1\r\nHost: ${tunnel}\r\n\r\n`,
        `GET ${p} HTTP/1.1\r\nHost: ${tunnel}\r\n\r\n`,
      ]);
      expect(answer, tunnel).toContain(`ok ${p}`);
      expect(seen, tunnel).toContain(`GET ${p}`);
    }
    const answer = await rawExchange(backend.proxyPort, [
      `GET /plain-port-digits HTTP/1.1\r\nHost: localhost:${upstreamPort}\r\n\r\n`,
    ]);
    expect(answer).toContain('ok /plain-port-digits');
    // A space after the colon, which Mockttp always skipped: the port is still its digits.
    const spaced = await rawExchange(backend.proxyPort, [
      `GET /plain-port-space HTTP/1.1\r\nHost: localhost: ${upstreamPort}\r\n\r\n`,
    ]);
    expect(spaced).toContain('ok /plain-port-space');
  });

  it("doesn't mark a bad Host inside a tunnel to a host name: the request goes to the tunnel's host", async () => {
    // Wirescry sends a request in a tunnel to the tunnel's host and doesn't read its Host header, so
    // a Host whose port isn't a number is no reason to refuse it (most HTTPS traffic is like this).
    const answer = await rawExchange(backend.proxyPort, [
      `CONNECT localhost:${upstreamPort} HTTP/1.1\r\nHost: localhost:${upstreamPort}\r\n\r\n`,
      'GET /tunnel-name-bad-host HTTP/1.1\r\nHost: localhost:abc\r\n\r\n',
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 200/);
    expect(answer).toContain('ok /tunnel-name-bad-host');
    expect(seen).toContain('GET /tunnel-name-bad-host');
    await expect.poll(() => rowsFor('/tunnel-name-bad-host').length).toBe(1);
    const row = rowsFor('/tunnel-name-bad-host')[0]!;
    // The tunnel's host, not the Host header's.
    expect(row.host).toBe(`localhost:${upstreamPort}`);
    await expect.poll(() => latestExchange(client.messages, (e) => e.id === row.id)?.status).toBe(200);
    expect(latestExchange(client.messages, (e) => e.id === row.id)?.failure).toBeUndefined();
  });

  it('marks a bad Host inside a tunnel to an IP address, and sends nothing on', async () => {
    // A tunnel to an IP address: Mockttp reads the host from the Host header, and refuses its port.
    const answer = await rawExchange(backend.proxyPort, [
      `CONNECT 127.0.0.1:${upstreamPort} HTTP/1.1\r\nHost: 127.0.0.1:${upstreamPort}\r\n\r\n`,
      'GET /tunnel-ip-bad-host HTTP/1.1\r\nHost: 127.0.0.1:abc\r\n\r\n',
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 200/);
    expect(answer).toMatch(/\r\n\r\nHTTP\/1\.1 400/);
    const row = await invalidAt('/tunnel-ip-bad-host');
    expect(row.failure).toMatchObject({ kind: 'invalid', code: 'PREPROCESSING_FAILED' });
    expect(row.failure!.message).toContain('Invalid port: abc');
    expect(seen).not.toContain('GET /tunnel-ip-bad-host');
  });

  it('keeps the path and says why, for a proxy request whose URL has a port out of range', async () => {
    const answer = await rawExchange(backend.proxyPort, [
      'GET http://example.com:99999/abs-big-port HTTP/1.1\r\nHost: example.com\r\n\r\n',
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/abs-big-port');
    expect(row).toMatchObject({
      method: 'GET',
      host: 'example.com:99999',
      path: '/abs-big-port',
      status: 400,
    });
    expect(row.failure).toMatchObject({ kind: 'invalid', code: 'ERR_INVALID_URL' });
    expect(row.failure!.message).toMatch(/its destination isn't valid \(Invalid URL\)\.$/);
  });

  it('shows an HTTP/2 request it cannot read as answered 400, the method from :method', async () => {
    const session = http2.connect('http://example.com', {
      createConnection: () => net.connect(backend.proxyPort, '127.0.0.1'),
    });
    session.on('error', () => undefined);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = session.request({
          ':method': 'DELETE',
          ':path': '/h2-bad',
          ':authority': 'example.com:abc',
        });
        req.on('response', (h) => resolve(Number(h[':status'])));
        req.on('error', reject);
        req.resume();
        req.end();
      });
      expect(status).toBe(400);
    } finally {
      session.close();
    }
    const row = await invalidAt('/h2-bad');
    expect(row).toMatchObject({ method: 'DELETE', httpVersion: '2.0', host: 'example.com:abc', status: 400 });
    expect(row.failure!.message).toContain('abc');
  });

  it('shows no status for an HTTP/2 request it cannot read that the client reset at once, and goes on', async () => {
    // Node may send the request and its reset in two writes, and then the 400 can go out between them.
    // So what the client writes is held here meanwhile, and goes to the proxy in one.
    const socket = net.connect(backend.proxyPort, '127.0.0.1');
    let held: Buffer[] | undefined;
    const connection = new Duplex({
      read: () => undefined,
      write(chunk: Buffer, _encoding, done) {
        if (held) held.push(chunk);
        else socket.write(chunk);
        done();
      },
      destroy(error, done) {
        socket.destroy();
        done(error);
      },
    });
    socket.on('data', (chunk) => connection.push(chunk));
    socket.on('end', () => connection.push(null));
    socket.on('error', () => connection.destroy());
    const session = http2.connect('http://example.com', { createConnection: () => connection });
    session.on('error', () => undefined);
    try {
      await new Promise((resolve) => session.once('connect', resolve));
      // In one write, the stream is closed before Mockttp sees it. A reset with NO_ERROR leaves it
      // closed but not destroyed: answering it then throws.
      held = [];
      const req = session.request({ ':path': '/h2-bad-reset', ':authority': 'example.com:abc' });
      req.on('error', () => undefined);
      const closed = new Promise((resolve) => req.once('close', resolve));
      req.close(http2.constants.NGHTTP2_NO_ERROR);
      await closed;
      const together = Buffer.concat(held);
      held = undefined;
      // The request's HEADERS frame and the RST_STREAM, 13 bytes, at its end.
      expect(together.length).toBeGreaterThan(9 + 13);
      expect(together.at(-13 + 3)).toBe(0x3);
      socket.write(together);
      const row = await invalidAt('/h2-bad-reset');
      expect(row.status).toBeUndefined();
      // The backend is still there, and so is the session.
      const status = await new Promise<number>((resolve, reject) => {
        const next = session.request({ ':path': '/h2-bad-after-reset', ':authority': 'example.com:abc' });
        next.on('response', (h) => resolve(Number(h[':status'])));
        next.on('error', reject);
        next.resume();
        next.end();
      });
      expect(status).toBe(400);
    } finally {
      session.close();
    }
  });

  it("shows an HTTP/2 request's :authority as sent when Mockttp read its port as another", async () => {
    const session = http2.connect('http://example.com', {
      createConnection: () => net.connect(backend.proxyPort, '127.0.0.1'),
    });
    session.on('error', () => undefined);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = session.request({ ':path': '/h2-misread-port', ':authority': 'x.test:99999x' });
        req.on('response', (h) => resolve(Number(h[':status'])));
        req.on('error', reject);
        req.resume();
        req.end();
      });
      expect(status).toBe(400);
    } finally {
      session.close();
    }
    // Mockttp read it as x.test, port 99999: neither the row's host nor a destination.
    const row = await invalidAt('/h2-misread-port');
    expect(row).toMatchObject({ httpVersion: '2.0', host: 'x.test:99999x', path: '/h2-misread-port' });
    const detail = await client.send<{ destination?: unknown }>({
      command: 'getExchange',
      exchangeId: row.id,
    });
    expect(detail.destination).toBeUndefined();
  });

  it('leaves a good HTTP/2 request alone on a session with a bad one', async () => {
    const session = http2.connect(`http://${target()}`, {
      createConnection: () => net.connect(backend.proxyPort, '127.0.0.1'),
    });
    session.on('error', () => undefined);
    const ask = (headers: http2.OutgoingHttpHeaders) =>
      new Promise<number>((resolve, reject) => {
        const req = session.request(headers);
        req.on('response', (h) => resolve(Number(h[':status'])));
        req.on('error', reject);
        req.resume();
        req.end();
      });
    try {
      expect(await ask({ ':path': '/h2-good-1', ':authority': target() })).toBe(200);
      expect(await ask({ ':path': '/h2-mixed-bad', ':authority': 'example.com:abc' })).toBe(400);
      expect(await ask({ ':path': '/h2-good-2', ':authority': target() })).toBe(200);
    } finally {
      session.close();
    }
    await client.completed('/h2-good-2');
    await invalidAt('/h2-mixed-bad');
    for (const p of ['/h2-good-1', '/h2-good-2']) {
      const good = latestExchange(client.messages, (e) => e.path === p)!;
      expect(good).toMatchObject({ status: 200, httpVersion: '2.0' });
      expect(good.failure).toBeUndefined();
      expect(rowsFor(p)).toHaveLength(1);
    }
    expect(rowsFor('/h2-mixed-bad')).toHaveLength(1);
  });

  it('marks an upload with a bad chunk as invalid, in one row, not as closed by the client', async () => {
    const head = `POST http://${target()}/bad-chunk HTTP/1.1\r\nHost: ${target()}\r\nTransfer-Encoding: chunked\r\n\r\n`;
    // In the same packet as the head, and in a later one.
    for (const chunks of [[`${head}ZZZ\r\n`], [head, 'ZZZ\r\n']]) {
      const before = rowCount();
      const answer = await rawExchange(backend.proxyPort, chunks);
      expect(answer).toMatch(/^HTTP\/1\.1 400/);
      await settle(`chunk-${chunks.length}`);
      // The upload's row and the settling request's: no row for the bad chunk alone.
      expect(rowCount()).toBe(before + 2);
      const row = latestExchange(client.messages, (e) => e.path === '/bad-chunk')!;
      expect(row.method).toBe('POST');
      expect(row.status).toBe(400);
      expect(row.failure).toMatchObject({ kind: 'invalid', code: 'HPE_INVALID_CHUNK_SIZE' });
      expect(rowsFor('/bad-chunk').every((e) => e.method === 'POST')).toBe(true);
      expect(exchangesIn(client.messages).some((e) => e.method === 'ZZZ')).toBe(false);
    }
  });

  it('leaves a good request alone when junk follows it on the same connection', async () => {
    const before = rowCount();
    await rawExchange(backend.proxyPort, [
      `GET http://${target()}/good-first HTTP/1.1\r\nHost: ${target()}\r\n\r\n`,
      'JUNK JUNK\r\n\r\n',
    ]);
    await settle('junk');
    expect(rowCount()).toBe(before + 2);
    const good = latestExchange(client.messages, (e) => e.path === '/good-first')!;
    expect(good.status).toBe(200);
    expect(good.failure).toBeUndefined();
  });

  it('leaves a request waiting for its response alone when junk follows it', async () => {
    const before = rowCount();
    await rawExchange(backend.proxyPort, [
      `GET http://${target()}/slow-then-junk HTTP/1.1\r\nHost: ${target()}\r\n\r\n`,
      'JUNK JUNK\r\n\r\n',
    ]);
    await settle('slow-junk');
    expect(seen).toContain('GET /slow-then-junk');
    const first = latestExchange(client.messages, (e) => e.path === '/slow-then-junk')!;
    expect(first.failure?.kind).not.toBe('invalid');
    expect(rowCount()).toBe(before + 2);
  });

  it('shows a bad second request on its own row while the first waits for its response', async () => {
    await rawExchange(backend.proxyPort, [
      `GET http://${target()}/slow-first HTTP/1.1\r\nHost: ${target()}\r\n\r\n`,
      `GET http://${target()}/second-bad HTTP/1.1\r\nHost: ${target()}\r\nBad Header: x\r\n\r\n`,
    ]);
    const second = await invalidAt('/second-bad');
    expect(second.failure!.code).toBe('HPE_INVALID_HEADER_TOKEN');
    await settle('slow-second');
    expect(seen).toContain('GET /slow-first');
    expect(latestExchange(client.messages, (e) => e.path === '/slow-first')!.failure?.kind).not.toBe(
      'invalid',
    );
    expect(rowsFor('/second-bad')).toHaveLength(1);
  });

  it("keeps a streaming response's real status when junk arrives during it", async () => {
    const answer = await rawExchange(backend.proxyPort, [
      `GET http://${target()}/stream-junk HTTP/1.1\r\nHost: ${target()}\r\n\r\n`,
      'JUNK JUNK\r\n\r\n',
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 200/);
    await settle('stream-junk');
    const row = latestExchange(client.messages, (e) => e.path === '/stream-junk')!;
    expect(row.status).toBe(200);
    expect(row.failure?.kind).not.toBe('invalid');
  });

  describe('a request still waiting when a bad one closes its connection', () => {
    const closedBefore =
      "Wirescry closed the connection before the response arrived: what the client sent after this request, on the same connection, couldn't be read.";
    const failureOf = (p: string) => latestExchange(client.messages, (e) => e.path === p)?.failure;

    it('says Wirescry closed it, not the client, when a bad request follows', async () => {
      await rawExchange(backend.proxyPort, [
        `GET http://${target()}/slow-closed-1 HTTP/1.1\r\nHost: ${target()}\r\n\r\n`,
        `GET http://${target()}/closer-1 HTTP/1.1\r\nHost: ${target()}\r\nBad Header: x\r\n\r\n`,
      ]);
      await invalidAt('/closer-1');
      await expect.poll(() => failureOf('/slow-closed-1')?.code).toBe('CLOSED_AFTER_INVALID');
      expect(failureOf('/slow-closed-1')).toEqual({
        kind: 'other',
        code: 'CLOSED_AFTER_INVALID',
        message: closedBefore,
      });
      expect(seen).toContain('GET /slow-closed-1');
    });

    it('says so when what follows gets no row of its own: bytes that are not HTTP, or a repeat', async () => {
      await rawExchange(backend.proxyPort, [
        `GET http://${target()}/slow-closed-2 HTTP/1.1\r\nHost: ${target()}\r\n\r\n`,
        'JUNK JUNK\r\n\r\n',
      ]);
      const repeat = `GET http://${target()}/slow-closed-3 HTTP/1.1\r\nHost: ${target()}\r\n`;
      await rawExchange(backend.proxyPort, [`${repeat}\r\n`, `${repeat}Bad Header: x\r\n\r\n`]);
      for (const p of ['/slow-closed-2', '/slow-closed-3']) {
        await expect.poll(() => failureOf(p)?.code).toBe('CLOSED_AFTER_INVALID');
        expect(failureOf(p)!.message).toBe(closedBefore);
        expect(rowsFor(p)).toHaveLength(1);
      }
    });

    it('keeps the status of a response already arriving, and says Wirescry closed it part way', async () => {
      const answer = await rawExchange(backend.proxyPort, [
        `GET http://${target()}/stream-closed HTTP/1.1\r\nHost: ${target()}\r\n\r\n`,
        'JUNK JUNK\r\n\r\n',
      ]);
      expect(answer).toMatch(/^HTTP\/1\.1 200/);
      await expect.poll(() => failureOf('/stream-closed')?.code).toBe('CLOSED_AFTER_INVALID');
      const row = latestExchange(client.messages, (e) => e.path === '/stream-closed')!;
      expect(row.status).toBe(200);
      expect(row.failure).toEqual({
        kind: 'other',
        code: 'CLOSED_AFTER_INVALID',
        partial: true,
        message:
          "Wirescry closed the connection part way through the response: what the client sent after this request, on the same connection, couldn't be read.",
      });
    });

    it('still says the client closed it when the client leaves, with nothing bad sent', async () => {
      await new Promise<void>((resolve) => {
        const socket = net.connect(backend.proxyPort, '127.0.0.1', () => {
          socket.write(`GET http://${target()}/slow-left HTTP/1.1\r\nHost: ${target()}\r\n\r\n`);
          setTimeout(() => socket.destroy(), 200);
        });
        socket.on('error', () => undefined);
        socket.on('close', () => resolve());
      });
      await expect.poll(() => failureOf('/slow-left')?.kind).toBe('client-closed');
      expect(failureOf('/slow-left')!.code).toBe('CLIENT_CLOSED');
    });

    /** Sends a request that waits, then `then` on the same connection, and returns the socket's end. */
    const waitThen = (path: string, then: (socket: net.Socket) => unknown): Promise<void> =>
      new Promise<void>((resolve) => {
        const socket = net.connect(backend.proxyPort, '127.0.0.1', () => {
          socket.write(`GET http://${target()}${path} HTTP/1.1\r\nHost: ${target()}\r\n\r\n`);
          setTimeout(() => then(socket), 200);
        });
        socket.on('error', () => undefined);
        socket.on('close', () => resolve());
        setTimeout(() => socket.destroy(), 3000);
      });

    it('still says the client closed it when the client resets the connection', async () => {
      await waitThen('/slow-reset', (socket) => socket.resetAndDestroy());
      await expect.poll(() => failureOf('/slow-reset')?.kind).toBe('client-closed');
      expect(failureOf('/slow-reset')!.code).toBe('CLIENT_CLOSED');
    });

    it('still says the client closed it part way when the client resets during the response', async () => {
      // Once the response has started coming back through Wirescry.
      await waitThen('/stream-reset', async (socket) => {
        await expect
          .poll(() => latestExchange(client.messages, (e) => e.path === '/stream-reset')?.status)
          .toBe(200);
        socket.resetAndDestroy();
      });
      await expect.poll(() => failureOf('/stream-reset')?.code).toBe('CLIENT_CLOSED');
      const row = latestExchange(client.messages, (e) => e.path === '/stream-reset')!;
      expect(row.status).toBe(200);
      expect(row.failure).toMatchObject({ kind: 'client-closed', partial: true });
    });

    it('still says the client closed it when the client sends half a request and leaves', async () => {
      await waitThen('/slow-half', (socket) => {
        socket.write(`GET http://${target()}/half HT`);
        setTimeout(() => socket.destroy(), 100);
      });
      await expect.poll(() => failureOf('/slow-half')?.kind).toBe('client-closed');
    });

    it('says Wirescry closed it after headers too large, and after a bad chunk in a later upload', async () => {
      await waitThen('/slow-then-431', (socket) =>
        socket.write(
          `GET http://${target()}/too-big HTTP/1.1\r\nHost: ${target()}\r\nCookie: c=${'a'.repeat(30 * 1024)}\r\n\r\n`,
        ),
      );
      await waitThen('/slow-then-chunk', (socket) =>
        socket.write(
          `POST http://${target()}/later-upload HTTP/1.1\r\nHost: ${target()}\r\nTransfer-Encoding: chunked\r\n\r\nZZZ\r\n`,
        ),
      );
      for (const p of ['/slow-then-431', '/slow-then-chunk']) {
        await expect.poll(() => failureOf(p)?.code).toBe('CLOSED_AFTER_INVALID');
      }
      expect((await invalidAt('/too-big')).status).toBe(431);
      await expect.poll(() => failureOf('/later-upload')?.code).toBe('HPE_INVALID_CHUNK_SIZE');
      expect(failureOf('/later-upload')!.kind).toBe('invalid');
    });

    it('says so when the good request and the junk come in one packet', async () => {
      await rawExchange(backend.proxyPort, [
        `GET http://${target()}/slow-one-packet HTTP/1.1\r\nHost: ${target()}\r\n\r\nJUNK JUNK\r\n\r\n`,
      ]);
      await expect.poll(() => failureOf('/slow-one-packet')?.code).toBe('CLOSED_AFTER_INVALID');
    });

    it('says so inside a TLS tunnel', async () => {
      const outer = await tunnelThroughProxy(backend.proxyPort, `localhost:${securePort}`);
      const inner = tls.connect({ socket: outer, servername: 'localhost', rejectUnauthorized: false });
      await new Promise((resolve) => inner.once('secureConnect', resolve));
      inner.on('error', () => undefined);
      inner.resume();
      inner.write(`GET /slow-tls-closed HTTP/1.1\r\nHost: localhost:${securePort}\r\n\r\n`);
      await new Promise((r) => setTimeout(r, 200));
      inner.write(`GET /tls-closer HTTP/1.1\r\nHost: localhost:${securePort}\r\nBad Header: x\r\n\r\n`);
      await expect.poll(() => failureOf('/slow-tls-closed')?.code).toBe('CLOSED_AFTER_INVALID');
      inner.destroy();
    });

    it('over an HTTP/2 proxy connection, a tunnel the client closes after junk in another says the client closed it', async () => {
      const session = http2.connect(`http://127.0.0.1:${backend.proxyPort}`);
      session.on('error', () => undefined);
      try {
        await new Promise((r) => session.once('connect', r));
        const open = () =>
          new Promise<http2.ClientHttp2Stream>((resolve) => {
            const stream = session.request({ ':method': 'CONNECT', ':authority': target() });
            stream.on('response', () => resolve(stream));
            stream.on('error', () => undefined);
          });
        const one = await open();
        const two = await open();
        one.resume();
        two.resume();
        one.write(`GET /very-slow-h2-tunnel HTTP/1.1\r\nHost: ${target()}\r\n\r\n`);
        await expect.poll(() => rowsFor('/very-slow-h2-tunnel').length).toBe(1);
        const junkRows = () =>
          new Set(
            exchangesIn(client.messages)
              .filter((e) => e.method === 'JUNK')
              .map((e) => e.id),
          ).size;
        const before = junkRows();
        two.write('JUNK JUNK\r\n\r\n');
        // The junk's own row is saved as the mark is set: from then, past the mark's 2 s.
        await expect.poll(junkRows).toBe(before + 1);
        await new Promise((r) => setTimeout(r, 2500));
        one.close(http2.constants.NGHTTP2_CANCEL);
        await expect.poll(() => failureOf('/very-slow-h2-tunnel')?.kind).toBe('client-closed');
      } finally {
        session.destroy();
      }
    });

    it('leaves a request waiting on another connection alone', async () => {
      const waiting = rawExchange(backend.proxyPort, [
        `GET http://${target()}/slow-other-conn HTTP/1.1\r\nHost: ${target()}\r\n\r\n`,
      ]);
      await new Promise((r) => setTimeout(r, 150));
      await rawExchange(backend.proxyPort, [
        `GET http://${target()}/closer-other HTTP/1.1\r\nHost: ${target()}\r\nBad Header: x\r\n\r\n`,
      ]);
      expect(await waiting).toMatch(/^HTTP\/1\.1 200/);
      await client.completed('/slow-other-conn');
      const row = latestExchange(client.messages, (e) => e.path === '/slow-other-conn')!;
      expect(row.status).toBe(200);
      expect(row.failure).toBeUndefined();
    });

    it('over HTTP/2, where only the bad stream ends, a stream the client cancels after it still says the client closed it', async () => {
      const session = http2.connect(`http://${target()}`, {
        createConnection: () => net.connect(backend.proxyPort, '127.0.0.1'),
      });
      session.on('error', () => undefined);
      try {
        const slow = session.request({ ':path': '/slow-h2-cancel', ':authority': target() });
        slow.on('error', () => undefined);
        slow.end();
        await new Promise((r) => setTimeout(r, 150));
        const bad = session.request({ ':path': '/h2-closer', ':authority': 'example.com:abc' });
        bad.on('error', () => undefined);
        bad.resume();
        bad.end();
        await invalidAt('/h2-closer');
        slow.close(http2.constants.NGHTTP2_CANCEL);
        await expect.poll(() => failureOf('/slow-h2-cancel')?.kind).toBe('client-closed');
      } finally {
        session.close();
      }
    });
  });

  it('shows a bad request that repeats an earlier, finished one on the same connection', async () => {
    const good = `GET http://${target()}/repeat-me HTTP/1.1\r\nHost: ${target()}\r\n\r\n`;
    const bad = `GET http://${target()}/repeat-me HTTP/1.1\r\nHost: ${target()}\r\nBad Header: x\r\n\r\n`;
    // The first is answered before the second is sent.
    await rawExchange(backend.proxyPort, [good, bad], 400);
    await settle('repeat');
    const rows = rowsFor('/repeat-me');
    expect(rows).toHaveLength(2);
    expect(
      rows.map((r) => latestExchange(client.messages, (e) => e.id === r.id)!.failure?.kind).sort(),
    ).toEqual(['invalid', undefined]);
  });

  it('adds no row for bytes after a body as long as its Content-Length', async () => {
    const before = rowCount();
    await rawExchange(backend.proxyPort, [
      `POST http://${target()}/long-body HTTP/1.1\r\nHost: ${target()}\r\nContent-Length: 5\r\n\r\nhello world`,
    ]);
    await settle('long-body');
    expect(rowsFor('/long-body')).toHaveLength(1);
    expect(rowCount()).toBe(before + 2);
  });

  it('marks the right request when two good ones were pipelined and the second has a bad chunk', async () => {
    const before = rowCount();
    await rawExchange(backend.proxyPort, [
      `GET http://${target()}/pipe-one HTTP/1.1\r\nHost: ${target()}\r\n\r\n` +
        `POST http://${target()}/pipe-two HTTP/1.1\r\nHost: ${target()}\r\nTransfer-Encoding: chunked\r\n\r\n`,
      'ZZZ\r\n',
    ]);
    await settle('pipe');
    expect(latestExchange(client.messages, (e) => e.path === '/pipe-one')).toMatchObject({ status: 200 });
    expect(latestExchange(client.messages, (e) => e.path === '/pipe-one')!.failure).toBeUndefined();
    expect(latestExchange(client.messages, (e) => e.path === '/pipe-two')!.failure).toMatchObject({
      kind: 'invalid',
      code: 'HPE_INVALID_CHUNK_SIZE',
    });
    expect(latestExchange(client.messages, (e) => e.path === '/pipe-two')!.failure!.message).toMatch(
      /^Wirescry couldn't read the rest of this request, so it stopped there:/,
    );
    expect(rowCount()).toBe(before + 3);
  });

  it('marks the upload, not a new row, when its bad chunk looks like a request of its own', async () => {
    const before = rowCount();
    await rawExchange(backend.proxyPort, [
      `POST http://${target()}/chunk-lookalike HTTP/1.1\r\nHost: ${target()}\r\nTransfer-Encoding: chunked\r\n\r\n`,
      `GET http://${target()}/lookalike-inner HTTP/1.1\r\nHost: ${target()}\r\n\r\n`,
    ]);
    await settle('lookalike');
    expect(latestExchange(client.messages, (e) => e.path === '/chunk-lookalike')!.failure).toMatchObject({
      kind: 'invalid',
      code: 'HPE_INVALID_CHUNK_SIZE',
    });
    expect(rowsFor('/lookalike-inner')).toEqual([]);
    expect(rowCount()).toBe(before + 2);
  });

  it('marks a bad chunk inside a TLS tunnel on the one request', async () => {
    const before = rowCount();
    const outer = await tunnelThroughProxy(backend.proxyPort, `localhost:${securePort}`);
    const inner = tls.connect({ socket: outer, servername: 'localhost', rejectUnauthorized: false });
    await new Promise((resolve) => inner.once('secureConnect', resolve));
    inner.on('error', () => undefined);
    inner.write(
      `POST /tls-chunk HTTP/1.1\r\nHost: localhost:${securePort}\r\nTransfer-Encoding: chunked\r\n\r\n`,
    );
    await new Promise((r) => setTimeout(r, 150));
    inner.write('ZZZ\r\n');
    await new Promise((r) => setTimeout(r, 300));
    inner.destroy();
    await settle('tls-chunk');
    expect(rowsFor('/tls-chunk')).toHaveLength(1);
    expect(latestExchange(client.messages, (e) => e.path === '/tls-chunk')!.failure).toMatchObject({
      kind: 'invalid',
      code: 'HPE_INVALID_CHUNK_SIZE',
    });
    expect(rowCount()).toBe(before + 2);
  });

  it('over an HTTP/2 proxy connection, marks neither of two uploads when it cannot tell whose chunk was bad', async () => {
    const session = http2.connect(`http://127.0.0.1:${backend.proxyPort}`);
    session.on('error', () => undefined);
    try {
      await new Promise((r) => session.once('connect', r));
      const open = () =>
        new Promise<http2.ClientHttp2Stream>((resolve) => {
          const stream = session.request({ ':method': 'CONNECT', ':authority': target() });
          stream.on('response', () => resolve(stream));
          stream.on('error', () => undefined);
        });
      const one = await open();
      const two = await open();
      one.on('data', () => undefined);
      two.on('data', () => undefined);
      const head = (p: string) =>
        `POST ${p} HTTP/1.1\r\nHost: ${target()}\r\nTransfer-Encoding: chunked\r\n\r\n`;
      one.write(head('/h2-up-one'));
      two.write(head('/h2-up-two'));
      await expect.poll(() => rowsFor('/h2-up-').length).toBe(2);
      two.write('ZZZ\r\n');
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      session.destroy();
    }
    await settle('h2-uploads');
    for (const p of ['/h2-up-one', '/h2-up-two'])
      expect(latestExchange(client.messages, (e) => e.path === p)!.failure?.kind).not.toBe('invalid');
    expect(exchangesIn(client.messages).some((e) => e.method === 'ZZZ')).toBe(false);
  });

  it('over an HTTP/2 proxy connection, leaves an upload alone when another tunnel sends bytes that are not HTTP', async () => {
    const session = http2.connect(`http://127.0.0.1:${backend.proxyPort}`);
    session.on('error', () => undefined);
    let got = '';
    try {
      await new Promise((r) => session.once('connect', r));
      const open = () =>
        new Promise<http2.ClientHttp2Stream>((resolve) => {
          const stream = session.request({ ':method': 'CONNECT', ':authority': target() });
          stream.on('response', () => resolve(stream));
          stream.on('error', () => undefined);
        });
      const one = await open();
      const two = await open();
      one.on('data', (d: Buffer) => (got += d.toString('latin1')));
      two.on('data', () => undefined);
      one.write(`POST /h2-upload-kept HTTP/1.1\r\nHost: ${target()}\r\nTransfer-Encoding: chunked\r\n\r\n`);
      await expect.poll(() => rowsFor('/h2-upload-kept').length).toBe(1);
      two.write(Buffer.from([0, 1, 2, 3, 13, 10, 13, 10]));
      await new Promise((r) => setTimeout(r, 300));
      one.write('5\r\nhello\r\n0\r\n\r\n');
      await expect.poll(() => got, { timeout: 3000 }).toMatch(/^HTTP\/1\.1 200/);
    } finally {
      session.destroy();
    }
    await expect
      .poll(() => latestExchange(client.messages, (e) => e.path === '/h2-upload-kept')?.status)
      .toBe(200);
    await settle('h2-upload-kept');
    const row = latestExchange(client.messages, (e) => e.path === '/h2-upload-kept')!;
    expect(row.status).toBe(200);
    expect(row.failure).toBeUndefined();
  });

  it('over an HTTP/2 proxy connection, marks neither tunnel when a bad request comes on another', async () => {
    const session = http2.connect(`http://127.0.0.1:${backend.proxyPort}`);
    session.on('error', () => undefined);
    try {
      await new Promise((r) => session.once('connect', r));
      const open = () =>
        new Promise<http2.ClientHttp2Stream>((resolve) => {
          const stream = session.request({ ':method': 'CONNECT', ':authority': target() });
          stream.on('response', () => resolve(stream));
          stream.on('error', () => undefined);
        });
      const one = await open();
      const two = await open();
      let got = '';
      one.on('data', (d: Buffer) => (got += d.toString('latin1')));
      two.on('data', () => undefined);
      one.write(`GET /slow-h2-one HTTP/1.1\r\nHost: ${target()}\r\n\r\n`);
      await new Promise((r) => setTimeout(r, 200));
      two.write(`GET /h2-two-bad HTTP/1.1\r\nHost: ${target()}\r\nBad Header: x\r\n\r\n`);
      await expect.poll(() => got, { timeout: 3000 }).toMatch(/^HTTP\/1\.1 200/);
      await invalidAt('/h2-two-bad');
      await expect
        .poll(() => latestExchange(client.messages, (e) => e.path === '/slow-h2-one')?.status)
        .toBe(200);
      expect(latestExchange(client.messages, (e) => e.path === '/slow-h2-one')!.failure).toBeUndefined();
    } finally {
      session.destroy();
    }
  });

  it.each([
    ['text that is not HTTP', ['NOT HTTP AT ALL\r\n\r\n']],
    ['an SSH banner', ['SSH-2.0-OpenSSH_9.6\r\n']],
    ['binary bytes', [Buffer.from([0, 1, 2, 3, 0x16, 3, 1, 0, 9, 10, 13, 10, 13, 10])]],
    ['a method with no host', ['AUTH hunter2secret HTTP/1.1\r\n\r\n']],
    ['a request cut off part way through its head', ['GET http://example.com/ HTTP/1.1\r\nHost: exa']],
    ['nothing at all', []],
  ])('shows nothing for %s', async (name, chunks) => {
    const before = rowCount();
    await rawExchange(backend.proxyPort, chunks as (string | Buffer)[]);
    await settle(`nothing-${name.replace(/\W+/g, '-')}`);
    expect(rowCount()).toBe(before + 1);
    expect(
      exchangesIn(client.messages).some((e) => e.failure?.kind === 'invalid' && e.path.includes('hunter2')),
    ).toBe(false);
  });

  it('keeps at most 2,000 characters of a very long path', async () => {
    const longPath = `/long-${'p'.repeat(50_000)}`;
    await rawExchange(backend.proxyPort, [
      `GET http://${target()}${longPath} HTTP/1.1\r\nHost: ${target()}\r\nBad Header: x\r\n\r\n`,
    ]);
    const row = await invalidAt('/long-');
    expect(row.path.length).toBe(MAX_PATH);
    expect(row.url.length).toBeLessThan(MAX_PATH + 100);
  });

  it("caps the reason when it quotes a long request path that isn't one", async () => {
    // Not http or https, so Mockttp refuses the path and quotes it in its message, whole.
    const long = `ftp://user:pw@127.0.0.1/long-reason-${'r'.repeat(5000)}`;
    const answer = await rawExchange(backend.proxyPort, [
      `GET ${long} HTTP/1.1\r\nHost: long-reason.test\r\n\r\n`,
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const pick = (e: ExchangeSummary) => e.host === 'long-reason.test';
    await expect.poll(() => latestExchange(client.messages, pick)?.failure?.kind).toBe('invalid');
    const row = latestExchange(client.messages, pick)!;
    expect(row.failure!.code).toBe('PREPROCESSING_FAILED');
    // Without its user name and password: an Invalid row's reason leaves them out.
    const shown = long.replace('user:pw@', '');
    expect(row.failure!.message).toBe(
      `Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid request path: ${shown.slice(0, MAX_QUOTED - 'Invalid request path: '.length)}…).`,
    );
    expect(row.failure!.message).not.toContain('user:pw');
    expect(row.failure!.message).not.toContain('r'.repeat(MAX_QUOTED));
    expect(row.failure!.detail).toBeUndefined();
  });

  it('shows the path of a target Node refused without its user name and password', async () => {
    await rawExchange(backend.proxyPort, [
      'GET http:/user:hunter2@127.0.0.1/userinfo-path HTTP/1.1\r\nHost: pathcreds.test\r\n\r\n',
    ]);
    const pick = (e: ExchangeSummary) => e.host === 'pathcreds.test';
    await expect.poll(() => latestExchange(client.messages, pick)?.failure?.kind).toBe('invalid');
    const row = latestExchange(client.messages, pick)!;
    expect(row).toMatchObject({
      path: '/http:/127.0.0.1/userinfo-path',
      url: 'http://pathcreds.test/http:/127.0.0.1/userinfo-path',
    });
    expect(JSON.stringify(row)).not.toContain('hunter2');
  });

  it('shows no user name or password as the host of a URL whose host parsers disagree on', async () => {
    // A browser reads "user" as the host (a backslash ends it) and "pw" as its port; another parser
    // reads the host after the "@".
    await rawExchange(backend.proxyPort, [
      'GET http://user:hunter2\\@127.0.0.1:abc/doubt HTTP/1.1\r\nHost: doubt.test\r\n\r\n',
    ]);
    const pick = (e: ExchangeSummary) => e.host === 'doubt.test';
    await expect.poll(() => latestExchange(client.messages, pick)?.failure?.kind).toBe('invalid');
    const row = latestExchange(client.messages, pick)!;
    expect(row).toMatchObject({ host: 'doubt.test', path: '/' });
    expect(JSON.stringify(row)).not.toContain('hunter2');
    expect(exchangesIn(client.messages).some((e) => e.host.startsWith('user'))).toBe(false);

    // With a third slash before it, which a browser skips: Node reads this one, and Mockttp refuses it.
    await rawExchange(backend.proxyPort, [
      'GET http:///user:12345\\@127.0.0.1/doubt-slash HTTP/1.1\r\nHost: doubt-slash.test\r\n\r\n',
    ]);
    const slashed = (e: ExchangeSummary) => e.host === 'doubt-slash.test';
    await expect.poll(() => latestExchange(client.messages, slashed)?.failure?.kind).toBe('invalid');
    expect(latestExchange(client.messages, slashed)).toMatchObject({ host: 'doubt-slash.test', path: '/' });
    expect(exchangesIn(client.messages).some((e) => e.host.startsWith('user'))).toBe(false);

    // With no Host header (HTTP/1.0), Mockttp's destination is the host a browser reads: no row.
    // Then one that is shown, so this one's row would be there by now.
    await rawExchange(backend.proxyPort, ['GET http:///user:12345\\@127.0.0.1/doubt-none HTTP/1.0\r\n\r\n']);
    // And a backslash among them, which Node refuses itself: no host from the URL either.
    await rawExchange(backend.proxyPort, [
      'GET http://\\/user:12345\\@127.0.0.1/doubt-none HTTP/1.0\r\n\r\n',
    ]);
    await rawExchange(backend.proxyPort, [
      'GET http:///127.0.0.1/doubt-after HTTP/1.1\r\nHost: doubt-after.test\r\nBad Header: x\r\n\r\n',
    ]);
    await expect.poll(() => rowsFor('/doubt-after').length).toBeGreaterThan(0);
    expect(exchangesIn(client.messages).some((e) => e.host.startsWith('user'))).toBe(false);
    expect(rowsFor('/@127.0.0.1')).toEqual([]);
  });

  it("leaves a URL's user name and password out of the reason, and keeps the rest of it", async () => {
    const answer = await rawExchange(backend.proxyPort, [
      'GET ftp://user:hunter2@127.0.0.1/creds?q=1 HTTP/1.1\r\nHost: creds.test\r\n\r\n',
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const pick = (e: ExchangeSummary) => e.host === 'creds.test';
    await expect.poll(() => latestExchange(client.messages, pick)?.failure?.kind).toBe('invalid');
    const row = latestExchange(client.messages, pick)!;
    expect(row.failure!.message).toBe(
      "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid request path: ftp://127.0.0.1/creds?q=1).",
    );
    expect(JSON.stringify(row)).not.toContain('hunter2');
  });

  it('replaces a tab, the one control character HTTP lets through, in the port the reason quotes', async () => {
    const answer = await rawExchange(backend.proxyPort, [
      'GET /tab-port HTTP/1.1\r\nHost: a\tb:x\ty\r\n\r\n',
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/tab-port');
    expect(row.failure!.message).toBe(
      "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid port: x\uFFFDy).",
    );
  });

  it('replaces C1 controls (U+0080 to U+009F, sent as UTF-8) in the headers, host and reason', async () => {
    // A bad header makes Node refuse the request, and Mockttp's own guess at it reads it one byte to a
    // character (Wirescry's patch), which Wirescry reads back as UTF-8. A request Node parsed and
    // Mockttp refused: see the next test.
    const utf8 = (text: string) => Buffer.from(text, 'utf8');
    const answer = await rawExchange(backend.proxyPort, [
      utf8(
        `GET http://${target()}/c1-headers HTTP/1.1\r\nHost: ${target()}\r\nX-C1: a\u0080b\u0085c\u009fd~e\u00a0f\u00e9g\r\nBad Header: x\r\n\r\n`,
      ),
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/c1-headers');
    const detail = await client.send<{ requestHeaders: [string, string][] }>({
      command: 'getExchange',
      exchangeId: row.id,
    });
    // The C1 bytes are replaced; ~, the no-break space and é either side of them are kept.
    expect(detail.requestHeaders).toContainEqual(['X-C1', 'a\uFFFDb\uFFFDc\uFFFDd~e\u00a0f\u00e9g']);

    const host = await rawExchange(backend.proxyPort, [
      utf8('GET /c1-host HTTP/1.1\r\nHost: a\u0085.test\r\nBad Header: x\r\n\r\n'),
    ]);
    expect(host).toMatch(/^HTTP\/1\.1 400/);
    expect((await invalidAt('/c1-host')).host).toBe('a\uFFFD.test');

    const port = await rawExchange(backend.proxyPort, [
      utf8('GET /c1-port HTTP/1.1\r\nHost: a:x\u0085y\u009f\u00e9\r\n\r\n'),
    ]);
    expect(port).toMatch(/^HTTP\/1\.1 400/);
    expect((await invalidAt('/c1-port')).failure!.message).toBe(
      // The port read back as UTF-8 (Wirescry's Mockttp patch "Host as sent in UTF-8"), and each C1
      // control replaced.
      "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid port: x\uFFFDy\uFFFD\u00e9).",
    );
  });

  it('replaces characters a person does not see in the headers and host, so a row shows what was sent', async () => {
    // Mockttp's guess reads header values one byte to a character, and Wirescry reads them back as
    // UTF-8, so any character can arrive in them; it puts the Host header's value in the URL it gives.
    const utf8 = (text: string) => Buffer.from(text, 'utf8');
    const hidden = '\u202e\u200b\u00ad\u2066\u200d\u{E0041}\ufeff\u061c\u2028';
    const answer = await rawExchange(backend.proxyPort, [
      utf8(
        `GET http://${target()}/hidden-headers HTTP/1.1\r\nHost: ${target()}\r\nX-Hidden: a${hidden}b\r\nX-Seen: v\u00a0é\u05d0\u{1F600}\u4e2d\r\nBad Header: x\r\n\r\n`,
      ),
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/hidden-headers');
    const detail = await client.send<{ requestHeaders: [string, string][] }>({
      command: 'getExchange',
      exchangeId: row.id,
    });
    expect(detail.requestHeaders).toContainEqual(['X-Hidden', `a${'\uFFFD'.repeat(9)}b`]);
    expect(detail.requestHeaders).toContainEqual(['X-Seen', 'v\u00a0é\u05d0\u{1F600}\u4e2d']);

    // "evil" and an override: the rest would show reversed, so the row would read evilgoogle.com.
    const spoof = await rawExchange(backend.proxyPort, [
      utf8('GET /hidden-host HTTP/1.1\r\nHost: evil\u202emoc.elgoog\r\nBad Header: x\r\n\r\n'),
    ]);
    expect(spoof).toMatch(/^HTTP\/1\.1 400/);
    const spoofed = await invalidAt('/hidden-host');
    expect(spoofed).toMatchObject({
      host: 'evil\uFFFDmoc.elgoog',
      url: 'http://evil\uFFFDmoc.elgoog/hidden-host',
    });
    const spoofedDetail = await client.send<{ destination?: unknown }>({
      command: 'getExchange',
      exchangeId: spoofed.id,
    });
    expect(spoofedDetail.destination).toBeUndefined();

    const absolute = await rawExchange(backend.proxyPort, [
      utf8(
        'GET http://a\u200bb-abs.test/hidden-absolute HTTP/1.1\r\nHost: a\u200bb-abs.test\r\nBad Header: x\r\n\r\n',
      ),
    ]);
    expect(absolute).toMatch(/^HTTP\/1\.1 400/);
    // The URL's host is refused, and Mockttp reads the request line one byte to a character, so it
    // isn't the Host header's as read: the host is the header's, and the path /.
    expect(await invalidOn('a\uFFFDb-abs.test')).toMatchObject({ path: '/' });

    // URL would drop a soft hyphen from the host, which would then read google.com.
    const dropped = await rawExchange(backend.proxyPort, [
      utf8('GET /hidden-dropped HTTP/1.1\r\nHost: goo\u00adgle.com\r\nBad Header: x\r\n\r\n'),
    ]);
    expect(dropped).toMatch(/^HTTP\/1\.1 400/);
    expect(await invalidAt('/hidden-dropped')).toMatchObject({
      host: 'goo\uFFFDgle.com',
      url: 'http://goo\uFFFDgle.com/hidden-dropped',
    });

    // A visible host outside ASCII is still a row's host, as punycode.
    const visibleHost = await rawExchange(backend.proxyPort, [
      utf8('GET /visible-host HTTP/1.1\r\nHost: café.test\r\nBad Header: x\r\n\r\n'),
    ]);
    expect(visibleHost).toMatch(/^HTTP\/1\.1 400/);
    expect((await invalidAt('/visible-host')).host).toBe('xn--caf-dma.test');
  });

  it('shows a name outside ASCII as punycode, and no name IDNA or a % escape would turn into another', async () => {
    const utf8 = (text: string) => Buffer.from(text, 'utf8');
    // Cyrillic o twice: as sent, it would look like google.com.
    const cyrillic = await rawExchange(backend.proxyPort, [
      utf8('GET /glyph-cyrillic HTTP/1.1\r\nHost: g\u043e\u043egle.com\r\nBad Header: x\r\n\r\n'),
    ]);
    expect(cyrillic).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/glyph-cyrillic');
    expect(row).toMatchObject({ host: 'xn--ggle-55da.com', url: 'http://xn--ggle-55da.com/glyph-cyrillic' });
    const detail = await client.send<{ destination?: { hostname: string } }>({
      command: 'getExchange',
      exchangeId: row.id,
    });
    expect(detail.destination?.hostname).toBe('xn--ggle-55da.com');

    // URL maps these to ASCII hosts (o and a for \u00ba and \u00aa, full-width letters, the
    // ideographic full stop, % escapes): each would read as google.com or apple.com. No row.
    for (const [p, host] of [
      ['/glyph-ordinal', 'g\u00ba\u00bagle.com'],
      ['/glyph-feminine', '\u00aapple.com'],
      ['/glyph-fullwidth', '\uff47\uff4f\uff4f\uff47\uff4c\uff45.com'],
      ['/glyph-stop', 'google\u3002com'],
      ['/glyph-percent', '%67oogle.com'],
    ] as const) {
      const answer = await rawExchange(backend.proxyPort, [
        utf8(`GET ${p} HTTP/1.1\r\nHost: ${host}\r\nBad Header: x\r\n\r\n`),
      ]);
      expect(answer).toMatch(/^HTTP\/1\.1 400/);
    }
    // The same in an absolute URL, with a Host header to fall back on.
    const absolute = await rawExchange(backend.proxyPort, [
      utf8(
        'GET http://g%C2%BA%C2%BAgle.com/glyph-absolute HTTP/1.1\r\nHost: glyph-abs.test\r\nBad Header: x\r\n\r\n',
      ),
    ]);
    expect(absolute).toMatch(/^HTTP\/1\.1 400/);
    // The Host header's host, and not the URL's path on it.
    expect(await invalidOn('glyph-abs.test')).toMatchObject({ path: '/' });
    for (const p of [
      '/glyph-ordinal',
      '/glyph-feminine',
      '/glyph-fullwidth',
      '/glyph-stop',
      '/glyph-percent',
    ])
      expect(rowsFor(p)).toEqual([]);

    // An ASCII URL is still read by URL, which tidies it: the scheme and host in lower case, and
    // dot segments resolved.
    const ascii = await rawExchange(backend.proxyPort, [
      `GET HTTP://Glyph-Ascii.TEST/x/../glyph-ascii HTTP/1.1\r\nBad Header: x\r\n\r\n`,
    ]);
    expect(ascii).toMatch(/^HTTP\/1\.1 400/);
    expect(await invalidAt('/glyph-ascii')).toMatchObject({ host: 'glyph-ascii.test', path: '/glyph-ascii' });
  });

  it("keeps each byte of a refused request's first line, so a byte can't turn into another letter", async () => {
    // Node refuses any byte from 0x80 in a request's first line. Mockttp's guess read that line as
    // 'ascii', which clears each byte's top bit: 0xE7 read as "g", so the row read google.com.
    const latin1 = (text: string) => Buffer.from(text, 'latin1');
    const noHost = await rawExchange(backend.proxyPort, [
      latin1('GET http://goo\xe7le.com/line-e7 HTTP/1.1\r\nBad Header: x\r\n\r\n'),
    ]);
    expect(noHost).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/line-e7');
    // gooçle.com, as punycode: not google.com.
    expect(row).toMatchObject({ host: 'xn--goole-0ra.com', url: 'http://xn--goole-0ra.com/line-e7' });
    const detail = await client.send<{ destination?: { hostname: string } }>({
      command: 'getExchange',
      exchangeId: row.id,
    });
    expect(detail.destination?.hostname).toBe('xn--goole-0ra.com');

    // The URL's host is the row's host even with a Host header, as before.
    const withHost = await rawExchange(backend.proxyPort, [
      latin1(`GET http://goo\xe7le.com/line-e7-host HTTP/1.1\r\nHost: ${target()}\r\n\r\n`),
    ]);
    expect(withHost).toMatch(/^HTTP\/1\.1 400/);
    expect((await invalidAt('/line-e7-host')).host).toBe('xn--goole-0ra.com');

    // In the path: 0xF0 0xE1 read as "pa".
    const inPath = await rawExchange(backend.proxyPort, [
      latin1(`GET /line-path-\xf0\xe1 HTTP/1.1\r\nHost: ${target()}\r\n\r\n`),
    ]);
    expect(inPath).toMatch(/^HTTP\/1\.1 400/);
    expect(await invalidAt('/line-path-')).toMatchObject({ host: target(), path: '/line-path-\u00f0\u00e1' });

    // 0xAD (a soft hyphen) read as "-". Now it is a hidden character: with a Host header the row
    // takes that host; with none, there's no host to show and no row.
    const shy = await rawExchange(backend.proxyPort, [
      latin1('GET http://local\xadhost/line-shy HTTP/1.1\r\nHost: line-shy.test\r\n\r\n'),
    ]);
    expect(shy).toMatch(/^HTTP\/1\.1 400/);
    // That host, with path /: the URL's path isn't a path on it.
    expect(await invalidOn('line-shy.test')).toMatchObject({ path: '/' });
    const shyAlone = await rawExchange(backend.proxyPort, [
      latin1('GET http://local\xadhost/line-shy-alone HTTP/1.1\r\nBad Header: x\r\n\r\n'),
    ]);
    expect(shyAlone).toMatch(/^HTTP\/1\.1 400/);
    // A row after it shows the event was handled; the one before it never came.
    await rawExchange(backend.proxyPort, [
      `GET /line-after HTTP/1.1\r\nHost: ${target()}\r\nBad Header: x\r\n\r\n`,
    ]);
    await invalidAt('/line-after');
    expect(rowsFor('/line-shy-alone')).toEqual([]);
  });

  it('replaces a lone byte 0x80 to 0x9F in a request Node parsed, where it arrives as a C1 control', async () => {
    // Node parses this one; Mockttp refuses its port and reports Node's request, one byte to a character.
    const answer = await rawExchange(backend.proxyPort, [
      Buffer.from('GET /c1-lone HTTP/1.1\r\nHost: a\x85b:x\x9fy\xe9\r\nX-C1: p\x80q\xa0r\r\n\r\n', 'latin1'),
    ]);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    const row = await invalidAt('/c1-lone');
    // The port's \u00e9 too: a port can't hold characters outside ASCII that could read as a name.
    expect(row.host).toBe('a\uFFFDb:x\uFFFDy\uFFFD');
    expect(row.failure!.message).toBe(
      "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid port: x\uFFFDy\u00e9).",
    );
    const detail = await client.send<{ requestHeaders: [string, string][] }>({
      command: 'getExchange',
      exchangeId: row.id,
    });
    expect(detail.requestHeaders).toContainEqual(['X-C1', 'p\uFFFDq\u00a0r']);
  });

  it('replaces a C1 control in an HTTP/2 path, which carries its bytes one to a character', async () => {
    const session = http2.connect('http://example.com', {
      createConnection: () => net.connect(backend.proxyPort, '127.0.0.1'),
    });
    session.on('error', () => undefined);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = session.request({
          ':method': 'GET',
          ':path': '/h2-c1-\u0085x\u009fy~\u00a0z',
          ':authority': 'example.com:abc',
        });
        req.on('response', (h) => resolve(Number(h[':status'])));
        req.on('error', reject);
        req.resume();
        req.end();
      });
      expect(status).toBe(400);
    } finally {
      session.close();
    }
    const row = await invalidAt('/h2-c1-');
    expect(row).toMatchObject({ httpVersion: '2.0', path: '/h2-c1-\uFFFDx\uFFFDy~\u00a0z', status: 400 });
  });

  it('records nothing while recording is paused, and again once it resumes', async () => {
    await client.send({ command: 'setPaused', paused: true });
    try {
      await rawExchange(backend.proxyPort, [
        `GET http://${target()}/while-paused HTTP/1.1\r\nHost: ${target()}\r\nBad Header: x\r\n\r\n`,
      ]);
      await new Promise((r) => setTimeout(r, 500));
      expect(rowsFor('/while-paused')).toEqual([]);
    } finally {
      await client.send({ command: 'setPaused', paused: false });
    }
    await rawExchange(backend.proxyPort, [
      `GET http://${target()}/after-paused HTTP/1.1\r\nHost: ${target()}\r\nBad Header: x\r\n\r\n`,
    ]);
    await invalidAt('/after-paused');
    expect(rowsFor('/while-paused')).toEqual([]);
  });

  describe('a bad head that arrives in more than one read', () => {
    // Node refuses it in a later chunk, and Mockttp read only that chunk: no method, so no row.
    // Wirescry's patch (scripts/patch-mockttp.mjs, "whole heads") gives Mockttp the whole head.
    const pieces = (text: string, size: number): string[] =>
      text.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g'))!;
    const bigHead = (p: string, host = target()) =>
      `GET http://${host}${p} HTTP/1.1\r\nHost: ${host}\r\nX-Small: 1\r\nCookie: ${'c'.repeat(40_000)}\r\nX-After: 2\r\n\r\n`;
    const headersOf = async (row: ExchangeSummary) =>
      (
        await client.send<{ requestHeaders: [string, string][] }>({
          command: 'getExchange',
          exchangeId: row.id,
        })
      ).requestHeaders;

    // What a row of bigHead shows: the headers before the cookie, and nothing of the cookie or after
    // it, even when Node raised an error again for each later read in the same tick.
    const expectCutBeforeCookie = async (row: ExchangeSummary) => {
      const headers = await headersOf(row);
      expect(headers).toContainEqual(['X-Small', '1']);
      expect(headers.map(([n]) => n)).not.toContain('Cookie');
      expect(headers.map(([n]) => n)).not.toContain('X-After');
      for (const [name] of headers) expect(name.length).toBeLessThan(100);
    };

    it('shows headers too large as 431 when they came in two reads', async () => {
      const head = bigHead('/split-big-two');
      const answer = await rawExchange(
        backend.proxyPort,
        [head.slice(0, 10_000), head.slice(10_000)],
        50,
        false,
        10_000,
      );
      expect(answer).toMatch(refusedPartWay);
      const row = await invalidAt('/split-big-two');
      expect(row).toMatchObject({ method: 'GET', host: target(), status: 431 });
      expect(row.failure).toMatchObject({ kind: 'invalid', code: 'HPE_HEADER_OVERFLOW' });
      expect(row.failure!.message).toMatch(headersCutNote);
      // The cookie was cut part way: it isn't shown cut, as if it were whole.
      await expectCutBeforeCookie(row);
    });

    it('shows them when they came in pieces the size of network packets', async () => {
      const answer = await rawExchange(
        backend.proxyPort,
        pieces(bigHead('/split-big-packets'), 1460),
        5,
        true,
      );
      expect(answer).toMatch(refusedPartWay);
      const row = await invalidAt('/split-big-packets');
      expect(row).toMatchObject({ method: 'GET', host: target(), status: 431 });
      expect(await headersOf(row)).toContainEqual(['X-Small', '1']);
    });

    it('shows no header cut part way, and says they were cut, when many headers came in pieces', async () => {
      // Every header shown is whole, and the row says the rest weren't shown: Node refuses a head
      // once its request line, names and values pass 16 KB, and the head is given up to its last
      // whole line, so either note can be the one.
      const many = Array.from(
        { length: 1200 },
        (_, i) => `X-H${String(i).padStart(4, '0')}: ${'v'.repeat(8)}\r\n`,
      ).join('');
      const head = `GET http://${target()}/split-many HTTP/1.1\r\nHost: ${target()}\r\n${many}\r\n`;
      const answer = await rawExchange(backend.proxyPort, pieces(head, 1460), 2, true);
      expect(answer).toMatch(refusedPartWay);
      const row = await invalidAt('/split-many');
      expect(row).toMatchObject({ method: 'GET', host: target(), status: 431 });
      expect(row.failure!.message).toMatch(headersCutNote);
      const headers = (await headersOf(row)).filter(([n]) => n.startsWith('X-H'));
      expect(headers.length).toBeGreaterThan(500);
      expect(headers.length).toBeLessThan(1200);
      for (const [name, value] of headers) {
        expect(name).toMatch(/^X-H\d{4}$/);
        expect(value).toBe('v'.repeat(8));
      }
    });

    it('shows a bad header that came in a later read than the request line', async () => {
      const answer = await rawExchange(
        backend.proxyPort,
        [
          `GET http://${target()}/split-bad HTTP/1.1\r\nHost: ${target()}\r\nX-Pad: ${'p'.repeat(10_000)}\r\n`,
          'Bad Header: x\r\n\r\n',
        ],
        100,
      );
      expect(answer).toMatch(/^HTTP\/1\.1 400/);
      const row = await invalidAt('/split-bad');
      expect(row).toMatchObject({ method: 'GET', host: target(), status: 400 });
      expect(row.failure).toMatchObject({ kind: 'invalid', code: 'HPE_INVALID_HEADER_TOKEN' });
    });

    it('shows one after a good request and a request with a body on the same connection', async () => {
      const body = 'b'.repeat(30_000);
      const head = bigHead('/split-ka-big');
      const answer = await rawExchange(
        backend.proxyPort,
        [
          `GET http://${target()}/split-ka-good HTTP/1.1\r\nHost: ${target()}\r\n\r\n`,
          `POST http://${target()}/split-ka-post HTTP/1.1\r\nHost: ${target()}\r\nContent-Length: ${body.length}\r\n\r\n`,
          ...pieces(body, 7000),
          head.slice(0, 10_000),
          head.slice(10_000),
        ],
        80,
        false,
        10_000,
      );
      // Each answer follows the last one's body directly. The 431 can be lost to a reset (see
      // refusedPartWay); the two 200s came long before it.
      const answers = answer.match(/HTTP\/1\.1 \d+/g);
      expect(answers?.slice(0, 2)).toEqual(['HTTP/1.1 200', 'HTTP/1.1 200']);
      expect([['HTTP/1.1 431'], []]).toContainEqual(answers?.slice(2));
      const row = await invalidAt('/split-ka-big');
      expect(row).toMatchObject({ method: 'GET', host: target(), status: 431 });
      const post = latestExchange(client.messages, (e) => e.path === '/split-ka-post')!;
      expect(post).toMatchObject({ method: 'POST', status: 200 });
      expect(post.failure).toBeUndefined();
    });

    it('shows one inside a TLS tunnel, and the tunnel still works for a good request first', async () => {
      const outer = await tunnelThroughProxy(backend.proxyPort, `localhost:${securePort}`);
      const inner = tls.connect({ socket: outer, servername: 'localhost', rejectUnauthorized: false });
      await new Promise((resolve) => inner.once('secureConnect', resolve));
      inner.on('error', () => undefined);
      let got = '';
      inner.setEncoding('latin1');
      inner.on('data', (d: string) => (got += d));
      inner.write(`GET /split-tls-good HTTP/1.1\r\nHost: localhost:${securePort}\r\n\r\n`);
      await expect.poll(() => got).toMatch(/^HTTP\/1\.1 200[\s\S]*ok$/);
      const head = bigHead('/split-tls-big', `localhost:${securePort}`).replace(
        `http://localhost:${securePort}/split-tls-big`,
        '/split-tls-big',
      );
      inner.write(head.slice(0, 10_000));
      await new Promise((r) => setTimeout(r, 100));
      inner.write(head.slice(10_000));
      await expect.poll(() => got).toMatch(/HTTP\/1\.1 431/);
      inner.destroy();
      const row = await invalidAt('/split-tls-big');
      expect(row).toMatchObject({ method: 'GET', host: `localhost:${securePort}`, status: 431 });
      await expectCutBeforeCookie(row);
    });

    it('shows no cookie text as a header when a TLS head too large came in one write', async () => {
      // One write is three TLS records, read in one tick: Node raises an error for each.
      const outer = await tunnelThroughProxy(backend.proxyPort, `localhost:${securePort}`);
      const inner = tls.connect({ socket: outer, servername: 'localhost', rejectUnauthorized: false });
      await new Promise((resolve) => inner.once('secureConnect', resolve));
      inner.on('error', () => undefined);
      let got = '';
      inner.setEncoding('latin1');
      inner.on('data', (d: string) => (got += d));
      inner.write(
        bigHead('/split-tls-once', `localhost:${securePort}`).replace(
          `http://localhost:${securePort}/split-tls-once`,
          '/split-tls-once',
        ),
      );
      await expect.poll(() => got).toMatch(/^HTTP\/1\.1 431/);
      inner.destroy();
      const row = await invalidAt('/split-tls-once');
      expect(row).toMatchObject({ method: 'GET', host: `localhost:${securePort}`, status: 431 });
      await expectCutBeforeCookie(row);
    });

    it('shows no cookie text as a header when a plain head over 64 KB came in one write', async () => {
      const head = bigHead('/split-plain-once').replace('c'.repeat(40_000), 'c'.repeat(150_000));
      const answer = await rawExchange(backend.proxyPort, [head], 50, false, 10_000);
      expect(answer).toMatch(refusedPartWay);
      const row = await invalidAt('/split-plain-once');
      expect(row).toMatchObject({ method: 'GET', host: target(), status: 431 });
      await expectCutBeforeCookie(row);
    });

    it('says only that headers after 16 KB aren\u2019t shown when a long URL made the head too large', async () => {
      // Node counts the request line toward its 16 KB too: every header here is shown.
      const p = `/split-long-url-${'u'.repeat(12_000)}`;
      const head = `GET http://${target()}${p} HTTP/1.1\r\nHost: ${target()}\r\nX-A: ${'a'.repeat(5000)}\r\nX-B: 1\r\n\r\n`;
      const answer = await rawExchange(backend.proxyPort, [head], 50, false, 10_000);
      expect(answer).toMatch(refusedPartWay);
      const row = await invalidAt('/split-long-url-');
      expect(row).toMatchObject({ method: 'GET', host: target(), status: 431 });
      expect(row.failure!.message).toMatch(/Headers after its first 16 KB aren't shown\.$/);
      expect(row.failure!.message).not.toContain('Only the first 16 KB');
      expect(await headersOf(row)).toEqual([
        ['Host', target()],
        ['X-A', 'a'.repeat(5000)],
        ['X-B', '1'],
      ]);
    });

    it('shows one in plain HTTP inside a tunnel the same connection opened', async () => {
      const head = `GET /split-connect-big HTTP/1.1\r\nHost: ${target()}\r\nCookie: ${'c'.repeat(40_000)}\r\n\r\n`;
      const answer = await rawExchange(
        backend.proxyPort,
        [
          `CONNECT ${target()} HTTP/1.1\r\nHost: ${target()}\r\n\r\n`,
          head.slice(0, 10_000),
          head.slice(10_000),
        ],
        150,
        false,
        10_000,
      );
      // The tunnel's 200, then the 431, which can be lost to a reset (see refusedPartWay).
      const answers = answer.match(/^HTTP\/1\.1 \d+/gm);
      expect(answers?.[0]).toBe('HTTP/1.1 200');
      expect([['HTTP/1.1 431'], []]).toContainEqual(answers?.slice(1));
      const row = await invalidAt('/split-connect-big');
      expect(row).toMatchObject({ method: 'GET', host: target(), status: 431 });
    });

    it('leaves HTTP/2 inside a TLS tunnel working', async () => {
      const outer = await tunnelThroughProxy(backend.proxyPort, `localhost:${securePort}`);
      const session = http2.connect(`https://localhost:${securePort}`, {
        createConnection: () =>
          tls.connect({
            socket: outer,
            servername: 'localhost',
            rejectUnauthorized: false,
            ALPNProtocols: ['h2'],
          }),
      });
      session.on('error', () => undefined);
      try {
        const status = await new Promise<number>((resolve, reject) => {
          const req = session.request({ ':path': '/split-h2-good' });
          req.on('response', (h) => resolve(Number(h[':status'])));
          req.on('error', reject);
          req.resume();
          req.end();
        });
        expect(status).toBe(200);
      } finally {
        session.close();
      }
    });

    it('gives a good head in pieces its ordinary row, and no Invalid one', async () => {
      const head = `GET http://${target()}/split-good HTTP/1.1\r\nHost: ${target()}\r\nX-Pad: ${'p'.repeat(8000)}\r\nConnection: close\r\n\r\n`;
      const answer = await rawExchange(backend.proxyPort, pieces(head, 1460), 5);
      expect(answer).toMatch(/^HTTP\/1\.1 200/);
      await client.completed('/split-good');
      expect(rowsFor('/split-good')).toHaveLength(1);
      expect(latestExchange(client.messages, (e) => e.path === '/split-good')!.failure).toBeUndefined();
    });

    it('never takes a body for a head: a bad chunk after a pipelined request is marked as before', async () => {
      const answer = await rawExchange(
        backend.proxyPort,
        [
          `GET http://${target()}/pipe-get HTTP/1.1\r\nHost: ${target()}\r\n\r\n` +
            `POST http://${target()}/pipe-post HTTP/1.1\r\nHost: ${target()}\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n`,
          '5\r\nhello\r\n',
          'zz\r\nhello\r\n',
        ],
        150,
      );
      expect(answer).toMatch(/^HTTP\/1\.1 200/);
      await settle('pipe');
      expect(rowsFor('/pipe-post')).toHaveLength(1);
      expect(latestExchange(client.messages, (e) => e.path === '/pipe-post')!.failure).toMatchObject({
        kind: 'invalid',
        code: 'HPE_INVALID_CHUNK_SIZE',
      });
      // No row made of body text.
      expect(exchangesIn(client.messages).some((e) => !/^[A-Z]+$/.test(e.method))).toBe(false);
    });

    it('still shows no row for a connection closed or reset part way through a head', async () => {
      const half = `GET http://${target()}/split-left HTTP/1.1\r\nHost: ${target()}\r\nX-Pad: ${'p'.repeat(3000)}`;
      await new Promise<void>((resolve) => {
        const socket = net.connect(backend.proxyPort, '127.0.0.1', async () => {
          socket.write(half.slice(0, 1000));
          await new Promise((r) => setTimeout(r, 50));
          socket.write(half.slice(1000));
          await new Promise((r) => setTimeout(r, 50));
          socket.end();
        });
        socket.on('error', () => undefined);
        socket.on('close', () => resolve());
      });
      await new Promise<void>((resolve) => {
        const socket = net.connect(backend.proxyPort, '127.0.0.1', async () => {
          socket.write(half.replace('/split-left', '/split-reset').slice(0, 1000));
          await new Promise((r) => setTimeout(r, 50));
          socket.resetAndDestroy();
        });
        socket.on('error', () => undefined);
        socket.on('close', () => resolve());
      });
      await settle('split-left');
      expect(rowsFor('/split-left')).toEqual([]);
      expect(rowsFor('/split-reset')).toEqual([]);
    });
  });

  it('still records good requests normally after invalid ones', async () => {
    await settle('after-invalid');
    const good = latestExchange(client.messages, (e) => e.path === '/settle-after-invalid')!;
    expect(good.failure).toBeUndefined();
    expect(good.status).toBe(200);
  });
});
