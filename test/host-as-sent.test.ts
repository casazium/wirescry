/**
 * Wirescry's Mockttp patch parts "Host as sent in UTF-8" (scripts/patch-mockttp.mjs). Node reads a
 * header one byte to a character, so a Host sent in UTF-8 ("café.test") reached Mockttp as
 * "cafÃ©.test", and the URL it built, and so the connection, went to that misreading's punycode
 * (xn--caf-1ea30a.test): a host the client never named. Now it's read back as UTF-8. The parts as
 * text, then the real backend.
 */
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { generateCACertificate } from 'mockttp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HOST_AS_SENT_MARKER,
  PASSTHROUGH_EDITS,
  PASSTHROUGH_TARGET,
  patchText,
  UTILS_EDITS,
  UTILS_TARGET,
} from '../scripts/patch-mockttp.mjs';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import type { ExchangeSummary } from '../src/shared/api';
import {
  apiClient,
  exchangesIn,
  localhostCertificate,
  TOKEN,
  tunnelThroughProxy,
  UI_ORIGIN,
} from './helpers';

const require = createRequire(import.meta.url);
const mockttpDir = path.dirname(path.dirname(require.resolve('mockttp')));

describe('The Host as sent in UTF-8 parts of the Mockttp patch', () => {
  const parts = [
    { target: UTILS_TARGET, edits: UTILS_EDITS, name: 'host-as-sent-helper' },
    { target: UTILS_TARGET, edits: UTILS_EDITS, name: 'host-as-sent' },
    { target: PASSTHROUGH_TARGET, edits: PASSTHROUGH_EDITS, name: 'host-as-sent-tls' },
  ];
  for (const { target, edits, name } of parts) {
    const installed = () => readFileSync(path.join(mockttpDir, target), 'utf8');
    const part = edits.find((edit) => edit.name === name)!;

    it(`"${name}" is in the installed Mockttp, carries the marker, and applies once`, () => {
      expect(part.tag).toContain(HOST_AS_SENT_MARKER);
      expect(installed()).toContain(part.tag);
      const original = installed().replace(part.replace, () => part.find);
      expect(original).not.toContain(part.tag);
      const patched = patchText(original, edits, target);
      expect(patched).toBe(installed());
      expect(patchText(patched, edits, target)).toBe(patched);
    });

    it(`"${name}" refuses a file where it no longer fits`, () => {
      const original = installed().replace(part.replace, () => part.find);
      const changed = original.replace(part.find, () => part.find + part.find);
      expect(() => patchText(changed, edits, target)).toThrow(new RegExp(`"${name}" part .* 2 places`));
    });
  }
});

/** Writes one request, as bytes, straight to the proxy, and returns the status line of its answer. */
function sendRaw(port: number, request: Buffer): Promise<string> {
  return new Promise((resolve) => {
    let answer = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
    socket.setEncoding('latin1');
    socket.on('data', (data: string) => {
      answer += data;
      if (answer.includes('\r\n\r\n')) socket.destroy();
    });
    socket.on('error', () => undefined);
    socket.on('close', () => resolve(answer.split('\r\n')[0]!));
    setTimeout(() => socket.destroy(), 10_000);
  });
}

const utf8 = (text: string) => Buffer.from(text, 'utf8');
/** A request whose Host is these bytes. */
const withHost = (pathname: string, host: Buffer, upgrade = false) =>
  Buffer.concat([
    utf8(`GET ${pathname} HTTP/1.1\r\nHost: `),
    host,
    utf8(
      upgrade
        ? '\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
        : '\r\n\r\n',
    ),
  ]);
/** The error for a name looked up and not found: with no network, it's EAI_AGAIN. */
const lookedUp = (name: string) =>
  new RegExp(`^getaddrinfo (ENOTFOUND|EAI_AGAIN) ${name.replace(/\./g, '\\.')}$`);
/** Full-width digits and dots, which IDNA reads as ASCII ones. */
const fullWidth = (text: string) =>
  text.replace(/[0-9.]/g, (c) => (c === '.' ? '．' : String.fromCharCode(0xff10 + Number(c))));

