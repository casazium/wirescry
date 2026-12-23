import { readFile, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { generateCACertificate, getLocal, type Mockttp } from 'mockttp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { startUpstreamOnPickedPort, TOKEN, UI_ORIGIN } from './helpers';

// HTTPS to an IP address through Wirescry (scripts/patch-mockttp.mjs):
// - a client names no host in TLS for an IP address (no SNI), so the proxy's certificate is made
//   for the host the client tunneled to, with the address as an IP address;
// - going on to the server, an IPv6 address written "[::1]" is checked as the address ::1. Node
//   24.23 and 26.14 refuse the bracketed form as a name.

const require = createRequire(import.meta.url);
const { getCA } = require('mockttp/dist/util/certificates') as {
  getCA(options: { key: string; cert: string }): Promise<{
    generateCertificate(domain: string): Promise<{ cert: string }>;
  }>;
};
const { getDestination } = require('mockttp/dist/util/url') as {
  getDestination(protocol: string, host: string): { hostname: string; port: number };
};
const { getUpstreamTlsOptions } = require('mockttp/dist/rules/passthrough-handling') as {
  getUpstreamTlsOptions(options: {
    hostname: string;
    port: number;
    ignoreHostHttpsErrors: string[];
    clientCertificateHostMap: Record<string, unknown>;
  }): { servername?: string };
};

interface Handshake {
  altNames: string;
  authorized: boolean;
  /** tls.checkServerIdentity for the given host: undefined when the certificate is for it. */
  identityError: Error | undefined;
}

describe('HTTPS to an IP address through the proxy', () => {
  let dataDir: string;
  let backend: RunningBackend;
  let ca: string;
  /** Upstream HTTPS servers whose certificate, for a client naming no host, is for the address. */
  let v4: Mockttp;
  let v6: Mockttp;
  /** One whose certificate is for localhost only: an IPv6 request to it must fail its check. */
  let wrongName: Mockttp;
  /** HTTP/2 servers, to see which HTTP the proxy speaks to them. */
  let v4h2: Mockttp;
  let v6h2: Mockttp;
  /** The HTTP versions each of them has seen. */
  let seenBy: Map<Mockttp, () => Promise<string[]>>;

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-ip-https-'));
    const upstreamCA = await generateCACertificate();
    v4 = getLocal({ https: { ...upstreamCA, defaultDomain: '127.0.0.1' } });
    v6 = getLocal({ https: { ...upstreamCA, defaultDomain: '::1' } });
    wrongName = getLocal({ https: upstreamCA });
    v4h2 = getLocal({ https: { ...upstreamCA, defaultDomain: '127.0.0.1' }, http2: true });
    v6h2 = getLocal({ https: { ...upstreamCA, defaultDomain: '::1' }, http2: true });
    await Promise.all([v4, v6, wrongName, v4h2, v6h2].map((server) => startUpstreamOnPickedPort(server)));
    seenBy = new Map();
    for (const server of [v4h2, v6h2]) {
      const endpoint = await server.forGet('/x').thenReply(200, 'ip-ok');
      seenBy.set(server, async () => (await endpoint.getSeenRequests()).map((r) => r.httpVersion));
    }
    for (const server of [v4, v6, wrongName]) {
      await server.forGet('/x').thenReply(200, 'ip-ok');
      await server.forAnyWebSocket().thenEcho();
    }
    backend = await startBackend({
      dataDir,
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      upstreamCAs: [upstreamCA.cert],
    });
    ca = await readFile(backend.caCertPath, 'utf8');
  });

  afterAll(async () => {
    await backend?.stop();
    await Promise.all([v4, v6, wrongName, v4h2, v6h2].map((server) => server?.stop()));
    await rm(dataDir, { recursive: true, force: true });
  });

  /** Opens a CONNECT tunnel through the proxy to `target` (host:port as a URL writes it). */
  const tunnel = (target: string): Promise<net.Socket> =>
    new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: backend.proxyPort,
        method: 'CONNECT',
        path: target,
      });
      req.on('connect', (res, socket) => {
        if (res.statusCode === 200) resolve(socket);
        else reject(new Error(`CONNECT answered ${res.statusCode}`));
      });
      req.on('error', reject);
      req.end();
    });

  /** TLS over `socket`, naming `servername` or no host, and checks the certificate for `checkAs`. */
  const handshake = (socket: net.Socket, checkAs: string, servername?: string): Promise<Handshake> =>
    new Promise((resolve, reject) => {
      const secure = tls.connect({
        socket,
        ca,
        host: checkAs,
        rejectUnauthorized: false,
        ...(servername ? { servername } : {}),
      });
      secure.once('secureConnect', () => {
        const cert = secure.getPeerCertificate();
        resolve({
          altNames: cert.subjectaltname ?? '',
          authorized: secure.authorized,
          identityError: tls.checkServerIdentity(checkAs, cert),
        });
        secure.destroy();
      });
      secure.once('error', reject);
    });

  const viaTunnel = async (target: string, checkAs: string, servername?: string): Promise<Handshake> =>
    handshake(await tunnel(target), checkAs, servername);

  /** A GET through the proxy over TLS, as a strict client does it, naming no host for an address. */
  const get = async (host: string, port: number, checkAs: string): Promise<string> => {
    const socket = await tunnel(`${host}:${port}`);
    return new Promise((resolve, reject) => {
      const secure = tls.connect({ socket, ca, host: checkAs, rejectUnauthorized: true }, () => {
        secure.write(`GET /x HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`);
      });
      let text = '';
      secure.setEncoding('utf8');
      secure.on('data', (chunk: string) => (text += chunk));
      secure.on('end', () => resolve(text));
      secure.on('error', reject);
    });
  };

  it('makes the certificate for the IPv4 address tunneled to, when the client names no host', async () => {
    const result = await viaTunnel(`127.0.0.1:${v4.port}`, '127.0.0.1');
    expect(result.altNames).toBe('IP Address:127.0.0.1');
    expect(result.authorized).toBe(true);
    expect(result.identityError).toBeUndefined();
  });

  it('makes it for an IPv6 address the same way, without the brackets', async () => {
    const result = await viaTunnel(`[::1]:${v6.port}`, '::1');
    expect(result.altNames).toBe('IP Address:0:0:0:0:0:0:0:1');
    expect(result.authorized).toBe(true);
    expect(result.identityError).toBeUndefined();
  });

  it('makes it for a host name tunneled to, when the client names no host', async () => {
    const result = await viaTunnel('no-sni.wirescry.test:443', 'no-sni.wirescry.test');
    expect(result.altNames).toBe('DNS:no-sni.wirescry.test');
    expect(result.identityError).toBeUndefined();
  });

  it('follows the host the client names, not the tunnel, when it names one', async () => {
    const result = await viaTunnel(`127.0.0.1:${v4.port}`, 'named.wirescry.test', 'named.wirescry.test');
    expect(result.altNames).toBe('DNS:named.wirescry.test');
    expect(result.identityError).toBeUndefined();
    expect(
      tls.checkServerIdentity('127.0.0.1', { subjectaltname: result.altNames } as tls.PeerCertificate),
    ).toBeInstanceOf(Error);
  });

  it('keeps the default certificate for TLS straight to the proxy, with no tunnel and no name', async () => {
    const socket = net.connect(backend.proxyPort, '127.0.0.1');
    await new Promise((resolve) => socket.once('connect', resolve));
    const result = await handshake(socket, 'localhost');
    expect(result.altNames).toBe('DNS:localhost');
  });

  it("falls back to the default certificate when one can't be made for the tunnel's host", async () => {
    // Mockttp can't make a certificate for a name with an underscore and no dot.
    const result = await viaTunnel('under_score:443', 'localhost');
    expect(result.altNames).toBe('DNS:localhost');
    expect(result.identityError).toBeUndefined();
  });

  it('gives each of many connections at once its own certificate, and the default one after', async () => {
    const cases = Array.from({ length: 24 }, (_, i) =>
      i % 3 === 0
        ? {
            target: `127.0.0.${(i % 5) + 1}:443`,
            checkAs: `127.0.0.${(i % 5) + 1}`,
            expected: `IP Address:127.0.0.${(i % 5) + 1}`,
          }
        : i % 3 === 1
          ? { target: `[::1]:${v6.port}`, checkAs: '::1', expected: 'IP Address:0:0:0:0:0:0:0:1' }
          : {
              target: `127.0.0.1:${v4.port}`,
              checkAs: `n${i}.wirescry.test`,
              servername: `n${i}.wirescry.test`,
              expected: `DNS:n${i}.wirescry.test`,
            },
    );
    const results = await Promise.all(cases.map((c) => viaTunnel(c.target, c.checkAs, c.servername)));
    expect(results.map((r) => r.altNames)).toEqual(cases.map((c) => c.expected));
    for (const r of results) expect(r.identityError).toBeUndefined();
    const socket = net.connect(backend.proxyPort, '127.0.0.1');
    await new Promise((resolve) => socket.once('connect', resolve));
    expect((await handshake(socket, 'localhost')).altNames).toBe('DNS:localhost');
  });

  it('answers a strict client over HTTPS to an IPv4 address', async () => {
    const response = await get('127.0.0.1', v4.port, '127.0.0.1');
    expect(response).toMatch(/^HTTP\/1\.1 200/);
    expect(response).toContain('ip-ok');
  });

  it("answers a strict client over HTTPS to an IPv6 address, checking the server's certificate for it", async () => {
    const response = await get('[::1]', v6.port, '::1');
    expect(response).toMatch(/^HTTP\/1\.1 200/);
    expect(response).toContain('ip-ok');
  });

  it("still refuses an IPv6 server whose certificate isn't for its address", async () => {
    const response = await get('[::1]', wrongName.port, '::1');
    expect(response).not.toContain('ip-ok');
    expect(response).toMatch(/^HTTP\/1\.1 502/);
  });

  /** An HTTP/2 GET through the proxy, as browsers and curl send over TLS to the proxy. */
  const getH2 = async (
    host: string,
    port: number,
    checkAs: string,
  ): Promise<{ status?: number; body: string }> => {
    const socket = await tunnel(`${host}:${port}`);
    const secure = tls.connect({ socket, ca, host: checkAs, ALPNProtocols: ['h2'] });
    await new Promise((resolve, reject) => {
      secure.once('secureConnect', resolve);
      secure.once('error', reject);
    });
    expect(secure.alpnProtocol).toBe('h2');
    const session = http2.connect(`https://${host}:${port}`, { createConnection: () => secure });
    try {
      return await new Promise((resolve, reject) => {
        const req = session.request({ ':path': '/x' });
        let status: number | undefined;
        let body = '';
        req.setEncoding('utf8');
        req.on('response', (headers) => (status = Number(headers[':status'])));
        req.on('data', (chunk: string) => (body += chunk));
        req.on('end', () => resolve({ status, body }));
        req.on('error', reject);
        req.end();
      });
    } finally {
      session.close();
    }
  };

  it('answers an HTTP/2 client over HTTPS to an IPv6 address', async () => {
    expect(await getH2('[::1]', v6.port, '::1')).toEqual({ status: 200, body: 'ip-ok' });
  });

  it('answers an HTTP/2 client over HTTPS to an IPv4 address', async () => {
    expect(await getH2('127.0.0.1', v4.port, '127.0.0.1')).toEqual({ status: 200, body: 'ip-ok' });
  });

  it("refuses an IPv6 server whose certificate isn't for its address over HTTP/2 too", async () => {
    const result = await getH2('[::1]', wrongName.port, '::1');
    expect(result.status).toBe(502);
    expect(result.body).not.toContain('ip-ok');
  });

  it('goes on to an HTTP/2 server over HTTP/2, at an IPv6 address and at an IPv4 one', async () => {
    // Mockttp 4.7.0 makes a proper URL of an IPv6 address for its HTTP/2 client ("https://[::1]:…"),
    // so Wirescry no longer sends those requests over HTTP/1.1.
    expect(await getH2('[::1]', v6h2.port, '::1')).toEqual({ status: 200, body: 'ip-ok' });
    expect(await getH2('127.0.0.1', v4h2.port, '127.0.0.1')).toEqual({ status: 200, body: 'ip-ok' });
    expect(await seenBy.get(v6h2)!()).toEqual(['2.0']);
    expect(await seenBy.get(v4h2)!()).toEqual(['2.0']);
  });

  it('carries a secure WebSocket to an IPv6 address', async () => {
    const socket = await tunnel(`[::1]:${v6.port}`);
    const ws = new WebSocket(`wss://[::1]:${v6.port}/echo`, {
      createConnection: () => tls.connect({ socket, ca, host: '::1' }),
    });
    const echoed = await new Promise<string>((resolve, reject) => {
      ws.once('open', () => ws.send('ws-ip-ok'));
      ws.once('message', (data) => resolve(String(data)));
      ws.once('error', reject);
    });
    ws.close();
    expect(echoed).toBe('ws-ip-ok');
  });

  it('reads a Host of "[::1]" with no port, rather than refuse it', async () => {
    // Before, "[::1]" was split at its own last colon, and the request refused (400).
    const socket = await tunnel(`[::1]:${v6.port}`);
    const response = await new Promise<string>((resolve, reject) => {
      const secure = tls.connect({ socket, ca, host: '::1' }, () => {
        secure.write('GET /x HTTP/1.1\r\nHost: [::1]\r\nConnection: close\r\n\r\n');
      });
      let text = '';
      secure.setEncoding('utf8');
      secure.on('data', (chunk: string) => (text += chunk));
      secure.on('end', () => resolve(text));
      secure.on('error', reject);
    });
    // It reaches the server the client tunneled to.
    expect(response).toMatch(/^HTTP\/1\.1 200/);
    expect(response).toContain('ip-ok');
  });

  it("doesn't resume a session made for one host on a connection for another", async () => {
    const first = await tunnel('127.0.0.2:443');
    const session = await new Promise<Buffer>((resolve, reject) => {
      const secure = tls.connect({ socket: first, ca, host: '127.0.0.2', maxVersion: 'TLSv1.2' });
      secure.once('session', (data: Buffer) => {
        resolve(data);
        secure.destroy();
      });
      secure.once('error', reject);
    });
    const resume = async (target: string, checkAs: string, servername?: string) => {
      const socket = await tunnel(target);
      return new Promise<{ reused: boolean; altNames: string }>((resolve, reject) => {
        const secure = tls.connect({
          socket,
          ca,
          host: checkAs,
          session,
          maxVersion: 'TLSv1.2',
          ...(servername ? { servername } : {}),
        });
        secure.once('secureConnect', () => {
          resolve({
            reused: secure.isSessionReused(),
            altNames: secure.getPeerCertificate().subjectaltname ?? '',
          });
          secure.destroy();
        });
        secure.once('error', reject);
      });
    };
    // The same host may resume (a resumed session shows no certificate again).
    expect((await resume('127.0.0.2:443', '127.0.0.2')).reused).toBe(true);
    // Another host, or a named one, gets a full handshake and its own certificate.
    const other = await resume('127.0.0.3:443', '127.0.0.3');
    expect(other).toEqual({ reused: false, altNames: 'IP Address:127.0.0.3' });
    const named = await resume('127.0.0.2:443', 'resume.wirescry.test', 'resume.wirescry.test');
    expect(named).toEqual({ reused: false, altNames: 'DNS:resume.wirescry.test' });
  });

  it("makes no certificate for the tunnel's host when the client names one", async () => {
    const warn = vi.spyOn(console, 'warn');
    try {
      // A tunnel host Mockttp can't make a certificate for: it would warn if it tried.
      const result = await viaTunnel('under_score:443', 'named.wirescry.test', 'named.wirescry.test');
      expect(result.altNames).toBe('DNS:named.wirescry.test');
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("Couldn't make a certificate"))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("Mockttp's upstream TLS options, as patched", () => {
  const servername = (hostname: string): string | undefined =>
    getUpstreamTlsOptions({ hostname, port: 443, ignoreHostHttpsErrors: [], clientCertificateHostMap: {} })
      .servername;

  it('names no host for an IP address, bracketed or not', () => {
    expect(servername('[::1]')).toBeUndefined();
    expect(servername('::1')).toBeUndefined();
    expect(servername('[2001:db8::5]')).toBeUndefined();
    expect(servername('127.0.0.1')).toBeUndefined();
  });

  it("names no host for addresses Mockttp's own check misses", () => {
    expect(servername('[::ffff:127.0.0.1]')).toBeUndefined();
    expect(servername('fe80::1%en0')).toBeUndefined();
  });

  it('names a host name as before, and leaves anything else in brackets as it was', () => {
    expect(servername('example.com')).toBe('example.com');
    expect(servername('[example.com]')).toBe('[example.com]');
    expect(servername('[::1')).toBe('[::1');
  });
});

describe("Mockttp's certificates, as patched", () => {
  let authority: Awaited<ReturnType<typeof getCA>>;
  beforeAll(async () => {
    authority = await getCA(await generateCACertificate());
  });

  const altNames = async (domain: string): Promise<string> =>
    new (await import('node:crypto')).X509Certificate((await authority.generateCertificate(domain)).cert)
      .subjectAltName ?? '';

  it('puts an IP address in as an IP address', async () => {
    expect(await altNames('10.1.2.3')).toBe('IP Address:10.1.2.3');
    expect(await altNames('::1')).toBe('IP Address:0:0:0:0:0:0:0:1');
  });

  it('puts an IPv6 address with a dotted tail in right, which the library alone encodes wrong', async () => {
    expect(await altNames('::ffff:127.0.0.1')).toBe('IP Address:0:0:0:0:0:FFFF:7F00:1');
    // As a strict client checks it.
    const { X509Certificate } = await import('node:crypto');
    const cert = new X509Certificate((await authority.generateCertificate('::ffff:127.0.0.1')).cert);
    expect(cert.checkIP('::ffff:127.0.0.1')).toBeTruthy();
    expect(cert.checkIP('::ffff:127.0.0.2')).toBeUndefined();
  });

  it('puts a host name in as a DNS name, as before', async () => {
    expect(await altNames('example.com')).toBe('DNS:example.com');
    expect(await altNames('10.1.2.3.example')).toBe('DNS:10.1.2.3.example');
  });
});

describe("Mockttp's host and port split, as patched", () => {
  it('reads a bracketed IPv6 address with no port as the address on the default port', () => {
    expect(getDestination('https', '[::1]')).toEqual({ hostname: '::1', port: 443 });
    expect(getDestination('http', '[2001:db8::5]')).toEqual({ hostname: '2001:db8::5', port: 80 });
  });

  it('splits one with a port, and names and IPv4 addresses, as before', () => {
    expect(getDestination('https', '[::1]:8443')).toEqual({ hostname: '::1', port: 8443 });
    expect(getDestination('https', 'example.com:8443')).toEqual({ hostname: 'example.com', port: 8443 });
    expect(getDestination('https', 'example.com')).toEqual({ hostname: 'example.com', port: 443 });
    expect(getDestination('http', '127.0.0.1:9')).toEqual({ hostname: '127.0.0.1', port: 9 });
    expect(() => getDestination('https', 'example.com:x')).toThrow(/Invalid port/);
  });

  it('takes a port only from 1 to 65535: Node reads 0 as none, and sent it to the default port', () => {
    for (const port of ['0', '00', '65536', '99999', '99999999999999999999999']) {
      expect(() => getDestination('http', `x.test:${port}`), port).toThrow(`Invalid port: ${port}`);
      expect(() => getDestination('https', `[::1]:${port}`), port).toThrow(`Invalid port: ${port}`);
    }
    expect(getDestination('http', 'x.test:1')).toEqual({ hostname: 'x.test', port: 1 });
    expect(getDestination('http', 'x.test:065535')).toEqual({ hostname: 'x.test', port: 65535 });
    // No port at all is still the default one.
    expect(getDestination('http', 'x.test')).toEqual({ hostname: 'x.test', port: 80 });
  });
});
