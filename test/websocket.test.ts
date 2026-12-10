import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { getLocal, type Mockttp } from 'mockttp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import { WebSocketStore } from '../src/backend/websocket-store';
import type { WebSocketMessages } from '../src/shared/api';
import { apiClient, exchangesIn, TOKEN, UI_ORIGIN, startUpstreamOnPickedPort } from './helpers';

/** Opens a CONNECT tunnel through the proxy. */
function tunnel(proxyPort: number, target: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: target });
    req.once('connect', (_res, socket) => resolve(socket));
    req.once('error', reject);
    req.end();
  });
}

describe('WebSocketStore', () => {
  const msg = (text: string, fromClient = true) => ({
    fromClient,
    content: Buffer.from(text),
    isBinary: false,
    time: 0,
  });

  it('numbers messages per connection and returns those after an index', () => {
    const store = new WebSocketStore();
    store.add('a', msg('one'));
    store.add('b', msg('other'));
    store.add('a', msg('two', false));
    expect(store.count('a')).toBe(2);
    const after0 = store.get('a', 0);
    expect(after0.total).toBe(2);
    expect(
      after0.messages.map((m) => [m.index, m.fromClient, Buffer.from(m.base64, 'base64').toString()]),
    ).toEqual([[1, false, 'two']]);
  });

  it('keeps at most maxMessageBytes of each message but records its full size', () => {
    const store = new WebSocketStore({ maxMessageBytes: 4 });
    store.add('a', msg('0123456789'));
    const [m] = store.get('a').messages;
    expect(m!.size).toBe(10);
    expect(Buffer.from(m!.base64, 'base64').toString()).toBe('0123');
  });

  it('drops the oldest messages across connections to stay within the budget', () => {
    const store = new WebSocketStore({ maxTotalBytes: 10 });
    store.add('a', msg('aaaa'));
    store.add('b', msg('bbbb'));
    store.add('a', msg('cccc')); // 12 bytes now: the first 'a' message goes.
    expect(store.bytes).toBe(8);
    expect(store.get('a')).toMatchObject({ dropped: 1, total: 2 });
    expect(store.get('a').messages.map((m) => m.index)).toEqual([1]);
    expect(store.get('b').messages).toHaveLength(1);
  });

  it('picks messages by index, in order, leaving out those it no longer keeps and those not yet seen', () => {
    const store = new WebSocketStore({ maxTotalBytes: 12 });
    for (const t of ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6']) store.add('a', msg(t));
    // 14 bytes: m0 is dropped to stay within 12.
    expect(store.get('a')).toMatchObject({ dropped: 1, total: 7 });
    const picked = store.pick('a', [0, 2, 5, 6, 7, 99]);
    expect(picked.messages.map((m) => [m.index, Buffer.from(m.base64, 'base64').toString()])).toEqual([
      [2, 'm2'],
      [5, 'm5'],
      [6, 'm6'],
    ]);
    expect(picked).toMatchObject({ dropped: 1, total: 7 });
    expect(store.pick('a', []).messages).toEqual([]);
    expect(store.pick('nope', [0])).toEqual({ messages: [], dropped: 0, total: 0 });
  });

  it('forgets a deleted connection, and its bytes', () => {
    const store = new WebSocketStore();
    store.add('a', msg('abc'));
    store.delete('a');
    expect(store.bytes).toBe(0);
    expect(store.get('a')).toEqual({ messages: [], dropped: 0, total: 0 });
  });

  it('keeps numbering, reading and picking right long after the budget is passed', () => {
    // 4 bytes each within 100: 25 kept. Thousands dropped, past where dropped ones are removed.
    const store = new WebSocketStore({ maxTotalBytes: 100 });
    for (let i = 0; i < 5000; i++) store.add('a', msg(String(i).padStart(4, '0')));
    expect(store.bytes).toBe(100);
    expect(store.count('a')).toBe(5000);
    const all = store.get('a');
    expect(all).toMatchObject({ dropped: 4975, total: 5000 });
    expect(all.messages.map((m) => Buffer.from(m.base64, 'base64').toString())).toEqual(
      Array.from({ length: 25 }, (_, i) => String(4975 + i)),
    );
    expect(store.get('a', 4990).messages.map((m) => m.index)).toEqual([
      4991, 4992, 4993, 4994, 4995, 4996, 4997, 4998, 4999,
    ]);
    expect(store.get('a', 4980, 3).messages.map((m) => m.index)).toEqual([4981, 4982, 4983]);
    // Asked from before the first kept: from the first kept.
    expect(store.get('a', 10, 2).messages.map((m) => m.index)).toEqual([4975, 4976]);
    expect(store.get('a', 4999).messages).toEqual([]);
    expect(store.pick('a', [0, 4974, 4975, 4999, 5000]).messages.map((m) => m.index)).toEqual([4975, 4999]);
  });

  it('removes dropped messages, rather than only moving past them', () => {
    const store = new WebSocketStore({ maxTotalBytes: 100 });
    for (let i = 0; i < 20_000; i++) {
      store.add('a', msg('abcd'));
      // 25 kept; dropped ones are removed once there are 1,024 of them and they're half or more.
      expect(store.held('a')).toBeLessThanOrEqual(25 + 1024);
    }
    expect(store.get('a').messages).toHaveLength(25);
    store.delete('a');
    expect(store.held('a')).toBe(0);
  });

  it('reads odd arguments as filtering by index did', () => {
    const store = new WebSocketStore({ maxTotalBytes: 8 });
    for (const t of ['m0', 'm1', 'm2', 'm3', 'm4', 'm5']) store.add('a', msg(t)); // m0 and m1 dropped.
    const indices = (after?: number, limit?: number) =>
      store.get('a', after, limit).messages.map((m) => m.index);
    expect(indices(2.5)).toEqual([3, 4, 5]);
    expect(indices(-0.5)).toEqual([2, 3, 4, 5]);
    expect(indices(Number.NaN)).toEqual([]);
    expect(indices(Number.NaN, -1)).toEqual([]);
    expect(indices(Number.POSITIVE_INFINITY)).toEqual([]);
    expect(indices(Number.NEGATIVE_INFINITY)).toEqual([2, 3, 4, 5]);
    expect(indices(-1, 0)).toEqual([]);
    expect(indices(-1, -1)).toEqual([2, 3, 4]);
    expect(indices(-1, 2.5)).toEqual([2, 3]);
    expect(indices(2.5, 1.5)).toEqual([3]);
  });

  it('drops a deleted connection from the budget, and leaves a new one of the same id alone', () => {
    const store = new WebSocketStore({ maxTotalBytes: 12 });
    for (let i = 0; i < 2000; i++) store.add('a', msg('aaaa'));
    store.delete('a');
    expect(store.bytes).toBe(0);
    store.add('a', msg('new1'));
    store.add('b', msg('bbbb'));
    store.add('a', msg('new2'));
    // The old 'a' messages still listed oldest-first mustn't count against the new 'a'.
    expect(store.get('a')).toMatchObject({ dropped: 0, total: 2 });
    store.add('b', msg('bbbb')); // 16 bytes: the new 'a's first goes.
    expect(store.get('a')).toMatchObject({ dropped: 1, total: 2 });
    expect(store.bytes).toBe(12);
  });

  it('matches a store that shifts its messages, over random adds, deletes and reads', () => {
    // The plain way: each connection an array, the oldest shifted off.
    class Model {
      conns = new Map<
        string,
        { kept: Array<{ index: number; text: string }>; dropped: number; next: number }
      >();
      order: Array<{ id: string; m: { index: number; text: string } }> = [];
      bytes = 0;
      constructor(readonly max: number) {}
      add(id: string, text: string) {
        let c = this.conns.get(id);
        if (!c) this.conns.set(id, (c = { kept: [], dropped: 0, next: 0 }));
        const m = { index: c.next++, text };
        c.kept.push(m);
        this.order.push({ id, m });
        this.bytes += text.length;
        while (this.bytes > this.max && this.order.length > 0) {
          const { id: oid, m: om } = this.order.shift()!;
          const oc = this.conns.get(oid);
          if (!oc || oc.kept[0] !== om) continue;
          oc.kept.shift();
          oc.dropped++;
          this.bytes -= om.text.length;
        }
      }
      delete(id: string) {
        const c = this.conns.get(id);
        if (!c) return;
        for (const m of c.kept) this.bytes -= m.text.length;
        this.conns.delete(id);
      }
      get(id: string, after: number, limit: number) {
        const c = this.conns.get(id);
        if (!c) return { messages: [] as Array<[number, string]>, dropped: 0, total: 0 };
        const messages = c.kept
          .filter((m) => m.index > after)
          .slice(0, limit)
          .map((m): [number, string] => [m.index, m.text]);
        return { messages, dropped: c.dropped, total: c.next };
      }
      pick(id: string, indices: number[]) {
        const c = this.conns.get(id);
        if (!c) return { messages: [] as Array<[number, string]>, dropped: 0, total: 0 };
        const messages = indices.flatMap((i): Array<[number, string]> => {
          const m = c.kept.find((k) => k.index === i);
          return m ? [[m.index, m.text]] : [];
        });
        return { messages, dropped: c.dropped, total: c.next };
      }
    }
    // mulberry32: small, seeded and well mixed, so every choice below is independent of the others.
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    const plain = (r: ReturnType<WebSocketStore['get']>) => ({
      messages: r.messages.map((m): [number, string] => [
        m.index,
        Buffer.from(m.base64, 'base64').toString(),
      ]),
      dropped: r.dropped,
      total: r.total,
    });
    const store = new WebSocketStore({ maxTotalBytes: 60 });
    const model = new Model(60);
    const ids = ['a', 'b', 'c'];
    let compared = 0;
    let mostDropped = 0;
    for (let step = 0; step < 30_000; step++) {
      const id = ids[rand(3)]!;
      const op = rand(100);
      if (op < 80) {
        const text = 'x'.repeat(rand(9)) + step;
        store.add(id, msg(text));
        model.add(id, text);
      } else if (op < 81) {
        // Rarely, so a connection runs long enough to drop thousands.
        if (rand(40) === 0) {
          store.delete(id);
          model.delete(id);
        }
      } else if (op < 93) {
        const total = model.conns.get(id)?.next ?? 0;
        const after = [-1, rand(total + 2) - 1, total - 1 - rand(5), rand(total + 1) + 0.5][rand(4)]!;
        const limit = [500, rand(6), Number.MAX_SAFE_INTEGER][rand(3)]!;
        expect(plain(store.get(id, after, limit))).toEqual(model.get(id, after, limit));
        compared++;
      } else {
        const total = model.conns.get(id)?.next ?? 0;
        const indices = Array.from({ length: rand(6) }, () => rand(total + 3) - 1);
        expect(plain(store.pick(id, indices))).toEqual(model.pick(id, indices));
        compared++;
      }
      expect(store.bytes).toBe(model.bytes);
      mostDropped = Math.max(mostDropped, model.conns.get(id)?.dropped ?? 0);
    }
    // Enough dropped from one connection that dropped messages were removed in one go, often.
    expect(mostDropped).toBeGreaterThan(3000);
    expect(compared).toBeGreaterThan(5000);
  });

  it('adds messages quickly once the budget is full', () => {
    // 210 MB in 300-byte messages: about 220,000 kept at a time, and enough dropped that they're
    // removed in one go at least once. Dropping the oldest by shifting took tens of seconds here;
    // it now takes a fraction of a second.
    const store = new WebSocketStore();
    const content = Buffer.alloc(300, 0x61);
    const start = performance.now();
    for (let i = 0; i < 700_000; i++) store.add('a', { fromClient: false, content, isBinary: true, time: i });
    expect(performance.now() - start).toBeLessThan(3000);
    expect(store.held('a')).toBeLessThan(700_000);
    expect(store.get('a', 699_997).messages.map((m) => m.index)).toEqual([699_998, 699_999]);
  });
});

describe('WebSocket messages through the proxy', () => {
  let dataDir: string;
  let upstream: Mockttp;
  let backend: RunningBackend;

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-ws-test-'));
    upstream = getLocal();
    await startUpstreamOnPickedPort(upstream);
    await upstream.forAnyWebSocket().thenEcho();
    backend = await startBackend({ dataDir, token: TOKEN, allowedOrigins: [UI_ORIGIN] });
  });

  afterAll(async () => {
    await backend?.stop();
    await upstream?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('finds a WebSocket by the headers of its upgrade', async () => {
    const api = await apiClient(backend.apiPort);
    const target = `localhost:${upstream.port}`;
    const socket = await tunnel(backend.proxyPort, target);
    const ws = new WebSocket(`ws://${target}/header-search`, {
      createConnection: () => socket,
      headers: { 'x-ws-search': 'Upgrade-Me' },
    });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.close(1000);
    const exchange = () => exchangesIn(api.messages).find((e) => e.path === '/header-search');
    await expect.poll(() => exchange()?.closeCode).toBe(1000);
    const id = exchange()!.id;
    const match = async (query: string) =>
      (await api.send<{ ids: string[] }>({ command: 'matchExchanges', query })).ids;
    expect(await match('reqheader.x-ws-search=upgrade-me')).toEqual([id]);
    expect(await match('reqheader.upgrade=websocket header.x-ws-search=*')).toEqual([id]);
    expect(await match('resheader.x-ws-search=*')).toEqual([]);
    api.close();
  });

  it('records text and binary messages in both directions, in order, and the close reason', async () => {
    const api = await apiClient(backend.apiPort);
    const target = `localhost:${upstream.port}`;
    const socket = await tunnel(backend.proxyPort, target);
    const ws = new WebSocket(`ws://${target}/live`, { createConnection: () => socket });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    const replies: string[] = [];
    ws.on('message', (data, isBinary) => replies.push(isBinary ? 'binary' : data.toString()));
    ws.send('{"hello":"world"}');
    await expect.poll(() => replies.length).toBe(1);
    ws.send(Buffer.from([0, 1, 2, 255]), { binary: true });
    await expect.poll(() => replies.length).toBe(2);
    ws.close(4000, 'done here');

    const exchange = async () =>
      exchangesIn(api.messages)
        .filter((e) => e.path === '/live')
        .at(-1);
    await expect.poll(async () => (await exchange())?.closeCode).toBe(4000);
    expect(await exchange()).toMatchObject({ messageCount: 4, closeReason: 'done here', websocket: true });

    const { messages, total, dropped } = await api.send<WebSocketMessages>({
      command: 'getWebSocketMessages',
      exchangeId: (await exchange())!.id,
    });
    expect({ total, dropped }).toEqual({ total: 4, dropped: 0 });
    expect(
      messages.map((m) => [
        m.index,
        m.fromClient ? 'client' : 'server',
        m.isBinary,
        m.isBinary
          ? Buffer.from(m.base64, 'base64').toJSON().data
          : Buffer.from(m.base64, 'base64').toString(),
      ]),
    ).toEqual([
      [0, 'client', false, '{"hello":"world"}'],
      [1, 'server', false, '{"hello":"world"}'],
      [2, 'client', true, [0, 1, 2, 255]],
      [3, 'server', true, [0, 1, 2, 255]],
    ]);
    expect(messages.every((m, i) => i === 0 || m.time >= messages[i - 1]!.time)).toBe(true);

    const later = await api.send<WebSocketMessages>({
      command: 'getWebSocketMessages',
      exchangeId: (await exchange())!.id,
      after: 1,
    });
    expect(later.messages.map((m) => m.index)).toEqual([2, 3]);
    api.close();
  });
});
