/**
 * Replies made by a plugin's rule (a callback step, or `beforeRequest` on a pass-through step) with
 * no body and no trailers go out over HTTP/2 as one block of headers marked as the end of the
 * stream: a gRPC "Trailers-Only" reply. Mockttp does this itself from 4.8.0 (Wirescry's patch did
 * before); without it, the headers go first and the end follows on its own, and gRPC clients then
 * report INTERNAL instead of the status.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http2 from 'node:http2';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import * as mockttp from 'mockttp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import type { BackendPlugin, BackendPluginHost, PluginRule } from '../src/plugin-api/backend';
import { PLUGIN_API_VERSION } from '../src/plugin-api/version';
import type { ExchangeDetail, ExchangeSummary } from '../src/shared/api';
import { apiClient, exchangesIn, httpViaProxy, TOKEN, tunnelThroughProxy, UI_ORIGIN } from './helpers';

const HOST = 'grpc-mock.test';
const GRPC = { 'content-type': 'application/grpc' };
const NOT_FOUND = { ...GRPC, 'grpc-status': '5', 'grpc-message': 'order%2042%20not%20found' };

type Reply = mockttp.requestSteps.CallbackResponseMessageResult;

/** Each path's reply, as a plugin's callback returns it. */
const REPLIES: Record<string, () => Reply> = {
  '/trailers-only': () => ({ statusCode: 200, headers: NOT_FOUND }),
  '/empty-string-body': () => ({ statusCode: 200, headers: NOT_FOUND, body: '' }),
  '/empty-raw-body': () => ({ statusCode: 200, headers: NOT_FOUND, rawBody: Buffer.alloc(0) }),
  '/no-status-code': () => ({ headers: NOT_FOUND }),
  '/not-found': () => ({ statusCode: 404, statusMessage: 'Not Found' }),
  '/cookies': () => ({
    statusCode: 200,
    headers: { ...GRPC, 'grpc-status': '16', 'set-cookie': ['a=1', 'b=2'] },
  }),
  '/with-body': () => ({ statusCode: 200, headers: { 'content-type': 'text/plain' }, body: 'all of it' }),
  '/with-raw-body': () => ({ statusCode: 200, headers: GRPC, rawBody: Buffer.from([0, 0, 0, 0, 0]) }),
  '/with-trailers': () => ({
    statusCode: 200,
    headers: GRPC,
    trailers: { 'grpc-status': '5', 'grpc-message': 'gone' },
  }),
  '/with-empty-trailers': () => ({ statusCode: 200, headers: GRPC, trailers: {} }),
  '/json': () => ({ statusCode: 200, json: {} }),
  '/status-101': () => ({ statusCode: 101, headers: NOT_FOUND }),
  '/status-150': () => ({ statusCode: 150, headers: NOT_FOUND }),
  '/status-600': () => ({ statusCode: 600, headers: NOT_FOUND }),
  '/status-fraction': () => ({ statusCode: 200.5, headers: NOT_FOUND }),
  '/bad-header-name': () => ({ statusCode: 200, headers: { ...NOT_FOUND, 'bad name': 'x' } }),
  '/bad-header-value': () => ({ statusCode: 200, headers: { ...NOT_FOUND, 'x-note': 'a\nb' } }),
  '/connection-header': () => ({ statusCode: 200, headers: { ...NOT_FOUND, connection: 'close' } }),
  '/transfer-encoding': () => ({
    statusCode: 200,
    headers: { ...NOT_FOUND, 'Transfer-Encoding': 'chunked', 'keep-alive': 'timeout=5' },
  }),
  '/transfer-encoding-body': () => ({
    statusCode: 200,
    headers: { 'content-type': 'text/plain', 'Transfer-Encoding': 'chunked' },
    body: 'all of it',
  }),
  '/type-twice': () => ({
    statusCode: 200,
    // Mockttp's type allows one Content-Type, but a plugin's reply can still give two.
    headers: {
      'content-type': ['application/grpc', 'application/grpc'],
      'grpc-status': '5',
    } as unknown as Record<string, string>,
  }),
  '/vary-twice': () => ({ statusCode: 200, headers: { ...NOT_FOUND, vary: ['a', 'b'] } }),
  '/vary-twice-empty-raw-body': () => ({
    statusCode: 200,
    headers: { ...NOT_FOUND, vary: ['a', 'b'] },
    rawBody: Buffer.alloc(0),
  }),
  '/raw-cookies': () => ({
    statusCode: 200,
    headers: [
      ['content-type', 'application/grpc'],
      ['Set-Cookie', 'a=1'],
      ['grpc-status', '16'],
      ['set-cookie', 'b=2'],
    ] as unknown as Record<string, string>,
  }),
  '/raw-vary-twice': () => ({
    statusCode: 200,
    headers: [
      ['content-type', 'application/grpc'],
      ['Vary', 'a'],
      ['grpc-status', '5'],
      ['vary', 'b'],
    ] as unknown as Record<string, string>,
  }),
  '/undefined-header': () => ({
    statusCode: 200,
    headers: { ...NOT_FOUND, 'x-unset': undefined } as unknown as Record<string, string>,
  }),
  '/raw-headers': () => ({
    statusCode: 200,
    headers: [
      ['content-type', 'application/grpc'],
      ['grpc-status', '5'],
      ['grpc-message', 'raw'],
    ] as unknown as Record<string, string>,
  }),
  '/grpc-web': () => ({
    statusCode: 200,
    headers: { 'content-type': 'application/grpc-web+proto', 'grpc-status': '5', 'grpc-message': 'gone' },
  }),
  '/throws': () => {
    throw new Error('callback broke');
  },
};

