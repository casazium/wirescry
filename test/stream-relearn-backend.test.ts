/**
 * A window stream the mask worker lost is taught again with teaching jobs, not masking ones (none
 * of it is shown), and a page is shown only if all of it was taught. Through a real backend and
 * worker, with the window's teaching jobs counted and made to fail or lose the stream on demand.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunningBackend } from '../src/backend/backend';
import type { McpStatus, SseEventsView, WebSocketMessages } from '../src/shared/api';
import { apiClient, exchangesIn, TOKEN, UI_ORIGIN } from './helpers';

type RealMasker = import('../src/backend/masker').Masker;

const calls = vi.hoisted(() => ({
  learn: 0,
  mask: 0,
  /** An agent's WebSocket jobs. */
  agentLearn: 0,
  agentMask: 0,
  /** The window's teaching jobs fail. */
  fail: false,
  /** The window's teaching jobs after the first say the stream was lost (the worker restarted). */
  lose: false,
  /** The window's masking jobs from partway say the stream was lost once it's been taught again. */
  loseAfterTeaching: false,
  /** An agent's next masking job from partway says the stream was lost (once). */
  loseAgentOnce: false,
}));

vi.mock('../src/backend/masker', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/backend/masker')>();
  const windows = (group: string) => !group.startsWith(real.AGENT_GROUP);
  class Masker extends real.Masker {
    override async maskMessages(...args: Parameters<RealMasker['maskMessages']>) {
      if (windows(args[0])) calls.mask++;
      else calls.agentMask++;
      const answer = await super.maskMessages(...args);
      if ('failed' in answer || args[1].stream.fresh) return answer;
      if (!windows(args[0])) {
        if (!calls.loseAgentOnce) return answer;
        calls.loseAgentOnce = false;
        return { ...answer, lost: true };
      }
      return calls.loseAfterTeaching && calls.learn > 0 ? { ...answer, lost: true } : answer;
    }
    override async maskEvents(...args: Parameters<RealMasker['maskEvents']>) {
      if (windows(args[0])) calls.mask++;
      return super.maskEvents(...args);
    }
    override async learnMessages(...args: Parameters<RealMasker['learnMessages']>) {
      if (!windows(args[0])) {
        calls.agentLearn++;
        return super.learnMessages(...args);
      }
      calls.learn++;
      if (calls.fail) return { failed: real.MASK_FAILED };
      const answer = await super.learnMessages(...args);
      return calls.lose && !args[1].stream.fresh && !('failed' in answer)
        ? { ...answer, lost: true }
        : answer;
    }
    override async learnEvents(...args: Parameters<RealMasker['learnEvents']>) {
      if (!windows(args[0])) return super.learnEvents(...args);
      calls.learn++;
      if (calls.fail) return { failed: real.MASK_FAILED };
      const answer = await super.learnEvents(...args);
      return calls.lose && !args[1].stream.fresh && !('failed' in answer)
        ? { ...answer, lost: true }
        : answer;
    }
  }
  return { ...real, Masker };
});

const { startBackend } = await import('../src/backend/backend');

// Fake tokens, built at run time so the file itself holds nothing a secret scanner flags.
const DEEP = 'Wc5tYh1N' + 'b8Mk3Pq7Jz2R';
const SSE = 'Gt2rKs9L' + 'w4Dv7Bn1Xq5E';

const textOf = (m: WebSocketMessages['messages'][number]): string | undefined =>
  m.masked && 'text' in m.masked ? m.masked.text : undefined;
const hiddenOf = (m: WebSocketMessages['messages'][number]): string | undefined =>
  m.masked && 'hidden' in m.masked ? m.masked.hidden : undefined;

