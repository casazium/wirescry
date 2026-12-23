import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import type { BodyContent, ExchangeDetail } from '../src/shared/api';
import { apiClient, latestExchange, TOKEN, UI_ORIGIN } from './helpers';

// Mockttp reports response bytes in batches, 20 ms after the first of each, and a server breaking
// off as two events, a turn of the event loop apart. A batch can fall before both, between them or
// after both, so the server here breaks off at many moments around 20 ms.
const BATCH_MS = 20;

describe('the last bytes before a server broke off, whenever Mockttp reports them', () => {
  let dataDir: string;
  let server: http.Server;
  let backend: RunningBackend;

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-late-body-'));
    server = http.createServer((req, res) => {
      const [, kind, delay] = req.url!.split('/');
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '1000000' });
      res.flushHeaders();
      const last = (): void => {
        res.write('L'.repeat(10));
        const at = performance.now() + Number(delay);
        const wait = (): void => {
          if (performance.now() >= at) res.socket!.destroy();
          else setImmediate(wait);
        };
        wait();
      };
      if (kind === 'first') {
        res.write('F'.repeat(10));
        setTimeout(last, 60);
      } else setTimeout(last, 20);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    backend = await startBackend({ dataDir, token: TOKEN, allowedOrigins: [UI_ORIGIN] });
  });

  afterAll(async () => {
    await backend?.stop();
    server?.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const fetchCut = (urlPath: string): Promise<string> =>
    new Promise((resolve) => {
      let got = '';
      const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
      const req = http.get(
        {
          host: '127.0.0.1',
          port: backend.proxyPort,
          path: `http://${host}${urlPath}`,
          headers: { host },
          agent: false,
        },
        (res) => {
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (got += chunk));
          res.on('error', () => undefined);
          res.on('close', () => resolve(got));
        },
      );
      req.on('error', () => resolve(got));
    });

  for (const [kind, want] of [
    ['only', 'L'.repeat(10)],
    ['first', 'F'.repeat(10) + 'L'.repeat(10)],
  ] as const) {
    it(`keeps them (${kind === 'only' ? 'the only bytes' : 'after others'})`, async () => {
      const api = await apiClient(backend.apiPort);
      const paths = Array.from(
        { length: 120 },
        (_, i) => `/${kind}/${(BATCH_MS - 3 + (i % 60) / 10).toFixed(1)}/${i}`,
      );
      const got = new Map<string, string>();
      // Only three at once, so each break stays close to its moment.
      const queue = [...paths];
      await Promise.all(
        [1, 2, 3].map(async () => {
          for (let p = queue.shift(); p; p = queue.shift()) got.set(p, await fetchCut(p));
        }),
      );
      // Past the moment the abort waits for late bytes (500 ms), when an empty body would win.
      await new Promise((resolve) => setTimeout(resolve, 900));
      const wrong: string[] = [];
      for (const p of paths) {
        const id = latestExchange(api.messages, (e) => e.path === p)!.id;
        const detail = await api.send<ExchangeDetail>({ command: 'getExchange', exchangeId: id });
        const body = await api.send<BodyContent>({ command: 'getBody', exchangeId: id, side: 'response' });
        const stored = Buffer.from(body.base64, 'base64').toString();
        if (stored !== got.get(p) || detail.responseBody?.incomplete !== true)
          wrong.push(`${p}: got ${got.get(p)}, stored ${stored} ${JSON.stringify(detail.responseBody)}`);
      }
      expect(wrong).toEqual([]);
      expect([...got.values()].filter((g) => g === want).length).toBeGreaterThan(100);
      api.close();
    }, 60_000);
  }
});