interface H2Result {
  headers: http2.IncomingHttpHeaders;
  /** Whether the response headers were marked as the end of the stream. */
  headersEnded: boolean;
  body: Buffer;
  trailers?: http2.IncomingHttpHeaders;
  rstCode?: number;
}

describe('HTTP/2 replies from plugin rules, through Wirescry', () => {
  let dataDir: string;
  let backend: RunningBackend;
  let ca: string;
  let emptyFile: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-callback-headers-only-'));
    emptyFile = path.join(dataDir, 'empty.bin');
    await writeFile(emptyFile, '');
    const plugin: BackendPlugin = {
      name: 'callback-replies',
      apiVersion: PLUGIN_API_VERSION,
      async start(pluginHost) {
        await pluginHost.setProxyRules(rulesFor(pluginHost));
      },
      async handle() {
        return undefined;
      },
    };
    backend = await startBackend({
      dataDir,
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      plugins: [plugin],
      pluginsEnabled: true,
    });
    ca = await readFile(backend.caCertPath, 'utf8');
  });

  const rulesFor = (host: BackendPluginHost): PluginRule[] => {
    const onHost = new mockttp.matchers.HostnameMatcher(HOST);
    const rules: PluginRule[] = [
      {
        // As a breakpoint's request-stage reply: beforeRequest answers instead of the server.
        id: 'before-request',
        label: 'Before request',
        matchers: [onHost, new mockttp.matchers.FlexiblePathMatcher('/before-request')],
        steps: [
          host.passThroughStep({
            beforeRequest: () => ({ response: { statusCode: 200, headers: NOT_FOUND } }),
          }),
        ],
      },
      {
        id: 'empty-file',
        label: 'Empty file',
        matchers: [onHost, new mockttp.matchers.FlexiblePathMatcher('/empty-file')],
        steps: [
          new mockttp.requestSteps.FileStep(200, undefined, emptyFile, { 'content-type': 'text/plain' }),
        ],
      },
      {
        id: 'callback',
        label: 'Callback',
        matchers: [onHost],
        steps: [
          new mockttp.requestSteps.CallbackStep((request) => {
            const reply = REPLIES[new URL(request.url).pathname];
            return reply ? reply() : { statusCode: 500, body: 'no reply for this path' };
          }),
        ],
      },
    ];
    return rules;
  };

  afterAll(async () => {
    await backend?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  /** Sends one HTTP/2 request through Wirescry, noting how the response arrived. */
  const viaWirescry = async (urlPath: string): Promise<H2Result> => {
    const socket = await tunnelThroughProxy(backend.proxyPort, `${HOST}:443`);
    const secure = tls.connect({ socket, servername: HOST, ca, ALPNProtocols: ['h2'] });
    const session = http2.connect(`https://${HOST}`, { createConnection: () => secure });
    try {
      return await new Promise<H2Result>((resolve, reject) => {
        const req = session.request(
          { ':method': 'POST', ':path': urlPath, ...GRPC, te: 'trailers' },
          { endStream: true },
        );
        const chunks: Buffer[] = [];
        const result: H2Result = { headers: {}, headersEnded: false, body: Buffer.alloc(0) };
        req.on('response', (headers, flags) => {
          result.headers = headers;
          result.headersEnded = (flags & http2.constants.NGHTTP2_FLAG_END_STREAM) !== 0;
        });
        req.on('trailers', (trailers) => (result.trailers = trailers));
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('error', reject);
        req.on('close', () => resolve({ ...result, body: Buffer.concat(chunks), rstCode: req.rstCode }));
      });
    } finally {
      session.close();
    }
  };

  describe('with no body and no trailers: one block of headers, marked as the end', () => {
    it('sends a gRPC error the way gRPC servers do (Trailers-Only)', async () => {
      const result = await viaWirescry('/trailers-only');
      expect(result.headersEnded).toBe(true);
      expect(result.headers[':status']).toBe(200);
      expect(result.headers['content-type']).toBe('application/grpc');
      expect(result.headers['grpc-status']).toBe('5');
      expect(result.headers['grpc-message']).toBe('order%2042%20not%20found');
      expect(result.body.length).toBe(0);
      expect(result.trailers).toBeUndefined();
      expect(result.rstCode).toBe(http2.constants.NGHTTP2_NO_ERROR);
    });

    it.each(['/empty-string-body', '/empty-raw-body'])(
      'treats an empty body as none (%s)',
      async (urlPath) => {
        const result = await viaWirescry(urlPath);
        expect(result.headersEnded).toBe(true);
        expect(result.headers['grpc-status']).toBe('5');
        expect(result.body.length).toBe(0);
      },
    );

    it('uses status 200 when the reply gives none, as before', async () => {
      const result = await viaWirescry('/no-status-code');
      expect(result.headersEnded).toBe(true);
      expect(result.headers[':status']).toBe(200);
      expect(result.headers['grpc-status']).toBe('5');
    });

    it('does the same for any reply without a body, such as a 404', async () => {
      const result = await viaWirescry('/not-found');
      expect(result.headersEnded).toBe(true);
      expect(result.headers[':status']).toBe(404);
      expect(result.body.length).toBe(0);
    });

    it('keeps repeated headers, in order', async () => {
      const result = await viaWirescry('/cookies');
      expect(result.headersEnded).toBe(true);
      expect(result.headers['grpc-status']).toBe('16');
      expect(result.headers['set-cookie']).toEqual(['a=1', 'b=2']);
    });

    it('sends raw headers (name and value pairs) as one block too', async () => {
      const result = await viaWirescry('/raw-headers');
      expect(result.headersEnded).toBe(true);
      expect(result.headers['grpc-status']).toBe('5');
      expect(result.headers['grpc-message']).toBe('raw');
    });

    it('keeps raw Set-Cookie headers in any case together, in order', async () => {
      const result = await viaWirescry('/raw-cookies');
      expect(result.headersEnded).toBe(true);
      expect(result.headers['grpc-status']).toBe('16');
      expect(result.headers['set-cookie']).toEqual(['a=1', 'b=2']);
    });

    it('leaves out a header with no value', async () => {
      const result = await viaWirescry('/undefined-header');
      expect(result.headersEnded).toBe(true);
      expect(result.headers['grpc-status']).toBe('5');
      expect(result.headers['x-unset']).toBeUndefined();
    });

    it("does it for a reply made before the request is sent on (a breakpoint's)", async () => {
      const result = await viaWirescry('/before-request');
      expect(result.headersEnded).toBe(true);
      expect(result.headers['grpc-status']).toBe('5');
      expect(result.body.length).toBe(0);
    });
  });

  // As Mockttp's fix does (httptoolkit/mockttp#232): the status and headers are set, so Node refuses
  // a bad one there, as from writeHead, or changes it as it would anyway; only repeated headers it
  // checks later, as it sends them, go the usual way.
  describe('a status or headers Node refuses or changes', () => {
    it.each([
      ['/status-101', 'Informational status codes cannot be used'],
      ['/status-150', 'Informational status codes cannot be used'],
      ['/status-600', 'Invalid status code: 600'],
      ['/bad-header-name', 'Header name must be a valid HTTP token'],
    ])("reports Node's refusal of %s as a 500", async (urlPath, error) => {
      const result = await viaWirescry(urlPath);
      expect(result.headersEnded).toBe(false);
      expect(result.headers[':status']).toBe(500);
      expect(result.body.toString()).toContain(error);
      expect(result.rstCode).toBe(http2.constants.NGHTTP2_NO_ERROR);
    });

    it.each([
      ['/status-fraction', undefined],
      ['/bad-header-value', 'x-note'],
      ['/connection-header', 'connection'],
    ])('sends %s as one block, as Node changes it', async (urlPath, dropped) => {
      const result = await viaWirescry(urlPath);
      expect(result.headersEnded).toBe(true);
      expect(result.headers[':status']).toBe(200);
      expect(result.headers['grpc-status']).toBe('5');
      if (dropped) expect(result.headers[dropped]).toBeUndefined();
      expect(result.body.length).toBe(0);
      expect(result.rstCode).toBe(http2.constants.NGHTTP2_NO_ERROR);
    });

    // HTTP/2 forbids these; Node refused them as it sent the head, and the reply never finished.
    it('leaves out per-connection headers such as Transfer-Encoding, with or without a body', async () => {
      const empty = await viaWirescry('/transfer-encoding');
      expect(empty.headersEnded).toBe(true);
      expect(empty.headers['grpc-status']).toBe('5');
      expect(empty.headers['transfer-encoding']).toBeUndefined();
      expect(empty.headers['keep-alive']).toBeUndefined();
      expect(empty.rstCode).toBe(http2.constants.NGHTTP2_NO_ERROR);
      const withBody = await viaWirescry('/transfer-encoding-body');
      expect(withBody.headers[':status']).toBe(200);
      expect(withBody.body.toString()).toBe('all of it');
      expect(withBody.headers['transfer-encoding']).toBeUndefined();
      expect(withBody.rstCode).toBe(http2.constants.NGHTTP2_NO_ERROR);
    });

    // Mockttp 4.7.0 holds an HTTP/2 head back until the body or the end, so a reply that repeats
    // a header (which goes Mockttp's own way, not the patch's) ends with its headers too.
    it.each(['/type-twice', '/vary-twice', '/raw-vary-twice', '/vary-twice-empty-raw-body'])(
      'sends %s, with a header other than Set-Cookie repeated, as one block of headers too',
      async (urlPath) => {
        const result = await viaWirescry(urlPath);
        expect(result.headersEnded).toBe(true);
        expect(result.headers[':status']).toBe(200);
        expect(result.headers['grpc-status']).toBe('5');
        expect(result.rstCode).toBe(http2.constants.NGHTTP2_NO_ERROR);
      },
    );
  });

  describe("in Wirescry's traffic list", () => {
    const recorded = async (
      urlPath: string,
    ): Promise<{ summary: ExchangeSummary; detail: ExchangeDetail }> => {
      const api = await apiClient(backend.apiPort);
      try {
        await viaWirescry(urlPath);
        let summary: ExchangeSummary | undefined;
        await expect
          .poll(() => {
            summary = exchangesIn(api.messages).findLast(
              (e) => e.path === urlPath && e.status && !e.responding,
            );
            return summary;
          })
          .toBeTruthy();
        const detail = await api.send<ExchangeDetail>({ command: 'getExchange', exchangeId: summary!.id });
        return { summary: summary!, detail };
      } finally {
        api.close();
      }
    };

    it('records a reply sent as headers alone, finished, with its headers', async () => {
      const { summary, detail } = await recorded('/trailers-only?listed');
      expect(summary.status).toBe(200);
      expect(summary.responding).toBeUndefined();
      const names = (detail.responseHeaders ?? []).map(([name]) => name.toLowerCase());
      expect(names).toEqual(expect.arrayContaining(['content-type', 'grpc-status', 'grpc-message']));
    });

    it('records repeated headers in the order sent, after :status', async () => {
      const { detail } = await recorded('/cookies?listed');
      const headers = detail.responseHeaders ?? [];
      expect(headers[0]).toEqual([':status', '200']);
      expect(headers.filter(([name]) => name === ':status')).toHaveLength(1);
      expect(headers.map(([name]) => name)).toEqual([
        ':status',
        'content-type',
        'grpc-status',
        'set-cookie',
        'set-cookie',
      ]);
      const cookies = headers.filter(([name]) => name.toLowerCase() === 'set-cookie');
      expect(cookies.map(([, value]) => value)).toEqual(['a=1', 'b=2']);
    });

    it("doesn't record a Connection header that Node dropped", async () => {
      const { detail } = await recorded('/connection-header?listed');
      const names = (detail.responseHeaders ?? []).map(([name]) => name.toLowerCase());
      expect(names).toContain('grpc-status');
      expect(names).not.toContain('connection');
    });

    it('records a reply Node refused as finished, not still arriving', async () => {
      const { summary } = await recorded('/status-101?listed');
      expect(summary.status).toBe(500);
      expect(summary.responding).toBeUndefined();
    });
  });

  describe('with a body or trailers: unchanged', () => {
    it('sends the headers first, then the body', async () => {
      const result = await viaWirescry('/with-body');
      expect(result.headersEnded).toBe(false);
      expect(result.body.toString()).toBe('all of it');
    });

    it('sends a gRPC message as it was', async () => {
      const result = await viaWirescry('/with-raw-body');
      expect(result.headersEnded).toBe(false);
      expect([...result.body]).toEqual([0, 0, 0, 0, 0]);
    });

    it('sends the status in trailers after the headers, with no body', async () => {
      const result = await viaWirescry('/with-trailers');
      expect(result.headersEnded).toBe(false);
      expect(result.headers['grpc-status']).toBeUndefined();
      expect(result.body.length).toBe(0);
      expect(result.trailers?.['grpc-status']).toBe('5');
      expect(result.trailers?.['grpc-message']).toBe('gone');
      expect(result.rstCode).toBe(http2.constants.NGHTTP2_NO_ERROR);
    });

    it('treats trailers given with none in them as no trailers', async () => {
      const result = await viaWirescry('/with-empty-trailers');
      expect(result.headersEnded).toBe(true);
      expect(result.rstCode).toBe(http2.constants.NGHTTP2_NO_ERROR);
    });

    it('sends a JSON reply with its body', async () => {
      const result = await viaWirescry('/json');
      expect(result.headersEnded).toBe(false);
      expect(result.headers['content-type']).toBe('application/json');
      expect(result.body.toString()).toBe('{}');
    });

    it("still reports a callback that throws as a 500 with Mockttp's message", async () => {
      const result = await viaWirescry('/throws');
      expect(result.headersEnded).toBe(false);
      expect(result.headers[':status']).toBe(500);
      expect(result.body.toString()).toContain('callback broke');
    });

    it('still ends a reply from an empty file', async () => {
      const result = await viaWirescry('/empty-file');
      expect(result.headers[':status']).toBe(200);
      expect(result.body.length).toBe(0);
      expect(result.rstCode).toBe(http2.constants.NGHTTP2_NO_ERROR);
    });
  });

  describe('over HTTP/1.1: unchanged', () => {
    it('sends a reply without a body, complete', async () => {
      const result = await httpViaProxy(backend.proxyPort, `http://${HOST}/not-found`);
      expect(result.status).toBe(404);
      expect(result.body).toBe('');
    });

    it('sends a gRPC-Web reply without a body, complete', async () => {
      const result = await httpViaProxy(backend.proxyPort, `http://${HOST}/grpc-web`);
      expect(result.status).toBe(200);
      expect(result.type).toBe('application/grpc-web+proto');
      expect(result.body).toBe('');
    });

    it('sends a reply with a body, complete', async () => {
      const result = await httpViaProxy(backend.proxyPort, `http://${HOST}/with-body`);
      expect(result.status).toBe(200);
      expect(result.body).toBe('all of it');
    });
  });
});
