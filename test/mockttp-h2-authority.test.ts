import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  H2_RESET_MARKER,
  IPV6_AUTHORITY_MARKER,
  STRICT_PORT_MARKER,
  PORT_RANGE_MARKER,
  EFFECTIVE_PORT_MARKER,
  LISTEN_EDITS,
  LISTEN_TARGET,
  patchText,
  URL_EDITS,
  URL_TARGET,
} from '../scripts/patch-mockttp.mjs';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { apiClient, latestExchange, TOKEN, UI_ORIGIN } from './helpers';

// Two parts of Wirescry's Mockttp patch (scripts/patch-mockttp.mjs) for Mockttp 4.7.0:
// - Node's own HTTP/2 client sends an IPv6 address's :authority without brackets ("::1:54561").
//   4.7.0 took that for one address with no port: the request's URL had the wrong host, or (for a
//   port of five digits) was no URL, and the request was refused.
// - A request Mockttp refuses over HTTP/2 was never answered, so the client waited forever. Now it
//   gets 400 with the reason, as over HTTP/1.1 it gets 400.

const require = createRequire(import.meta.url);
const packageDir = path.dirname(path.dirname(require.resolve('mockttp')));
const { splitHostAndPortLeniently } = require(path.join(packageDir, URL_TARGET)) as {
  splitHostAndPortLeniently: (host: string) => [string, string | null];
};

/** How long a request may take before it counts as never answered. */
const ANSWER_WITHIN_MS = 5000;

interface H2Answer {
  status?: number;
  body: string;
  rstCode?: number;
}

/** One request on an HTTP/2 session; resolves however the stream ends, or rejects if it never does. */
function h2Request(session: http2.ClientHttp2Session, headers: http2.OutgoingHttpHeaders): Promise<H2Answer> {
  return new Promise((resolve, reject) => {
    const req = session.request(headers, { endStream: true });
    const answer: H2Answer = { body: '' };
    const timer = setTimeout(() => {
      req.close();
      reject(new Error(`No answer in ${ANSWER_WITHIN_MS} ms`));
    }, ANSWER_WITHIN_MS);
    req.setEncoding('utf8');
    req.on('response', (h) => (answer.status = Number(h[':status'])));
    req.on('data', (chunk: string) => (answer.body += chunk));
    req.on('error', () => undefined);
    req.on('close', () => {
      clearTimeout(timer);
      answer.rstCode = req.rstCode;
      resolve(answer);
    });
  });
}

/** Listens on ::1, on a port with four digits (from 9100 to 9999). */
async function listenOnFourDigitPort(server: http.Server): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = 9100 + Math.floor(Math.random() * 900);
    const ok = await new Promise<boolean>((resolve) => {
      const onError = () => resolve(false);
      server.once('error', onError);
      server.listen(port, '::1', () => {
        server.off('error', onError);
        resolve(true);
      });
    });
    if (ok) return port;
  }
  throw new Error('No free port from 9100 to 9999');
}

