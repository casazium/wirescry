import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { harEntry, parseHar, type HarEntryMeta, type HarExportItem } from '../src/backend/har';
import { collectKnown, knownPart, redactHarEntry } from '../src/backend/har-redact';
import { WebSocketStore } from '../src/backend/websocket-store';
import type { ExchangeDetail, McpStatus, WebSocketMessages } from '../src/shared/api';
import { messageCut } from '../src/shared/message-cut';
import { KnownValues } from '../src/shared/redact-body';
import { apiClient, exchangesIn, TOKEN, UI_ORIGIN } from './helpers';

// A WebSocket message cut at 64 KB is marked `_wirescryCut: true` in a HAR file, and an import
// reads the mark back, so the start of a known secret at its end stays hidden after an import.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const TOKEN_VALUE = 'mK7vQ2xZ' + '9pLw4RtY8nB3qD5s';
const KB64 = 64 * 1024;

const detail = (): ExchangeDetail => ({
  summary: {
    id: 'ws',
    method: 'GET',
    protocol: 'https',
    httpVersion: '1.1',
    host: 'example.com',
    path: '/socket',
    url: 'wss://example.com/socket',
    startedAt: 0,
    status: 101,
    websocket: true,
  },
  requestHeaders: [['authorization', `Bearer ${TOKEN_VALUE}`]],
  responseHeaders: [],
  timing: { startTimestamp: 0 },
});

interface Message {
  data: Buffer;
  isBinary?: boolean;
  size?: number;
  cut?: true;
}

const item = (messages: Message[]): HarExportItem => ({
  detail: detail(),
  requestBody: null,
  responseBody: null,
  messages: {
    messages: messages.map((m, index) => ({
      index,
      fromClient: false,
      isBinary: m.isBinary === true,
      time: index,
      size: m.size ?? m.data.length,
      ...(m.cut ? { cut: m.cut } : {}),
      base64: m.data.toString('base64'),
    })),
    dropped: 0,
    total: messages.length,
  },
});

const exported = (messages: Message[]) => {
  const meta: HarEntryMeta = { cut: { request: false, response: false }, base64Frames: [], cutFrames: [] };
  const entry = harEntry(item(messages), meta) as Json;
  return { entry, meta };
};

const redacted = (messages: Message[]) => {
  const { entry, meta } = exported(messages);
  const known = new KnownValues();
  collectKnown(knownPart(entry), known);
  return redactHarEntry(entry, meta, known).entry as Json;
};

describe('the store', () => {
  const store = new WebSocketStore();
  const add = (content: Buffer, cut?: boolean) =>
    store.add('s', {
      fromClient: true,
      isBinary: false,
      time: 0,
      content,
      ...(cut === undefined ? {} : { cut }),
    });

  it('marks a message over 64 KB as cut, and one of 64 KB or less as not', () => {
    expect(add(Buffer.alloc(KB64 + 1, 0x61)).cut).toBe(true);
    expect(add(Buffer.alloc(KB64, 0x61)).cut).toBeUndefined();
    expect(add(Buffer.from('short')).cut).toBeUndefined();
  });

  it('marks one imported marked as cut, whatever its size, and never unmarks one over 64 KB', () => {
    expect(add(Buffer.from('short'), true).cut).toBe(true);
    expect(add(Buffer.alloc(0), true).cut).toBe(true);
    expect(add(Buffer.alloc(KB64 + 10, 0x61), false).cut).toBe(true);
    expect(add(Buffer.from('short'), false).cut).toBeUndefined();
  });

  it('gives the mark back when messages are asked for by index', () => {
    const fresh = new WebSocketStore();
    fresh.add('p', { fromClient: true, isBinary: false, time: 0, content: Buffer.from('a') });
    fresh.add('p', { fromClient: true, isBinary: false, time: 1, content: Buffer.from('b'), cut: true });
    expect(fresh.pick('p', [1, 0]).messages.map((m) => [m.index, m.cut])).toEqual([
      [1, true],
      [0, undefined],
    ]);
  });

  it('keeps the mark on the right message when earlier ones are dropped for space', () => {
    const small = new WebSocketStore({ maxTotalBytes: 10 });
    small.add('d', { fromClient: true, isBinary: false, time: 0, content: Buffer.from('aaaaaaaa') });
    small.add('d', { fromClient: true, isBinary: false, time: 1, content: Buffer.from('bbbb'), cut: true });
    small.add('d', { fromClient: true, isBinary: false, time: 2, content: Buffer.from('cc') });
    const { messages, dropped } = small.get('d');
    expect(dropped).toBe(1);
    expect(messages.map((m) => [m.index, m.cut])).toEqual([
      [1, true],
      [2, undefined],
    ]);
  });

  it('gives the mark back with each message it lists', () => {
    const fresh = new WebSocketStore();
    fresh.add('t', { fromClient: true, isBinary: false, time: 0, content: Buffer.from('a'), cut: true });
    fresh.add('t', { fromClient: true, isBinary: false, time: 1, content: Buffer.from('b') });
    expect(fresh.get('t').messages.map((m) => m.cut)).toEqual([true, undefined]);
  });
});