describe('a lost window stream taught again', () => {
  let dir: string;
  let backend: RunningBackend;
  let api: Awaited<ReturnType<typeof apiClient>>;
  const ids: Record<string, string> = {};
  const t = Date.parse('2026-11-20T12:00:00.000Z') / 1000;
  const socket = (url: string, messages: string[]) => ({
    startedDateTime: new Date(t * 1000).toISOString(),
    _resourceType: 'websocket',
    request: { method: 'GET', url, headers: [] },
    response: { status: 101, statusText: 'Switching Protocols' },
    _webSocketMessages: messages.map((data, n) => ({ type: 'receive', time: t + n, opcode: 1, data })),
  });
  const fillers = (n: number) => Array.from({ length: n }, (_, i) => `filler ${i}`);

  const importHar = async (name: string, entries: unknown[]): Promise<void> => {
    const file = path.join(dir, `${name}.har`);
    const before = exchangesIn(api.messages).length;
    await writeFile(file, JSON.stringify({ log: { entries } }));
    await backend.importHar(file);
    await vi.waitFor(() => expect(exchangesIn(api.messages).length).toBe(before + entries.length));
  };
  const messages = (exchangeId: string, extra: Record<string, unknown>) =>
    api.send<WebSocketMessages>({ command: 'getWebSocketMessages', exchangeId, mask: true, ...extra });
  const events = (exchangeId: string, extra: Record<string, unknown>) =>
    api.send<SseEventsView>({ command: 'getSseEvents', exchangeId, mask: true, ...extra });
  let evictions = 0;
  /** Reads 21 other streams as the window: the worker keeps 20 of the window's. */
  const evict = async (): Promise<void> => {
    const name = `evict${evictions++}`;
    await importHar(
      name,
      Array.from({ length: 21 }, (_, i) => socket(`wss://example.com/${name}/${i}`, ['x'])),
    );
    for (const e of exchangesIn(api.messages).filter((e) => e.path.startsWith(`/${name}/`)))
      await messages(e.id, {});
  };

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-relearn-'));
    backend = await startBackend({
      dataDir: path.join(dir, 'data'),
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
    });
    api = await apiClient(backend.apiPort);
    await importHar('streams', [
      // Taught by message 0; shown again 1,201 messages later, past two pages of 500.
      socket('wss://example.com/deep', [JSON.stringify({ token: DEEP }), ...fillers(1_200), `hello ${DEEP}`]),
      {
        startedDateTime: new Date(t * 1000).toISOString(),
        request: { method: 'GET', url: 'https://example.com/events', headers: [] },
        response: {
          status: 200,
          headers: [{ name: 'content-type', value: 'text/event-stream' }],
          content: {
            mimeType: 'text/event-stream',
            text: `data: ${JSON.stringify({ token: SSE })}\n\n${fillers(600)
              .map((f) => `data: ${f}\n\n`)
              .join('')}data: see ${SSE}\n\n`,
          },
        },
      },
    ]);
    for (const e of exchangesIn(api.messages)) ids[e.path.slice(1)] = e.id;
  });

  afterAll(async () => {
    api?.close();
    await backend?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    Object.assign(calls, {
      learn: 0,
      mask: 0,
      fail: false,
      lose: false,
      loseAfterTeaching: false,
      loseAgentOnce: false,
    });
  });

  /** The deep stream's first page, then lost: what's taught again starts from nothing. */
  const firstThenLost = async () => {
    const first = await messages(ids.deep!, { after: -1, learnedSince: { since: 0 } });
    await evict();
    Object.assign(calls, { learn: 0, mask: 0 });
    return first.learned!;
  };

  it('teaches a lost WebSocket with teaching jobs only, then masks the page once more', async () => {
    const learned = await firstThenLost();
    const page = await messages(ids.deep!, { after: 1_200, learnedSince: { id: learned.id, since: 1 } });
    expect(textOf(page.messages.at(-1)!)).toBe('hello [redacted]');
    expect(JSON.stringify(page.messages)).not.toContain(DEEP);
    // 1,202 messages kept: three teaching jobs of 500; the page masked twice (lost, then again).
    expect(calls).toMatchObject({ learn: 3, mask: 2 });
  });

  it('teaches a lost WebSocket the same way for messages asked for again', async () => {
    const learned = await firstThenLost();
    const again = await messages(ids.deep!, { indices: [1_201], learnedSince: { id: learned.id, since: 1 } });
    expect(textOf(again.messages[0]!)).toBe('hello [redacted]');
    expect(calls).toMatchObject({ learn: 3, mask: 2 });
  });

  it('shows nothing of the page when a teaching job fails', async () => {
    const learned = await firstThenLost();
    calls.fail = true;
    const page = await messages(ids.deep!, { after: 1_200, learnedSince: { id: learned.id, since: 1 } });
    expect(page.messages).toHaveLength(1);
    expect(hiddenOf(page.messages[0]!)).toBeDefined();
    expect(page.messages[0]!.base64).toBe('');
    expect(JSON.stringify(page.messages)).not.toContain(DEEP);
    // Stopped at the first: not shown, not masked again.
    expect(calls).toMatchObject({ learn: 1, mask: 1 });
    const again = await messages(ids.deep!, { indices: [1_201], learnedSince: { id: learned.id, since: 1 } });
    expect(hiddenOf(again.messages[0]!)).toBeDefined();
    expect(JSON.stringify(again.messages)).not.toContain(DEEP);
  });

  it('shows nothing of the page when the stream is lost again partway through teaching it', async () => {
    const learned = await firstThenLost();
    calls.lose = true;
    const page = await messages(ids.deep!, { after: 1_200, learnedSince: { id: learned.id, since: 1 } });
    expect(hiddenOf(page.messages[0]!)).toBeDefined();
    expect(JSON.stringify(page.messages)).not.toContain(DEEP);
    expect(calls).toMatchObject({ learn: 2, mask: 1 });
  });

  it('shows nothing of the page when it’s lost again after the stream was taught', async () => {
    const learned = await firstThenLost();
    calls.loseAfterTeaching = true;
    const page = await messages(ids.deep!, { after: 1_200, learnedSince: { id: learned.id, since: 1 } });
    expect(hiddenOf(page.messages[0]!)).toBeDefined();
    expect(page.messages[0]!.base64).toBe('');
    expect(JSON.stringify(page.messages)).not.toContain(DEEP);
    expect(calls).toMatchObject({ learn: 3, mask: 2 });
  });

  it('leaves an agent’s lost stream to the agent’s reader, never teaching the window’s', async () => {
    const s = net.createServer();
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    const port = (s.address() as net.AddressInfo).port;
    await new Promise((resolve) => s.close(resolve));
    const mcp = await api.send<McpStatus>({ command: 'setMcp', enabled: true, port });
    const call = async (args: Record<string, unknown>): Promise<string> => {
      const res = await fetch(mcp.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${mcp.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call',
          'mcp-name': 'get_websocket_messages',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'get_websocket_messages',
            arguments: args,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      });
      expect(res.status).toBe(200);
      return res.text();
    };
    // Read once, so the reader has taught it; then the next page finds it lost.
    await call({ id: ids.deep, limit: 5 });
    calls.loseAgentOnce = true;
    Object.assign(calls, { learn: 0, mask: 0, agentLearn: 0, agentMask: 0 });
    const out = await call({ id: ids.deep, after: 1_200 });
    expect(calls.loseAgentOnce).toBe(false);
    expect(out).toContain('hello [redacted]');
    expect(out).not.toContain(DEEP);
    // Taught again by the agent's reader, as the agent's, with teaching jobs: the 1,202 messages
    // in three, and the page masked only twice (lost, then once taught). No window job of any kind.
    expect(calls).toMatchObject({ learn: 0, mask: 0, agentMask: 2 });
    expect(calls.agentLearn).toBeGreaterThanOrEqual(3);
  });

  it('teaches a lost event stream with teaching jobs only, and shows nothing if one fails', async () => {
    const first = await events(ids.events!, { after: 0, learnedSince: { since: 0 } });
    await evict();
    Object.assign(calls, { learn: 0, mask: 0 });
    const look = await events(ids.events!, { after: 600, learnedSince: { id: first.learned!.id, since: 1 } });
    const last = look.items.at(-1)!;
    // The item that shows the token again, whose index the store gave it.
    const seeAt = last.index;
    expect(last.kind === 'event' && last.data).toBe('see [redacted]');
    expect(JSON.stringify(look.items)).not.toContain(SSE);
    // 602 items: two teaching jobs of 500.
    expect(calls).toMatchObject({ learn: 2, mask: 2 });
    // Lost again; an item asked for again is taught the same way, and shown masked.
    await evict();
    Object.assign(calls, { learn: 0, mask: 0 });
    const asked = await events(ids.events!, {
      indices: [seeAt],
      learnedSince: { id: look.learned!.id, since: 1 },
    });
    const one = asked.items[0]!;
    expect(one.kind === 'event' && one.data).toBe('see [redacted]');
    expect(calls).toMatchObject({ learn: 2, mask: 2 });
    await evict();
    Object.assign(calls, { learn: 0, mask: 0, fail: true });
    const failed = await events(ids.events!, {
      indices: [seeAt],
      learnedSince: { id: look.learned!.id, since: 1 },
    });
    expect(JSON.stringify(failed.items)).not.toContain(SSE);
    expect(failed.items[0]).toMatchObject({ unchecked: true });
    expect(calls).toMatchObject({ learn: 1, mask: 1 });
  });
});