describe('the Mockttp patch script, for IPv6 authorities and requests Mockttp cannot read', () => {
  it('applies each part once, and leaves it alone after', () => {
    expect(URL_EDITS.map((edit) => edit.name)).toEqual([
      'ipv6-authority-port',
      'strict-port',
      'port-range',
      'effective-port-range',
    ]);
    for (const [target, edits] of [
      [URL_TARGET, URL_EDITS],
      [LISTEN_TARGET, LISTEN_EDITS],
    ] as const) {
      const pristine = edits.map((edit) => `before\n${edit.find}after\n`).join('');
      const once = patchText(pristine, edits, target);
      for (const edit of edits) {
        expect(once.split(edit.replace).length - 1).toBe(1);
        expect(edit.replace).toContain(edit.tag);
        expect(edit.find).not.toContain(edit.tag);
      }
      expect(patchText(once, edits, target)).toBe(once);
    }
    expect(URL_EDITS[0]!.tag).toContain(IPV6_AUTHORITY_MARKER);
    expect(URL_EDITS[1]!.tag).toContain(STRICT_PORT_MARKER);
    expect(URL_EDITS[2]!.tag).toContain(PORT_RANGE_MARKER);
    expect(URL_EDITS[3]!.tag).toContain(EFFECTIVE_PORT_MARKER);
    expect(LISTEN_EDITS[1]!.tag).toContain(H2_RESET_MARKER);
  });

  it('refuses another version of a part, or a Mockttp that has changed, naming the file', () => {
    const edit = URL_EDITS[0]!;
    expect(() => patchText(`${edit.tag} (an older wording)\n${edit.find}`, URL_EDITS, URL_TARGET)).toThrow(
      /url\.js has the "ipv6-authority-port" part of another version/,
    );
    expect(() => patchText('nothing here\n', URL_EDITS, URL_TARGET)).toThrow(
      /url\.js has changed: the "ipv6-authority-port" part of the patch matches 0 places/,
    );
    const reset = LISTEN_EDITS[1]!;
    const listenOnly = patchText(
      `before\n${LISTEN_EDITS[0]!.find}after\n`,
      [LISTEN_EDITS[0]!],
      LISTEN_TARGET,
    );
    expect(() => patchText(listenOnly, LISTEN_EDITS, LISTEN_TARGET)).toThrow(
      /mockttp-server\.js has changed: the "h2-unprocessable-reset" part of the patch matches 0 places/,
    );
    expect(() =>
      patchText(`${listenOnly}${reset.tag} (an older wording)\n${reset.find}`, LISTEN_EDITS, LISTEN_TARGET),
    ).toThrow(/"h2-unprocessable-reset" part of another version/);
  });

  it('answers 400 with the reason, and resets the stream only if that fails', () => {
    const reset = LISTEN_EDITS[1]!.replace;
    expect(reset).toContain("respond({ ':status': 400, 'content-type': 'text/plain; charset=utf-8' })");
    expect(reset).toContain('end(`Bad request: ${error.message}\\n`)');
    expect(reset).toMatch(
      /catch \(e\) \{\n\s*try \{\n\s*wirescryStream\.close\(require\('http2'\)\.constants\.NGHTTP2_PROTOCOL_ERROR\)/,
    );
    // After Mockttp's own report, which is left as it was.
    expect(reset.indexOf('this.handleInvalidHttp2Request(error, h2Session);')).toBeLessThan(
      reset.indexOf('wirescryStream'),
    );
  });
});

describe("Mockttp's host splitting, as patched", () => {
  it.each([
    ['::1:54561', ['::1', '54561']],
    ['::1:8001', ['::1', '8001']],
    ['::1:65535', ['::1', '65535']],
    ['2001:db8::7:443', ['2001:db8::7', '443']],
    ['::ffff:127.0.0.1:443', ['::ffff:127.0.0.1', '443']],
  ])('reads %s, an IPv6 address and a port with no brackets, as both', (host, expected) => {
    expect(splitHostAndPortLeniently(host)).toEqual(expected);
  });

  it.each([
    // Brackets, or no IPv6 address: Mockttp's own reading, as before the patch.
    ['[::1]:8080', ['::1', '8080']],
    ['[::1]', ['::1', null]],
    ['[::1:54561]', ['::1:54561', null]],
    ['example.com:8080', ['example.com', '8080']],
    ['example.com', ['example.com', null]],
    ['1.2.3.4:80', ['1.2.3.4', '80']],
    // An IPv6 address alone, whose last group isn't all digits.
    ['2001:db8::1f', ['2001:db8::1f', null]],
    ['::1', ['::1', null]],
    // Not a port: too big, or not digits.
    ['::1:99999', ['::1:99999', null]],
    ['::1:123456', ['::1:123456', null]],
    // Before the last colon, no IPv6 address.
    ['a:b:80', ['a:b:80', null]],
  ])('leaves %s to Mockttp', (host, expected) => {
    expect(splitHostAndPortLeniently(host)).toEqual(expected);
  });
});

describe('HTTP/2 clients through Wirescry, with an IPv6 authority or one Mockttp cannot read', () => {
  let dataDir: string;
  let backend: RunningBackend;
  let fiveDigit: http.Server;
  let fourDigit: http.Server;
  let fivePort: number;
  let fourPort: number;

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-h2-authority-'));
    const answer: http.RequestListener = (req, res) => res.end(`ok ${req.url}`);
    fiveDigit = http.createServer(answer);
    await new Promise<void>((resolve) => fiveDigit.listen(0, '::1', resolve));
    fivePort = (fiveDigit.address() as net.AddressInfo).port;
    fourDigit = http.createServer(answer);
    fourPort = await listenOnFourDigitPort(fourDigit);
    backend = await startBackend({ dataDir, token: TOKEN, allowedOrigins: [UI_ORIGIN] });
  });

  afterAll(async () => {
    await backend?.stop();
    fiveDigit?.close();
    fourDigit?.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  /** An HTTP/2 session (no TLS) to Wirescry's proxy, as Node makes one for `url`. */
  const sessionFor = (url: string): http2.ClientHttp2Session => {
    const session = http2.connect(url, {
      createConnection: () => net.connect(backend.proxyPort, '127.0.0.1'),
    });
    session.on('error', () => undefined);
    return session;
  };

  it("sends Node's IPv6 authority without brackets, as this test relies on", async () => {
    const seen = await new Promise<string | undefined>((resolve) => {
      const server = http2.createServer();
      server.on('stream', (stream, headers) => {
        resolve(headers[':authority'] as string | undefined);
        stream.respond({ ':status': 204 });
        stream.end();
      });
      server.listen(0, '::1', () => {
        const { port } = server.address() as net.AddressInfo;
        const session = http2.connect(`http://[::1]:${port}`);
        session.request({ ':path': '/' }).on('close', () => {
          session.close();
          server.close();
        });
      });
    });
    expect(seen).toMatch(/^::1:\d+$/);
  });

  for (const [digits, port] of [
    ['five', () => fivePort],
    ['four', () => fourPort],
  ] as const) {
    it(`answers a request to an IPv6 address on a port of ${digits} digits, and records the right host`, async () => {
      const api = await apiClient(backend.apiPort);
      const session = sessionFor(`http://[::1]:${port()}`);
      try {
        const urlPath = `/v6-${digits}`;
        const answer = await h2Request(session, { ':path': urlPath });
        expect(answer).toMatchObject({ status: 200, body: `ok ${urlPath}` });
        let host: string | undefined;
        await expect
          .poll(
            () => (host = latestExchange(api.messages, (e) => e.path === urlPath && e.status === 200)?.host),
          )
          .toBeTruthy();
        expect(host).toBe(`[::1]:${port()}`);
      } finally {
        session.close();
        api.close();
      }
    });
  }

  it('answers a bracketed IPv6 authority the same way', async () => {
    const session = sessionFor(`http://127.0.0.1:${fivePort}`);
    try {
      const answer = await h2Request(session, { ':path': '/bracketed', ':authority': `[::1]:${fivePort}` });
      expect(answer).toMatchObject({ status: 200, body: 'ok /bracketed' });
    } finally {
      session.close();
    }
  });

  it.each([
    ['a port that is not a number', { ':authority': 'example.com:abc' }, 'Invalid port'],
    // Refused as a port (ports in range) before it could fail as a URL.
    ['a port too big for a URL', { ':authority': 'example.com:99999' }, 'Invalid port: 99999'],
    ['an IPv6 address and a port too big', { ':authority': '::1:99999' }, 'Invalid URL'],
    ['an IPv6 address with a zone id', { ':authority': '[fe80::1%en0]:80' }, 'Invalid URL'],
    [
      'a scheme Mockttp does not know',
      { ':authority': 'example.com', ':scheme': 'ftp' },
      'Unknown protocol: ftp',
    ],
  ])(
    'answers a request with %s with 400 and the reason, and the session still works',
    async (_, headers, reason) => {
      const session = sessionFor(`http://127.0.0.1:${fivePort}`);
      try {
        const answer = await h2Request(session, { ':path': '/bad', ...headers });
        expect(answer.status).toBe(400);
        expect(answer.body).toMatch(/^Bad request: /);
        expect(answer.body).toContain(reason);
        expect(answer.rstCode).toBe(http2.constants.NGHTTP2_NO_ERROR);
        // The same session, then a good request.
        const next = await h2Request(session, { ':path': '/after', ':authority': `[::1]:${fivePort}` });
        expect(next).toMatchObject({ status: 200, body: 'ok /after' });
      } finally {
        session.close();
      }
    },
  );

  it('leaves a path HTTP/2 itself refuses to Node, which resets the stream', async () => {
    const session = sessionFor(`http://127.0.0.1:${fivePort}`);
    try {
      const answer = await h2Request(session, { ':path': 'no-slash', ':authority': `[::1]:${fivePort}` });
      expect(answer.status).toBeUndefined();
      expect(answer.rstCode).toBe(http2.constants.NGHTTP2_PROTOCOL_ERROR);
    } finally {
      session.close();
    }
  });

  it('still answers the same mistake over HTTP/1.1 with 400', async () => {
    const response = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(backend.proxyPort, '127.0.0.1', () =>
        socket.write('GET /bad HTTP/1.1\r\nHost: example.com:abc\r\n\r\n'),
      );
      let data = '';
      socket.on('data', (chunk) => (data += chunk));
      socket.on('close', () => resolve(data));
      socket.on('error', reject);
      setTimeout(() => {
        socket.destroy();
        reject(new Error('No answer'));
      }, ANSWER_WITHIN_MS);
    });
    expect(response).toMatch(/^HTTP\/1\.1 400 /);
  });
});