describe('messageCut', () => {
  it('is true for a marked message, or one with fewer bytes than its size', () => {
    expect(messageCut({ cut: true, size: 5 }, 5)).toBe(true);
    expect(messageCut({ size: 10 }, 5)).toBe(true);
  });

  it('is false for a whole, unmarked message', () => {
    expect(messageCut({ size: 5 }, 5)).toBe(false);
    expect(messageCut({ cut: undefined, size: 0 }, 0)).toBe(false);
  });
});

describe('HAR export', () => {
  it('marks text and binary messages of which only the start is written', () => {
    const { entry, meta } = exported([
      { data: Buffer.from('a'.repeat(10)), size: KB64 + 100 },
      { data: Buffer.from([1, 2, 3]), isBinary: true, size: KB64 + 100 },
      { data: Buffer.from('imported, marked'), cut: true },
      { data: Buffer.alloc(KB64, 0x62) },
      { data: Buffer.from('whole') },
    ]);
    expect((entry._webSocketMessages as Json[]).map((m) => m._wirescryCut)).toEqual([
      true,
      true,
      true,
      undefined,
      undefined,
    ]);
    expect(meta.cutFrames).toEqual([0, 1, 2]);
    expect(entry.comment).toContain('3 WebSocket messages were cut to their first 64 KB.');
  });

  it('writes a text message cut inside a character as the text before it', () => {
    // "é" is two bytes; the cut keeps only the first.
    const bytes = Buffer.concat([Buffer.from('note caf'), Buffer.from('é').subarray(0, 1)]);
    const { entry, meta } = exported([{ data: bytes, size: KB64 + 1 }]);
    const [message] = entry._webSocketMessages as [Json];
    expect(message).toMatchObject({ opcode: 1, data: 'note caf', _wirescryCut: true });
    expect(meta.base64Frames).toEqual([]);
  });

  it('drops a cut 3- or 4-byte character’s first bytes, however many were kept', () => {
    const euro = Buffer.from('€'); // 3 bytes
    const face = Buffer.from('😀'); // 4 bytes
    const cases = [
      ...[1, 2].map((n) => Buffer.concat([Buffer.from('x '), euro.subarray(0, n)])),
      ...[1, 2, 3].map((n) => Buffer.concat([Buffer.from('x '), face.subarray(0, n)])),
    ];
    const { entry, meta } = exported(cases.map((data) => ({ data, size: KB64 + 1 })));
    expect((entry._webSocketMessages as Json[]).map((m) => m.data)).toEqual(cases.map(() => 'x '));
    expect(meta.base64Frames).toEqual([]);
    // A whole character at the cut is kept.
    const at = exported([{ data: Buffer.from('x €'), size: KB64 + 1 }]);
    expect((at.entry._webSocketMessages as Json[])[0]!.data).toBe('x €');
  });

  it('drops a single trailing byte that can’t begin a character at a cut, as a reader would', () => {
    const { entry } = exported([{ data: Buffer.from([0x61, 0xff]), size: KB64 + 1 }]);
    expect((entry._webSocketMessages as Json[])[0]!.data).toBe('a');
  });

  it('marks an empty message imported as cut, and reads it back', async () => {
    const { entry } = exported([{ data: Buffer.alloc(0), cut: true }]);
    const [message] = entry._webSocketMessages as [Json];
    expect(message).toMatchObject({ data: '', _wirescryCut: true });
    const parsed = await parseHar(
      JSON.stringify({
        log: {
          entries: [
            {
              startedDateTime: '2026-12-01T12:00:00.000Z',
              _resourceType: 'websocket',
              request: { method: 'GET', url: 'wss://example.com/socket' },
              response: { status: 101 },
              _webSocketMessages: [{ ...message, time: 1_796_212_801 }],
            },
          ],
        },
      }),
      10,
    );
    expect(parsed.exchanges[0]!.messages).toMatchObject([{ content: Buffer.alloc(0), cut: true }]);
  });

  it('still writes as base64 a whole text message that isn’t UTF-8, or a cut one not just short a character', () => {
    const whole = Buffer.concat([Buffer.from('caf'), Buffer.from('é').subarray(0, 1)]);
    const broken = Buffer.from([0x61, 0xff, 0x62]);
    const { entry, meta } = exported([{ data: whole }, { data: broken, size: KB64 + 1 }]);
    const [first, second] = entry._webSocketMessages as [Json, Json];
    expect(first.data).toBe(whole.toString('base64'));
    expect(second.data).toBe(broken.toString('base64'));
    expect(meta.base64Frames).toEqual([0, 1]);
  });
});