describe('A Host sent in UTF-8, through Wirescry', () => {
  let dataDir: string;
  let backend: RunningBackend;
  let client: Awaited<ReturnType<typeof apiClient>>;
  let upstream: http.Server;
  let upstreamPort: number;
  /** What the server got: path and Host. */
  const seen: string[] = [];

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-host-as-sent-'));
    upstream = http.createServer((req, res) => {
      seen.push(`${req.url} ${req.headers.host}`);
      res.end('ok');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamPort = (upstream.address() as net.AddressInfo).port;
    backend = await startBackend({ dataDir, token: TOKEN, allowedOrigins: [UI_ORIGIN] });
    client = await apiClient(backend.apiPort);
  });

  afterAll(async () => {
    client?.close();
    await backend?.stop();
    upstream?.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  /** The row for a path, once it has an answer. */
  const rowAt = async (pathname: string, answered = true): Promise<ExchangeSummary> => {
    const find = () =>
      exchangesIn(client.messages)
        .filter(
          (e) => e.path === pathname && (!answered || e.status !== undefined || e.failure !== undefined),
        )
        .at(-1);
    await expect.poll(find, { timeout: 15_000 }).toBeDefined();
    return find()!;
  };

  it('goes to the host the client named, and the row shows it as punycode', async () => {
    expect(await sendRaw(backend.proxyPort, withHost('/as-sent-cafe', utf8('café.test:81')))).toMatch(
      /^HTTP\/1\.1 502/,
    );
    const cafe = await rowAt('/as-sent-cafe');
    expect(cafe).toMatchObject({
      host: 'xn--caf-dma.test:81',
      url: 'http://xn--caf-dma.test:81/as-sent-cafe',
    });
    // It looked up the name sent, not the misreading's punycode (xn--caf-1ea30a.test).
    expect(cafe.failure).toMatchObject({ kind: 'dns', detail: lookedUp('xn--caf-dma.test') });

    // A look-alike: Cyrillic о, shown as the punycode it is (under .test, which no one can register).
    await sendRaw(backend.proxyPort, withHost('/as-sent-lookalike', utf8('g\u043e\u043egle.test:81')));
    expect((await rowAt('/as-sent-lookalike')).host).toBe('xn--ggle-55da.test:81');

    // A WebSocket's offer too.
    void sendRaw(backend.proxyPort, withHost('/as-sent-ws', utf8('café.test:81'), true));
    // Its row is there before the offer's answer: it fails only once the client gives up.
    expect((await rowAt('/as-sent-ws', false)).url).toBe('ws://xn--caf-dma.test:81/as-sent-ws');
  });

  it('reaches the server when the name sent is one IDNA reads as ASCII', async () => {
    // Full-width "127.0.0.1": IDNA maps it to 127.0.0.1. Misread, it was no host at all.
    const answer = await sendRaw(
      backend.proxyPort,
      withHost('/as-sent-full-width', utf8(`${fullWidth('127.0.0.1')}:${upstreamPort}`)),
    );
    expect(answer).toBe('HTTP/1.1 200 OK');
    expect((await rowAt('/as-sent-full-width')).host).toBe(`127.0.0.1:${upstreamPort}`);
    expect(seen.filter((line) => line.startsWith('/as-sent-full-width'))).toHaveLength(1);
  });

  it('reads bytes that are not UTF-8, and plain ASCII, as before', async () => {
    // Node's own client sends é as the one byte E9: that still means é.
    await sendRaw(backend.proxyPort, withHost('/as-sent-latin1', Buffer.from('café.test:81', 'latin1')));
    const latin1 = await rowAt('/as-sent-latin1');
    expect(latin1.host).toBe('xn--caf-dma.test:81');
    expect(latin1.failure).toMatchObject({ detail: lookedUp('xn--caf-dma.test') });

    expect(
      await sendRaw(backend.proxyPort, withHost('/as-sent-ascii', utf8(`127.0.0.1:${upstreamPort}`))),
    ).toBe('HTTP/1.1 200 OK');
    expect(seen).toContain(`/as-sent-ascii 127.0.0.1:${upstreamPort}`);
  });

  it('reads a name with a character IDNA drops as a Host sent byte by byte is read: without it', async () => {
    // A soft hyphen (C2 AD) and a zero-width space (E2 80 8B) in UTF-8. The URL drops either, so the
    // request goes to localhost and the row says so, as for a soft hyphen sent as the one byte AD
    // (test/hidden-ordinary.test.ts). Read byte by byte, the soft hyphen went to "localÂhost", and
    // the zero-width space's bytes made no URL at all.
    for (const [pathname, hidden] of [
      ['/as-sent-shy', '\u00ad'],
      ['/as-sent-zwsp', '\u200b'],
    ] as const) {
      expect(
        await sendRaw(backend.proxyPort, withHost(pathname, utf8(`local${hidden}host:${upstreamPort}`))),
        pathname,
      ).toBe('HTTP/1.1 200 OK');
      expect((await rowAt(pathname)).host, pathname).toBe(`localhost:${upstreamPort}`);
    }
    expect(seen.filter((line) => /^\/as-sent-(shy|zwsp)/.test(line))).toHaveLength(2);
  });

  /** A request inside a tunnel to `target`, and the status line of its answer. */
  const throughTunnel = async (target: string, request: Buffer): Promise<string> => {
    const socket = await tunnelThroughProxy(backend.proxyPort, target);
    return new Promise((resolve) => {
      let answer = '';
      socket.setEncoding('latin1');
      socket.on('data', (data: string) => {
        answer += data;
        if (answer.includes('\r\n\r\n')) socket.destroy();
      });
      socket.on('error', () => undefined);
      socket.on('close', () => resolve(answer.split('\r\n')[0]!));
      socket.write(request);
      setTimeout(() => socket.destroy(), 10_000);
    });
  };

  it('through a tunnel to an IP, goes there, and names it as the Host does', async () => {
    const tunnel = `127.0.0.1:${upstreamPort}`;
    // The URL's name is the Host's, read as sent; the connection follows the tunnel.
    expect(
      await throughTunnel(tunnel, withHost('/as-sent-tunnel-ip', utf8(`café.test:${upstreamPort}`))),
    ).toBe('HTTP/1.1 200 OK');
    expect((await rowAt('/as-sent-tunnel-ip')).host).toBe(`xn--caf-dma.test:${upstreamPort}`);
    // A soft hyphen in it: named without it, as the URL reads it, and still sent to the IP.
    expect(
      await throughTunnel(tunnel, withHost('/as-sent-tunnel-ip-shy', utf8(`a\u00ad.test:${upstreamPort}`))),
    ).toBe('HTTP/1.1 200 OK');
    expect((await rowAt('/as-sent-tunnel-ip-shy')).host).toBe(`a.test:${upstreamPort}`);
    expect(seen.filter((line) => line.startsWith('/as-sent-tunnel-ip'))).toHaveLength(2);
  });

  it('through a tunnel to a name, keeps that name whatever the Host says', async () => {
    expect(
      await throughTunnel(
        `localhost:${upstreamPort}`,
        withHost('/as-sent-tunnel-name', utf8('café.test:81')),
      ),
    ).toBe('HTTP/1.1 200 OK');
    expect((await rowAt('/as-sent-tunnel-name')).host).toBe(`localhost:${upstreamPort}`);
    // A Host with a hidden character isn't read either.
    expect(
      await throughTunnel(
        `localhost:${upstreamPort}`,
        withHost('/as-sent-tunnel-name-shy', utf8('a\u00ad\u200b.test:81')),
      ),
    ).toBe('HTTP/1.1 200 OK');
    expect((await rowAt('/as-sent-tunnel-name-shy')).host).toBe(`localhost:${upstreamPort}`);
  });

  it('names a server reached by its IP over TLS as the Host does, in punycode', async () => {
    // A TLS server that notes the name each client asks for.
    const names: (string | undefined)[] = [];
    const ca = await generateCACertificate();
    const secure = tls.createServer({
      ...(await localhostCertificate(ca)),
      SNICallback: (name, done) => {
        names.push(name);
        done(null);
      },
    });
    secure.on('secureConnection', (socket) => socket.end());
    await new Promise<void>((resolve) => secure.listen(0, '127.0.0.1', resolve));
    const port = (secure.address() as net.AddressInfo).port;
    try {
      const outer = await tunnelThroughProxy(backend.proxyPort, `127.0.0.1:${port}`);
      const inner = tls.connect({ socket: outer, rejectUnauthorized: false });
      await new Promise<void>((resolve, reject) =>
        inner.once('secureConnect', resolve).once('error', reject),
      );
      inner.on('error', () => undefined);
      inner.write(withHost('/as-sent-tls', utf8(`café.test:${port}`)));
      inner.resume();
      await expect.poll(() => names, { timeout: 10_000 }).toContain('xn--caf-dma.test');
      // Never the Host misread byte by byte.
      expect(names.filter((name) => name !== 'xn--caf-dma.test')).toEqual([]);
      inner.destroy();

      // An ASCII Host's name is sent as it was; an IP's is no name, which TLS can't send.
      for (const [pathname, host] of [
        ['/as-sent-tls-ascii', `localhost:${port}`],
        ['/as-sent-tls-ip', `127.0.0.1:${port}`],
      ] as const) {
        const again = tls.connect({
          socket: await tunnelThroughProxy(backend.proxyPort, `127.0.0.1:${port}`),
          rejectUnauthorized: false,
        });
        await new Promise<void>((resolve, reject) =>
          again.once('secureConnect', resolve).once('error', reject),
        );
        again.on('error', () => undefined);
        again.write(withHost(pathname, utf8(host)));
        again.resume();
        await rowAt(pathname);
        again.destroy();
      }
      expect(names).toEqual(['xn--caf-dma.test', 'localhost']);
    } finally {
      secure.close();
    }
  });
});
