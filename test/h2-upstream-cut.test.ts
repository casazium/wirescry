import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { generateCACertificate } from 'mockttp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import type { BodyContent, ExchangeDetail, ExchangeSummary } from '../src/shared/api';
import {
  apiClient,
  latestExchange,
  localhostCertificate,
  TOKEN,
  tunnelThroughProxy,
  UI_ORIGIN,
} from './helpers';

// An HTTP/2 server that stops part way through a response: it resets the stream, or closes the
// whole connection with an error. Wirescry 0.1.50 (Mockttp 4.6.5) passed that on to an HTTP/2 client as a clean
// end, and recorded a complete 200 with no failure. Through Mockttp 4.7.0 the client gets an error,
// and Wirescry records the failure, the response as partial and its body as incomplete.

const FIRST = 'A'.repeat(10);
const LAST = 'B'.repeat(10);

interface ClientResult {
  status?: number;
  body: string;
  /** How the stream ended: 'end' for a clean end, else the error's code. */
  ended: string;
  rstCode?: number;
}

describe('an HTTP/2 server that stops part way through a response', () => {
  let dataDir: string;
  let backend: RunningBackend;
  let upstream: http2.Http2SecureServer;
  let upstreamPort: number;
  let ca: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-h2-cut-'));
    const upstreamCA = await generateCACertificate();
    const leaf = await localhostCertificate(upstreamCA);
    upstream = http2.createSecureServer({ key: leaf.key, cert: leaf.cert });
    upstream.on('stream', (stream, headers) => {
      const route = String(headers[':path']).split('?')[0];
      stream.on('error', () => undefined);
      stream.respond({ ':status': 200, 'content-type': 'text/plain' });
      if (route === '/complete') {
        stream.write(FIRST);
        setTimeout(() => stream.end(LAST), 60);
        return;
      }
      stream.write(FIRST);
      setTimeout(() => {
        // The last bytes go out first, then the break.
        stream.write(LAST, () => {
          if (route === '/reset') stream.destroy(new Error('server gave up'));
          // With an error, so the server's side sends GOAWAY with INTERNAL_ERROR. A connection
          // closed with no error can't be told apart from a finished response: Node's own HTTP/2
          // client (which Mockttp uses) ends the stream normally then, even with no proxy.
          else if (route === '/drop') stream.session?.destroy(new Error('server went away'));
        });
      }, 60);
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamPort = (upstream.address() as AddressInfo).port;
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
    upstream?.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  /** A GET over HTTP/2 through a tunnel to the server, as a browser sends it. */
  const viaWirescry = async (urlPath: string): Promise<ClientResult> => {
    const socket = await tunnelThroughProxy(backend.proxyPort, `localhost:${upstreamPort}`);
    const secure = tls.connect({ socket, servername: 'localhost', ca, ALPNProtocols: ['h2'] });
    const session = http2.connect(`https://localhost:${upstreamPort}`, { createConnection: () => secure });
    session.on('error', () => undefined);
    try {
      return await new Promise<ClientResult>((resolve) => {
        const req = session.request({ ':path': urlPath }, { endStream: true });
        const result: ClientResult = { body: '', ended: 'end' };
        req.setEncoding('utf8');
        req.on('response', (h) => (result.status = Number(h[':status'])));
        req.on('data', (chunk: string) => (result.body += chunk));
        req.on('error', (error: NodeJS.ErrnoException) => (result.ended = error.code ?? 'error'));
        req.on('aborted', () => (result.ended = result.ended === 'end' ? 'aborted' : result.ended));
        req.on('close', () => resolve({ ...result, rstCode: req.rstCode }));
      });
    } finally {
      session.close();
    }
  };

  /** The exchange once its response body is recorded, with that body. */
  const recorded = async (urlPath: string) => {
    const api = await apiClient(backend.apiPort);
    try {
      let found: ExchangeSummary | undefined;
      await expect
        .poll(
          () =>
            (found = latestExchange(api.messages, (e) => e.path === urlPath && e.responseSize !== undefined)),
        )
        .toBeTruthy();
      // Give a late update (failure, duration) time to arrive, then take the newest copy.
      await new Promise((resolve) => setTimeout(resolve, 300));
      const detail = await api.send<ExchangeDetail>({ command: 'getExchange', exchangeId: found!.id });
      const body = await api.send<BodyContent>({
        command: 'getBody',
        exchangeId: found!.id,
        side: 'response',
      });
      return {
        summary: latestExchange(api.messages, (e) => e.id === found!.id)!,
        detail,
        stored: Buffer.from(body.base64, 'base64').toString(),
      };
    } finally {
      api.close();
    }
  };

  it('passes on and records a response the server finishes: the control', async () => {
    const client = await viaWirescry('/complete');
    expect(client).toMatchObject({ status: 200, body: FIRST + LAST, ended: 'end' });
    expect(client.rstCode).toBe(http2.constants.NGHTTP2_NO_ERROR);
    const { summary, detail, stored } = await recorded('/complete');
    expect(stored).toBe(FIRST + LAST);
    expect(detail.responseBody).toEqual({ size: 20, stored: 20 });
    expect(summary.status).toBe(200);
    expect(summary.failure).toBeUndefined();
    expect(summary.durationMs).toBeGreaterThanOrEqual(40);
  });

  for (const [urlPath, how] of [
    ['/reset', 'resets the stream with an error'],
    ['/drop', 'closes the whole connection with an error'],
  ] as const) {
    it(`tells the client and records the failure when the server ${how}`, async () => {
      const client = await viaWirescry(urlPath);
      expect(client.status).toBe(200);
      // Not a clean end: the client can tell the response is cut off.
      expect(client.ended).not.toBe('end');
      expect(client.rstCode).not.toBe(http2.constants.NGHTTP2_NO_ERROR);
      expect(client.body.startsWith(FIRST)).toBe(true);

      const { summary, detail, stored } = await recorded(urlPath);
      // What the client got, no more, no less, marked as incomplete.
      expect(stored).toBe(client.body);
      expect(detail.responseBody).toMatchObject({ incomplete: true, size: client.body.length });
      expect(summary.status).toBe(200);
      expect(summary.failure).toMatchObject({ partial: true });
      expect(summary.durationMs).toBeDefined();
    });
  }
});