describe('redacted HAR export', () => {
  it('keeps the mark, as true only, on messages it writes', () => {
    const entry = redacted([
      { data: Buffer.from('plain words'), size: KB64 + 1 },
      { data: Buffer.from('whole') },
    ]);
    expect((entry._webSocketMessages as Json[]).map((m) => m._wirescryCut)).toEqual([true, undefined]);
  });

  it('redacts the start of a known secret at a cut text message’s end, and not at a whole one’s', () => {
    const tail = `see ${TOKEN_VALUE.slice(0, 12)}`;
    const entry = redacted([{ data: Buffer.from(tail), size: KB64 + 1 }, { data: Buffer.from(tail) }]);
    const [cut, whole] = entry._webSocketMessages as [Json, Json];
    expect(cut.data).toBe('see [redacted]');
    expect(whole.data).toBe(tail);
  });

  it('treats a cut binary message as a whole one: left out if it shows a known secret, else as is', () => {
    const holds = Buffer.from(`\u0001auth ${TOKEN_VALUE} more`);
    const plain = Buffer.from('\u0001just bytes');
    const entry = redacted([
      { data: holds, isBinary: true, size: KB64 + 1 },
      { data: holds, isBinary: true },
      { data: plain, isBinary: true, size: KB64 + 1 },
    ]);
    const [cutHolds, wholeHolds, cutPlain] = entry._webSocketMessages as [Json, Json, Json];
    expect([cutHolds.data, wholeHolds.data]).toEqual(['', '']);
    expect(cutHolds._wirescryCut).toBeUndefined();
    expect(cutPlain).toMatchObject({ opcode: 2, data: plain.toString('base64'), _wirescryCut: true });
  });

  it('leaves out a cut binary message whose end starts a known secret, and keeps it whole', () => {
    const ending = Buffer.concat([
      Buffer.from([0x80, 0x81, 0x05]),
      Buffer.from(`see ${TOKEN_VALUE.slice(0, 12)}`),
    ]);
    const entry = redacted([
      { data: ending, isBinary: true, size: KB64 + 1 },
      { data: ending, isBinary: true },
    ]);
    const [cut, whole] = entry._webSocketMessages as [Json, Json];
    expect(cut.data).toBe('');
    expect(whole.data).toBe(ending.toString('base64'));
  });

  it('hides a secret’s start of 8 characters at a cut text message’s end, and not one of 7', () => {
    const entry = redacted([
      { data: Buffer.from(`see ${TOKEN_VALUE.slice(0, 8)}`), size: KB64 + 1 },
      { data: Buffer.from(`see ${TOKEN_VALUE.slice(0, 7)}`), size: KB64 + 1 },
    ]);
    const [eight, seven] = entry._webSocketMessages as [Json, Json];
    expect(eight.data).toBe('see [redacted]');
    expect(seven.data).toBe(`see ${TOKEN_VALUE.slice(0, 7)}`);
  });

  it('copies a mark only as true, whatever an entry handed to it says', () => {
    const { entry, meta } = exported([{ data: Buffer.from('one') }, { data: Buffer.from('two') }]);
    (entry._webSocketMessages as Json[])[0]!._wirescryCut = 'true';
    (entry._webSocketMessages as Json[])[1]!._wirescryCut = { evil: 1 };
    const out = redactHarEntry(entry, meta, new KnownValues()).entry as Json;
    expect((out._webSocketMessages as Json[]).map((m) => m._wirescryCut)).toEqual([undefined, undefined]);
  });

  it('drops the mark from a message it leaves out', () => {
    // A binary message holding the whole token is left out.
    const entry = redacted([
      { data: Buffer.from(`\u0000${TOKEN_VALUE}\u0000`), isBinary: true, size: KB64 + 1 },
    ]);
    const [message] = entry._webSocketMessages as [Json];
    expect(message.data).toBe('');
    expect(message._wirescryCut).toBeUndefined();
  });
});

