/**
 * A real Wirescry for the end-to-end tests of security review 2's fixes (test/e2e-review2-*.test.ts):
 * a backend with its real proxy, mask worker and redact worker; an HTTPS upstream with its own CA
 * that the proxy trusts; traffic sent through the proxy as a client would; and the three places a
 * captured secret can come out: the MCP tools (over HTTP, with the token), a redacted HAR export,
 * and the window's body with View › Hide Secrets on.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateCACertificate, getLocal, type Mockttp } from 'mockttp';
import { expect, vi } from 'vitest';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { loadOrCreateCA } from '../src/backend/ca';
import type { BodyContent, BodySide, McpStatus } from '../src/shared/api';
import {
  apiClient,
  exchangesIn,
  requestViaProxy,
  startUpstreamOnPickedPort,
  systemPickedPort,
  TOKEN,
  UI_ORIGIN,
} from './helpers';

/** What an MCP tool answered: its text, and whether it's an error. */
export interface ToolAnswer {
  text: string;
  isError?: boolean;
  /** The parsed JSON after the text's first `{`, if any. */
  json?: Record<string, unknown>;
}

export interface Review2 {
  dir: string;
  upstream: Mockttp;
  backend: RunningBackend;
  api: Awaited<ReturnType<typeof apiClient>>;
  mcpStatus: McpStatus;
  /** https://localhost:<port> of the upstream. */
  base: string;
  /** Wirescry's CA certificate, which a client of the proxy trusts. */
  ca: string;
  /** Sends one HTTPS request through the proxy, and gives the exchange's id once it's complete. */
  send(
    pathAndQuery: string,
    options?: { method?: string; body?: string | Buffer; headers?: Record<string, string> },
  ): Promise<string>;
  /** Calls an MCP tool over HTTP as a 2026-07-28 client. */
  tool(name: string, args: Record<string, unknown>): Promise<ToolAnswer>;
  /** A body as the window shows it with Hide Secrets on. */
  windowBody(id: string, side: BodySide): Promise<BodyContent>;
  /** A HAR export of these exchanges, redacted unless said otherwise. */
  exportHar(
    ids: string[],
    redact?: boolean,
  ): Promise<{ result: Awaited<ReturnType<RunningBackend['exportHar']>>; text: string; har: Har }>;
  /** What the upstream answers for exactly this path and query (sent byte for byte). */
  reply(pathAndQuery: string, answer: Reply): void;
  stop(): Promise<void>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Har = { log: { entries: Array<Record<string, any>> } };

export interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

export async function startReview2(
  name: string,
  options: { maxBodySize?: number; onSecret?: (secret: string) => void } = {},
): Promise<Review2> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `wirescry-e2e-${name}-`));
  const upstreamCA = await generateCACertificate();
  const upstream = getLocal({ https: upstreamCA });
  let upstreamStarted = false;
  const routes = new Map<string, Reply>();
  let backend: RunningBackend | undefined;
  let api: Awaited<ReturnType<typeof apiClient>> | undefined;
  const stop = async () => {
    try {
      api?.close();
      await backend?.stop();
    } finally {
      try {
        if (upstreamStarted) await upstream.stop();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  };
  try {
    // Not Mockttp's own pick from 8000, where another test file's proxy can take its requests.
    await startUpstreamOnPickedPort(upstream);
    upstreamStarted = true;
    // One route for all, on the path as sent: Mockttp's matchers normalize paths, and its 503 for
    // an unmatched request quotes the URL.
    await upstream.forAnyRequest().thenCallback((req) => {
      const answer = routes.get(req.path);
      if (!answer) return { statusCode: 404, headers: { 'content-type': 'text/plain' }, body: 'no route' };
      return {
        statusCode: answer.status ?? 200,
        headers: answer.headers ?? { 'content-type': 'text/plain' },
        rawBody:
          typeof answer.body === 'string' ? Buffer.from(answer.body) : (answer.body ?? Buffer.alloc(0)),
      };
    });
    const dataDir = path.join(dir, 'data');
    backend = await startBackend({
      dataDir,
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      upstreamCAs: [upstreamCA.cert],
      ...(options.maxBodySize !== undefined ? { maxBodySize: options.maxBodySize } : {}),
      ...(options.onSecret ? { onSecret: options.onSecret } : {}),
    });
    api = await apiClient(backend.apiPort);
    // A port picked free can be taken before the listener binds it: then pick again.
    let mcpStatus: McpStatus | undefined;
    for (let attempt = 0; attempt < 5 && !mcpStatus?.listening; attempt++) {
      mcpStatus = await api.send<McpStatus>({
        command: 'setMcp',
        enabled: true,
        port: await systemPickedPort(),
      });
    }
    if (!mcpStatus?.listening) throw new Error(`The MCP server didn't listen: ${mcpStatus?.problem ?? '?'}`);
    const ca = (await loadOrCreateCA(dataDir)).cert;
    const base = `https://localhost:${upstream.port}`;
    const running = backend;
    const client = api;
    let nextId = 1;
    const tool = async (toolName: string, args: Record<string, unknown>): Promise<ToolAnswer> => {
      const res = await fetch(mcpStatus.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${mcpStatus.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call',
          'mcp-name': toolName,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: nextId++,
          method: 'tools/call',
          params: {
            name: toolName,
            arguments: args,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        result?: { content: Array<{ text: string }>; isError?: boolean };
        error?: unknown;
      };
      if (!body.result) throw new Error(`${toolName} answered no result: ${JSON.stringify(body.error)}`);
      const text = body.result.content.map((c) => c.text).join('\n');
      // A result is a banner line saying it's untrusted, then the value as JSON; an error is its text.
      let json: Record<string, unknown> | undefined;
      if (!body.result.isError)
        json = JSON.parse(text.slice(text.indexOf('\n') + 1)) as Record<string, unknown>;
      return { text, ...(body.result.isError ? { isError: true } : {}), ...(json ? { json } : {}) };
    };
    const windowBody = (id: string, side: BodySide) =>
      client.send<BodyContent>({ command: 'getBody', exchangeId: id, side, mask: true });
    return {
      dir,
      upstream,
      backend: running,
      api: client,
      mcpStatus,
      base,
      ca,
      async send(pathAndQuery, options = {}) {
        const res = await requestViaProxy(running.proxyPort, `${base}${pathAndQuery}`, ca, options);
        // Wirescry's own answer (a 502 for an upstream it couldn't reach) means no case ran.
        expect(res.status, `${pathAndQuery} through the proxy`).not.toBe(502);
        // vi.waitFor, not the client's expect.poll: cases capture in beforeAll, where poll can't run.
        let found: string | undefined;
        await vi.waitFor(
          () => {
            found = exchangesIn(client.messages).find(
              (e) => e.path === pathAndQuery && e.status !== undefined && e.responseSize !== undefined,
            )?.id;
            expect(found).toBeDefined();
          },
          { timeout: 10_000 },
        );
        return found!;
      },
      tool,
      windowBody,
      reply(pathAndQuery, answer) {
        routes.set(pathAndQuery, answer);
      },
      async exportHar(ids, redact = true) {
        const file = path.join(dir, `export-${nextId++}.har`);
        const result = await running.exportHar(file, ids, { redact });
        const text = await readFile(file, 'utf8');
        return { result, text, har: JSON.parse(text) as Har };
      },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** A fake secret, unique per call and built at run time so no file holds one a scanner flags. */
let made = 0;
export function fakeSecret(prefix = 'Zq'): string {
  made += 1;
  return `${prefix}${'Q2xA9fK3'}${made.toString(36)}${'mZ7pL1sW8eR4tY6u'}`;
}

/** Whether `text` holds `secret` in any form it could be written in: as is, JSON-escaped, percent-encoded. */
export function holds(text: string, secret: string): boolean {
  return [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)].some((f) =>
    text.includes(f),
  );
}
