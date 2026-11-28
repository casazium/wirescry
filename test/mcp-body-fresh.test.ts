/**
 * An agent's body reads when the session learns more between them (security review 2, F11): a
 * body masked before a value was known is masked again, not given from the reader's cache, and
 * one masked with the same values is given from it. Through a real backend and mask worker.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RunningBackend } from '../src/backend/backend';
import type { McpStatus } from '../src/shared/api';
import { apiClient, exchangesIn, TOKEN, UI_ORIGIN } from './helpers';

type RealMasker = import('../src/backend/masker').Masker;

/** Bodies the worker masked for agents. */
const masked = vi.hoisted(() => ({ count: 0 }));

vi.mock('../src/backend/masker', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/backend/masker')>();
  class Masker extends real.Masker {
    override async mask(...args: Parameters<RealMasker['mask']>) {
      if (args[0].startsWith(real.AGENT_GROUP)) masked.count += 1;
      return super.mask(...args);
    }
  }
  return { ...real, Masker };
});

const { startBackend } = await import('../src/backend/backend');

// A fake secret, built at run time so the file itself holds nothing a secret scanner flags.
const PASSWORD = 'hunter2' + 'Correct9Horse';
const at = '2026-11-28T12:00:00.000Z';

const entry = (url: string, text: string) => ({
  startedDateTime: at,
  request: { method: 'GET', url, headers: [] },
  response: {
    status: 200,
    headers: [{ name: 'content-type', value: 'text/plain' }],
    content: { mimeType: 'text/plain', text },
  },
});

describe('an agent’s body read after the session learned more', () => {
  let dir: string;
  let backend: RunningBackend;
  let status: McpStatus;
  let api: Awaited<ReturnType<typeof apiClient>>;

  /** Imports entries, and gives the ids of exchanges seen so far by their path, once `path` is one. */
  async function load(name: string, entries: unknown[], path_: string): Promise<Record<string, string>> {
    const file = path.join(dir, `${name}.har`);
    await writeFile(file, JSON.stringify({ log: { entries } }));
    await backend.importHar(file);
    const ids: Record<string, string> = {};
    await vi.waitFor(() => {
      for (const e of exchangesIn(api.messages)) ids[new URL(e.url).pathname.slice(1)] = e.id;
      expect(ids[path_]).toBeDefined();
    });
    return ids;
  }

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-mcp-body-fresh-'));
    backend = await startBackend({
      dataDir: path.join(dir, 'data'),
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
    });
    api = await apiClient(backend.apiPort);
    const s = net.createServer();
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    const port = (s.address() as net.AddressInfo).port;
    await new Promise((resolve) => s.close(resolve));
    status = await api.send<McpStatus>({ command: 'setMcp', enabled: true, port });
  });

  afterAll(async () => {
    api?.close();
    await backend?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  let nextId = 1;
  async function call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; isError?: boolean }> {
    const res = await fetch(status.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${status.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    return { text: json.result.content.map((c) => c.text).join('\n'), isError: json.result.isError };
  }

  it('hides a value named after the body was first read, and reuses a body masked with the same values', async () => {
    const ids = await load('first', [entry('https://example.com/notes', `note ${PASSWORD} end`)], 'notes');
    const read = () => call('get_body', { id: ids.notes, side: 'response' });
    // Nothing names it yet: shown.
    expect((await read()).text).toContain(`note ${PASSWORD} end`);
    const once = masked.count;
    // Read again, nothing learned since: from the cache, not masked again.
    expect((await read()).text).toContain(`note ${PASSWORD} end`);
    expect(masked.count).toBe(once);
    // Another exchange names it.
    await load('second', [entry(`https://example.com/login?password=${PASSWORD}`, 'ok')], 'login');
    const after = await read();
    expect(after.text).toContain('note [redacted] end');
    expect(after.text).not.toContain(PASSWORD);
    expect(masked.count).toBe(once + 1);
    // And that one is reused in turn.
    await read();
    expect(masked.count).toBe(once + 1);
  });

  it('forgets an exchange’s masked bodies when it’s removed, and all of them on Clear', async () => {
    const ids = await load('kept', [entry('https://example.com/kept', 'kept words')], 'kept');
    await call('get_body', { id: ids.kept, side: 'response' });
    const kept = backend.agentBodiesKept();
    expect(kept).toBeGreaterThanOrEqual(2);
    await api.send({ command: 'clear', ids: [ids.kept!] });
    expect(backend.agentBodiesKept()).toBe(kept - 1);
    await api.send({ command: 'clear' });
    expect(backend.agentBodiesKept()).toBe(0);
  });

  it('keeps text nothing names, and forgets what Clear took', async () => {
    await api.send({ command: 'clear' });
    const ids = await load(
      'third',
      [entry('https://example.com/again', `note ${PASSWORD} plain words`)],
      'again',
    );
    const out = await call('get_body', { id: ids.again, side: 'response' });
    // The exchange that named it was cleared: nothing names it now.
    expect(out.text).toContain(`note ${PASSWORD} plain words`);
  });
});