describe('HAR import', () => {
  const file = (marks: unknown[]) =>
    JSON.stringify({
      log: {
        entries: [
          {
            startedDateTime: '2026-12-01T12:00:00.000Z',
            _resourceType: 'websocket',
            request: { method: 'GET', url: 'wss://example.com/socket' },
            response: { status: 101 },
            _webSocketMessages: marks.map((mark, i) => ({
              type: 'receive',
              time: 1_796_212_800 + i,
              opcode: 1,
              data: `message ${i}`,
              ...(mark === 'missing' ? {} : { _wirescryCut: mark }),
            })),
          },
        ],
      },
    });

  it('reads the mark on a binary message too', async () => {
    const parsed = await parseHar(
      JSON.stringify({
        log: {
          entries: [
            {
              startedDateTime: '2026-12-01T12:00:00.000Z',
              _resourceType: 'websocket',
              request: { method: 'GET', url: 'wss://example.com/socket' },
              response: { status: 101 },
              _webSocketMessages: [
                { type: 'receive', time: 1_796_212_801, opcode: 2, data: 'AQID', _wirescryCut: true },
                { type: 'receive', time: 1_796_212_802, opcode: 2, data: 'AQID' },
              ],
            },
          ],
        },
      }),
      10,
    );
    expect(parsed.exchanges[0]!.messages!.map((m) => [m.isBinary, m.cut])).toEqual([
      [true, true],
      [true, undefined],
    ]);
  });

  it('reads the mark only as true', async () => {
    const parsed = await parseHar(file([true, 'true', 1, {}, false, null, 'missing']), 100);
    expect(parsed.exchanges[0]!.messages!.map((m) => m.cut)).toEqual([
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe('imported, then masked and exported again', () => {
  let dir: string;
  let backend: RunningBackend;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-ws-cut-'));
    backend = await startBackend({
      dataDir: path.join(dir, 'data'),
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
    });
  });
  afterAll(async () => {
    await backend?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('hides a known secret’s start at a marked message’s end, keeps the mark, and leaves an unmarked one', async () => {
    const tail = `see ${TOKEN_VALUE.slice(0, 12)}`;
    const big = 'x'.repeat(KB64 + 20);
    const har = path.join(dir, 'in.har');
    await writeFile(
      har,
      JSON.stringify({
        log: {
          entries: [
            {
              startedDateTime: '2026-12-01T12:00:00.000Z',
              _resourceType: 'websocket',
              request: {
                method: 'GET',
                url: 'wss://example.com/socket',
                headers: [{ name: 'Authorization', value: `Bearer ${TOKEN_VALUE}` }],
              },
              response: { status: 101 },
              _webSocketMessages: [
                { type: 'receive', time: 1_796_212_801, opcode: 1, data: tail, _wirescryCut: true },
                { type: 'receive', time: 1_796_212_802, opcode: 1, data: tail },
                // From a browser: unmarked, but over 64 KB, so cut here.
                { type: 'receive', time: 1_796_212_803, opcode: 1, data: big },
              ],
            },
          ],
        },
      }),
    );
    const api = await apiClient(backend.apiPort);
    try {
      await backend.importHar(har);
      await expect.poll(() => exchangesIn(api.messages).length).toBe(1);
      const [socket] = exchangesIn(api.messages);
      const page = await api.send<WebSocketMessages>({
        command: 'getWebSocketMessages',
        exchangeId: socket!.id,
        mask: true,
      });
      expect(page.messages.map((m) => m.cut)).toEqual([true, undefined, true]);
      const texts = page.messages.map((m) => (m.masked && 'text' in m.masked ? m.masked.text : undefined));
      expect(texts[0]).toBe('see [redacted]');
      expect(texts[1]).toBe(tail);

      const again = path.join(dir, 'again.har');
      await backend.exportHar(again, [socket!.id], { redact: false });
      const [entry] = JSON.parse(await readFile(again, 'utf8')).log.entries;
      expect((entry._webSocketMessages as Json[]).map((m) => m._wirescryCut)).toEqual([
        true,
        undefined,
        true,
      ]);
      expect((entry._webSocketMessages as Json[])[2]!.data.length).toBe(KB64);

      // Agents get the mark too, and the secret's start hidden.
      const port = await new Promise<number>((resolve) => {
        const s = net.createServer().listen(0, '127.0.0.1', () => {
          const p = (s.address() as net.AddressInfo).port;
          s.close(() => resolve(p));
        });
      });
      const status = await api.send<McpStatus>({ command: 'setMcp', enabled: true, port });
      const res = await fetch(status.url!, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${status.token}`,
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
            arguments: { id: socket!.id },
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      });
      const answer = (await res.json()) as { result: { content: Array<{ text: string }> } };
      const text = answer.result.content.map((c) => c.text).join('\n');
      const agentMessages = (
        JSON.parse(text.slice(text.indexOf('{'))) as { messages: Array<{ cut?: boolean; text?: string }> }
      ).messages;
      expect(agentMessages.map((m) => m.cut)).toEqual([true, undefined, true]);
      expect(agentMessages[0]!.text).toBe('see [redacted]');
      expect(agentMessages[1]!.text).toBe(tail);

      const redactedFile = path.join(dir, 'again-redacted.har');
      await backend.exportHar(redactedFile, [socket!.id], { redact: true });
      const [clean] = JSON.parse(await readFile(redactedFile, 'utf8')).log.entries;
      const messages = clean._webSocketMessages as Json[];
      expect(messages[0]).toMatchObject({ data: 'see [redacted]', _wirescryCut: true });
      expect(messages[1]!.data).toBe(tail);
    } finally {
      api.close();
    }
  });
});
