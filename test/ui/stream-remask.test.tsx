/**
 * WebSocket messages and event stream items shown with View › Hide Secrets on are masked again
 * when the window learns more values (useStreamRemask, stream-remask.ts): an entry a new value shows
 * in is held back at once and asked for again by index; the rest stay as they are. Each case has a
 * control that must not change.
 */
import { StrictMode } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type {
  LearnedSince,
  SseEventsView as View,
  StreamLearned,
  WebSocketMessages,
} from '../../src/shared/api';
import type { SseItem } from '../../src/shared/sse';
import { KnownSecrets, SecretsHidden, type Masking } from '../../src/renderer/src/secrets';
import { SseEventsView } from '../../src/renderer/src/SseEventsView';
import { WebSocketMessagesView } from '../../src/renderer/src/WebSocketMessagesView';
import { KnownValues, secretInBytes } from '../../src/shared/redact-body';

// Fake tokens, made at run time so the file holds nothing a secret scanner flags.
const TOKEN = 'Zq9x' + 'Tk7Lm2Pw4Rt8Vn6Yb3';
const OTHER = 'Hp3k' + 'Wd8Ns5Qa1Xc7Jv2Mf';
const b64 = (bytes: string | Uint8Array) => Buffer.from(bytes).toString('base64');

const start = (values: string[] = [], covered = true): Masking => {
  const known = new KnownValues();
  for (const v of values) known.add(v);
  return { known, version: 1, covered, full: false };
};
/** The same set with more values, as a push makes it. */
const grow = (m: Masking, values: string[]): Masking => {
  for (const v of values) m.known.add(v);
  return { ...m, version: m.version + 1 };
};

const settle = async () => {
  for (let i = 0; i < 6; i++) await act(async () => undefined);
};
const later = async (ms: number) => {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
  await settle();
};
/** Everything on the page: text and attributes. */
const everything = (): string => {
  const parts = [document.body.textContent ?? ''];
  for (const el of document.body.querySelectorAll('*')) for (const a of el.attributes) parts.push(a.value);
  return parts.join('\n');
};
/** Where each known value is in the text, as the backend's byte ranges (ASCII here). */
const rangesOf = (text: string, knows: string[]): Array<[number, number]> => {
  const out: Array<[number, number]> = [];
  for (const v of knows)
    for (let at = text.indexOf(v); at >= 0; at = text.indexOf(v, at + 1)) out.push([at, at + v.length]);
  // One span each, as the backend gives: a range inside another isn't listed.
  return out
    .filter(([s, e], i) => !out.some(([s2, e2], j) => j !== i && s2 <= s && e <= e2 && e2 - s2 > e - s))
    .sort((a, b) => a[0] - b[0]);
};
const mask = (text: string, knows: string[]): string => {
  let out = text;
  for (const v of knows) out = out.split(v).join('[redacted]');
  return out;
};

interface Sent {
  command: string;
  after?: number;
  indices?: number[];
  mask?: boolean;
  learnedSince?: LearnedSince;
}

interface Backend {
  send: Mock<(command: Sent) => Promise<unknown>>;
  /** What the backend's mask worker knows from other exchanges. */
  knows: string[];
  /** What the stream itself taught the worker, by position, in the set `id`. */
  stream: { id: string; values: string[] };
  /** Values listed per answer, at most (the backend's cap). */
  listCap?: number;
  /** Everything the worker masks with. */
  all(): string[];
  /** The stream's values past what a masked ask says the window has. */
  learnedFor(c: Sent): { learned?: StreamLearned };
  /** Answers wait for `release` while set. */
  hold: boolean;
  release(): void;
  /** Asks by index (only) wait for `release` while set. */
  holdAsks?: boolean;
  /** Asks by index fail while set: `reject`, or each answered as not checked this time. */
  fail?: 'reject' | 'unchecked';
  /** The `indices` of each ask by index. */
  asks(): number[][];
  /** Resolves when `release` is called. */
  wait(): Promise<void>;
}

function backend(): Backend {
  const waiting: Array<() => void> = [];
  const state: Backend = {
    knows: [],
    stream: { id: 'set-1', values: [] },
    all: () => [...state.knows, ...state.stream.values],
    learnedFor: (c) => {
      if (c.mask !== true || !c.learnedSince) return {};
      const { id, values } = state.stream;
      const from = c.learnedSince.id === id ? c.learnedSince.since : 0;
      const listed = values.slice(from, from + (state.listCap ?? Infinity));
      return { learned: { id, from, values: listed, size: values.length, covered: values.length } };
    },
    hold: false,
    release: () => {
      for (const go of waiting.splice(0)) go();
    },
    asks: () => state.send.mock.calls.map(([c]) => c.indices).filter((i): i is number[] => i !== undefined),
    wait: () => new Promise<void>((go) => waiting.push(go)),
    send: vi.fn<(command: Sent) => Promise<unknown>>(),
  };
  return state;
}

/** Answers once `hold` lets it, with what `answer` gives then (the worker masks as it runs). */
async function answered<T>(b: Backend, answer: () => T): Promise<T> {
  if (b.hold) await b.wait();
  return answer();
}

// ---------------------------------------------------------------- WebSocket messages

interface Socket extends Backend {
  /**
   * Messages from the start, as text (or bytes for a binary one). `utf16`: text the backend read in
   * another encoding, so its answer has no text. `size`: its size on the wire, when only its start
   * was kept. `cut`: imported from a HAR file that marked it cut, its size the kept size.
   */
  messages: Array<{ text: string; binary?: boolean; utf16?: boolean; size?: number; cut?: true }>;
  /** Messages dropped from the start. */
  dropped: number;
}

function socket(messages: Socket['messages']): Socket {
  const b = Object.assign(backend(), { messages, dropped: 0 }) as Socket;
  const one = (index: number, masked: boolean): WebSocketMessages['messages'][number] => {
    const m = b.messages[index]!;
    const cut = (m.size ?? m.text.length) > m.text.length || m.cut === true;
    const meta = {
      index,
      fromClient: false,
      isBinary: m.binary === true,
      time: index,
      size: m.size ?? m.text.length,
      // As the store sets it: only the start was kept.
      ...(cut ? { cut: true as const } : {}),
    };
    // A binary message's text is its bytes, one character each.
    const bytes = m.binary ? Buffer.from(m.text, 'latin1') : Buffer.from(m.text);
    if (!masked) return { ...meta, base64: bytes.toString('base64') };
    if (m.utf16) return { ...meta, base64: b64(mask(m.text, b.all())), masked: { ranges: [] } };
    if (m.binary) {
      // As the backend checks bytes: a whole value, or at a cut end, the start of one.
      const known = new KnownValues();
      for (const v of b.all()) known.add(v);
      if (secretInBytes(bytes, known, { cut }))
        return { ...meta, base64: '', masked: { hidden: 'Holds one.' } };
      return { ...meta, base64: bytes.toString('base64'), masked: { ranges: [], binary: true } };
    }
    const text = mask(m.text, b.all());
    return { ...meta, base64: b64(text), masked: { text, ranges: rangesOf(m.text, b.all()) } };
  };
  b.send.mockImplementation(async (c) => {
    if (c.command !== 'getWebSocketMessages') throw new Error(`unexpected ${c.command}`);
    if (c.indices) {
      if (b.holdAsks) await b.wait();
      if (b.fail === 'reject') {
        await answered(b, () => undefined);
        throw new Error(`failed: ${TOKEN}`);
      }
      return answered(b, () => ({
        messages: c
          .indices!.filter((i) => i >= b.dropped && i < b.messages.length)
          .map((i) =>
            b.fail === 'unchecked'
              ? { ...one(i, true), base64: '', masked: { hidden: 'Couldn’t check.', again: true as const } }
              : one(i, true),
          ),
        dropped: b.dropped,
        total: b.messages.length,
        ...b.learnedFor(c),
      }));
    }
    return answered(b, () => ({
      messages: b.messages
        .map((_, i) => i)
        .filter((i) => i > (c.after ?? -1) && i >= b.dropped)
        .map((i) => one(i, c.mask === true)),
      dropped: b.dropped,
      total: b.messages.length,
      ...b.learnedFor(c),
    }));
  });
  return b;
}

const wsView = (b: Socket, hidden: boolean, known: Masking) => (
  <SecretsHidden.Provider value={hidden}>
    <KnownSecrets.Provider value={known}>
      <WebSocketMessagesView exchangeId="ws1" messageCount={b.messages.length} send={b.send} />
    </KnownSecrets.Provider>
  </SecretsHidden.Provider>
);
const previews = (): string[] =>
  screen.queryAllByTestId('ws-message').map((row) => row.querySelector('.ws-preview')!.textContent ?? '');

describe('WebSocket messages masked again', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Shown with nothing known, then the window learns the token. */
  const learned = async (
    messages: Socket['messages'],
    opts: { knows?: boolean; fail?: Backend['fail'] } = {},
  ) => {
    const b = socket(messages);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    b.fail = opts.fail;
    if (opts.knows !== false) b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    return { b, m, view };
  };

  /** Shown with nothing known, then the window learns the token; answers held, so what's held shows. */
  const learnedHeld = async (messages: Socket['messages']) => {
    const b = socket(messages);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    b.hold = true;
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    return { b, m, view };
  };

  it('holds back only a message the new value shows in, at once, then shows it masked', async () => {
    const b = socket([{ text: `hello ${TOKEN}` }, { text: 'plain' }]);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    expect(previews()).toEqual([`hello ${TOKEN}`, 'plain']);
    b.hold = true;
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    // Before any answer: held, and the token is nowhere on the page.
    expect(previews()).toEqual(['Hiding secrets…', 'plain']);
    expect(everything()).not.toContain(TOKEN);
    await settle();
    expect(b.asks()).toEqual([[0]]);
    b.hold = false;
    b.release();
    await settle();
    expect(previews()).toEqual(['hello [redacted]', 'plain']);
    expect(b.asks()).toEqual([[0]]);
  });

  it('sends nothing for a value in no message, and doesn’t look earlier values up again', async () => {
    const b = socket([{ text: 'one' }, { text: 'two' }]);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    await settle();
    m = grow(m, [OTHER]);
    view.rerender(wsView(b, true, m));
    await later(10_000);
    expect(b.asks()).toEqual([]);
    expect(previews()).toEqual(['one', 'two']);
  });

  it('keeps a selected message’s detail while another is held, and holds the detail of a held one', async () => {
    const b = socket([{ text: `hello ${TOKEN}` }, { text: 'plain words' }]);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    fireEvent.click(screen.getAllByTestId('ws-message')[1]!);
    const detail = document.querySelector('.ws-detail')!;
    expect(detail.textContent).toContain('plain words');
    const before = detail.querySelector('.body-view');
    b.hold = true;
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    await settle();
    // The same element: not drawn again.
    expect(document.querySelector('.ws-detail .body-view')).toBe(before);
    fireEvent.click(screen.getAllByTestId('ws-message')[0]!);
    const held = document.querySelector('.ws-detail')!;
    expect(held.textContent).toContain('Hiding secrets…');
    expect(within(held as HTMLElement).getByRole('button', { name: 'Copy' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(everything()).not.toContain(TOKEN);
    b.hold = false;
    b.release();
    await settle();
    expect(document.querySelector('.ws-detail')!.textContent).toContain('hello [redacted]');
  });

  it('never matches a held message in a search, whether for its secret or another word in it', async () => {
    const { b } = await learned([{ text: `hello ${TOKEN}` }, { text: 'hello plain' }]);
    b.hold = true;
    const box = screen.getByRole('searchbox', { name: 'Search messages' });
    for (const query of [TOKEN, 'hello']) {
      fireEvent.change(box, { target: { value: query } });
      expect(previews()).toEqual(query === 'hello' ? ['hello plain'] : []);
    }
    b.hold = false;
    b.release();
    await settle();
    fireEvent.change(box, { target: { value: 'hello' } });
    expect(previews()).toEqual(['hello [redacted]', 'hello plain']);
  });

  it('holds every message while the window isn’t covered, asks for none, and shows them again after', async () => {
    const b = socket([{ text: 'one' }, { text: 'two' }]);
    const m = start();
    const view = render(wsView(b, true, m));
    await settle();
    view.rerender(wsView(b, true, { ...m, covered: false, version: 2 }));
    expect(previews()).toEqual(['Hiding secrets…', 'Hiding secrets…']);
    await later(10_000);
    view.rerender(wsView(b, true, { ...m, covered: true, version: 3 }));
    await settle();
    expect(previews()).toEqual(['one', 'two']);
    expect(b.asks()).toEqual([]);
  });

  it('asks again for one learned while it wasn’t covered, once covered', async () => {
    const b = socket([{ text: `x ${TOKEN}` }, { text: 'two' }]);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    b.knows = [TOKEN];
    m = { ...grow(m, [TOKEN]), covered: false };
    view.rerender(wsView(b, true, m));
    await later(10_000);
    expect(b.asks()).toEqual([]);
    view.rerender(wsView(b, true, { ...m, covered: true, version: m.version + 1 }));
    expect(previews()).toEqual(['Hiding secrets…', 'two']);
    await settle();
    expect(b.asks()).toEqual([[0]]);
    expect(previews()).toEqual(['x [redacted]', 'two']);
  });

  it('does nothing of this with the switch off', async () => {
    const b = socket([{ text: `hello ${TOKEN}` }]);
    let m = start();
    const view = render(wsView(b, false, m));
    await settle();
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, false, m));
    await later(10_000);
    expect(previews()).toEqual([`hello ${TOKEN}`]);
    expect(b.asks()).toEqual([]);
    expect(b.send.mock.calls.every(([c]) => c.mask === undefined)).toBe(true);
  });

  it('keeps a message held when asking again fails, masks the error, and asks again later', async () => {
    const { b } = await learned([{ text: `hello ${TOKEN}` }, { text: 'plain' }], { fail: 'reject' });
    await settle();
    expect(b.asks()).toEqual([[0]]);
    expect(previews()).toEqual(['Hiding secrets…', 'plain']);
    expect(everything()).not.toContain(TOKEN);
    // Not again at once: spaced.
    await later(100);
    expect(b.asks()).toHaveLength(1);
    b.fail = undefined;
    await later(5_000);
    expect(b.asks()).toEqual([[0], [0]]);
    expect(previews()).toEqual(['hello [redacted]', 'plain']);
  });

  it('shows a message as not checked after three answers that couldn’t check it', async () => {
    const { b } = await learned([{ text: `hello ${TOKEN}` }], { fail: 'unchecked' });
    await settle();
    for (let i = 0; i < 6; i++) await later(20_000);
    expect(b.asks()).toHaveLength(3);
    expect(previews()).toEqual(['Hidden: Couldn’t check this message for secrets.']);
  });

  it('shows an answer that hides a longer span around what was hidden', async () => {
    const joined = `${OTHER}-Zr5Nd3Gb7Tc1`;
    const b = socket([{ text: `hello ${joined}` }]);
    b.knows = [OTHER];
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    expect(previews()).toEqual(['hello [redacted]-Zr5Nd3Gb7Tc1']);
    // The joined value is learned: its span holds the old one.
    b.knows = [joined, OTHER];
    m = grow(m, [joined]);
    view.rerender(wsView(b, true, m));
    await settle();
    expect(b.asks()).toEqual([[0]]);
    expect(previews()).toEqual(['hello [redacted]']);
  });

  it('keeps a message held when its answer couldn’t be checked this time, and asks again', async () => {
    const { b } = await learned([{ text: `hello ${TOKEN}` }], { fail: 'unchecked' });
    await settle();
    expect(previews()).toEqual(['Hiding secrets…']);
    b.fail = undefined;
    await later(5_000);
    expect(b.asks()).toHaveLength(2);
    expect(previews()).toEqual(['hello [redacted]']);
  });

  it('drops a held message no longer kept, counting it with the earlier ones not shown', async () => {
    const b = socket([{ text: `hello ${TOKEN}` }, { text: 'plain' }]);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    b.dropped = 1;
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    await settle();
    expect(b.asks()).toEqual([[0]]);
    expect(previews()).toEqual(['plain']);
    expect(screen.getByText(/1 earlier message isn’t shown/)).toBeTruthy();
    await later(10_000);
    expect(b.asks()).toHaveLength(1);
  });

  it('holds and asks again for a page asked for before a value was learned and landing after', async () => {
    const b = socket([{ text: 'first' }]);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    // A new message; its page is asked for, and the value learned while it's out.
    b.messages.push({ text: `late ${TOKEN}` });
    b.hold = true;
    view.rerender(wsView(b, true, m));
    await settle();
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    // The page was masked before the worker knew it.
    const knew = b.knows;
    b.knows = [];
    b.release();
    await settle();
    b.knows = knew;
    expect(previews()).toEqual(['first', 'Hiding secrets…']);
    b.hold = false;
    b.release();
    await later(1_000);
    expect(b.asks()).toEqual([[1]]);
    expect(previews()).toEqual(['first', 'late [redacted]']);
  });

  it('looks a page landing behind many new values up in slices past the budget, and shows the misses', async () => {
    // 300 values the window learns while a page of big messages is out: 60% of the budget each.
    const many = Array.from({ length: 300 }, (_, i) => `Vb${i.toString(36).padStart(4, '0')}Qx7Lw2Mz9`);
    const big = (head: string) => `${head} ${'w'.repeat(60_000)}`;
    const b = socket([{ text: 'first' }]);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    b.messages.push({ text: big('one') }, { text: big(`two ${many[9]}`) }, { text: big('three') });
    b.hold = true;
    view.rerender(wsView(b, true, m));
    await settle();
    m = grow(m, many);
    view.rerender(wsView(b, true, m));
    // Masked before the worker knew them.
    b.release();
    await settle();
    b.hold = false;
    b.knows = many;
    await later(1_000);
    // The misses were looked up in slices and shown; the hit was asked for again and shown masked.
    expect(previews().map((p) => p.replace(/ w+$/, ''))).toEqual(['first', 'one', 'two [redacted]', 'three']);
    expect(b.asks()).toEqual([[2]]);
  });

  it('asks one at a time, the next spaced from when the last landed', async () => {
    const b = socket([{ text: `a ${TOKEN}` }, { text: `b ${OTHER}` }]);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    b.hold = true;
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    await settle();
    expect(b.asks()).toEqual([[0]]);
    // Another value while that ask is out: held at once, not asked for yet.
    b.knows = [TOKEN, OTHER];
    m = grow(m, [OTHER]);
    view.rerender(wsView(b, true, m));
    await later(1_000);
    expect(previews()).toEqual(['Hiding secrets…', 'Hiding secrets…']);
    expect(b.asks()).toEqual([[0]]);
    b.hold = false;
    b.release();
    await settle();
    // Landed after 1 s: the next waits twice that from then.
    expect(b.asks()).toEqual([[0]]);
    await later(1_900);
    expect(b.asks()).toEqual([[0]]);
    await later(200);
    expect(b.asks()).toEqual([[0], [1]]);
    expect(previews()).toEqual(['a [redacted]', 'b [redacted]']);
  });

  it('asks for more than 500 held messages in turns of 500, lowest first', async () => {
    const { b } = await learned(Array.from({ length: 600 }, (_, i) => ({ text: `${i} ${TOKEN}` })));
    await settle();
    expect(b.asks().map((a) => [a[0], a.at(-1), a.length])).toEqual([[0, 499, 500]]);
    await later(5_000);
    expect(b.asks().map((a) => [a[0], a.at(-1), a.length])).toEqual([
      [0, 499, 500],
      [500, 599, 100],
    ]);
    expect(previews().every((p) => p.endsWith('[redacted]'))).toBe(true);
  });

  it('adds nothing for an answer about a message trimmed from the list meanwhile', async () => {
    const b = socket(Array.from({ length: 2_000 }, (_, i) => ({ text: i === 0 ? `0 ${TOKEN}` : `${i}` })));
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    b.hold = true;
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    await settle();
    expect(b.asks()).toEqual([[0]]);
    // A new message arrives: the list keeps 2,000, so message 0 goes.
    b.hold = false;
    b.messages.push({ text: 'newest' });
    view.rerender(wsView(b, true, m));
    await settle();
    expect(previews()[0]).toBe('1');
    b.release();
    await settle();
    expect(previews()).toHaveLength(2_000);
    expect(previews()[0]).toBe('1');
    expect(previews().at(-1)).toBe('newest');
    expect(everything()).not.toContain(TOKEN);
    // And it isn't asked for again.
    await later(10_000);
    expect(b.asks()).toEqual([[0]]);
  });

  it('asks for none while the window isn’t covered, even one held before, and asks once covered', async () => {
    const { b, m, view } = await learned([{ text: `hello ${TOKEN}` }], { fail: 'reject' });
    await settle();
    expect(b.asks()).toHaveLength(1);
    const uncovered = { ...m, covered: false, version: m.version + 1 };
    view.rerender(wsView(b, true, uncovered));
    b.fail = undefined;
    await later(10_000);
    expect(b.asks()).toHaveLength(1);
    expect(previews()).toEqual(['Hiding secrets…']);
    view.rerender(wsView(b, true, { ...uncovered, covered: true, version: uncovered.version + 1 }));
    await settle();
    expect(b.asks()).toHaveLength(2);
    expect(previews()).toEqual(['hello [redacted]']);
  });

  it('holds a message read in an encoding the window can’t read for any new value, and not ASCII bytes', async () => {
    const utf16 = Buffer.from('hello', 'utf16le').toString('latin1');
    await learned(
      [
        { text: utf16, utf16: true },
        { text: 'plain bytes', utf16: true },
      ],
      { knows: false },
    );
    // Neither holds the token: the UTF-16 one is held only because it can't be read here.
    expect(previews()).toEqual(['Hiding secrets…', 'Binary, 11 B']);
  });

  it('holds a message cut short whose end starts a new value, and not one that isn’t cut', async () => {
    const b = socket([
      { text: `see ${TOKEN.slice(0, 12)}`, size: 1_000 },
      { text: `see ${TOKEN.slice(0, 12)}` },
    ]);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    b.hold = true;
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    expect(previews()).toEqual(['Hiding secrets…', `see ${TOKEN.slice(0, 12)}`]);
  });

  it('holds an imported message marked cut, whose size is what was kept, as one cut here', async () => {
    const b = socket([
      { text: `see ${TOKEN.slice(0, 12)}`, cut: true },
      { text: `see ${TOKEN.slice(0, 12)}` },
    ]);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    b.hold = true;
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    expect(previews()).toEqual(['Hiding secrets…', `see ${TOKEN.slice(0, 12)}`]);
  });

  it('says an imported marked message is only its start with Hide Secrets off, and a whole one isn’t', async () => {
    const b = socket([{ text: 'kept start', cut: true }, { text: 'whole one' }]);
    render(wsView(b, false, start()));
    await settle();
    fireEvent.click(screen.getAllByTestId('ws-message')[0]!);
    expect(document.querySelector('.ws-detail')!.textContent).toMatch(/Showing the first/);
    fireEvent.click(screen.getAllByTestId('ws-message')[1]!);
    expect(document.querySelector('.ws-detail')!.textContent).not.toMatch(/Showing the first/);
  });

  it('says an opened message is only its start by the stored mark, not the masked copy’s length', async () => {
    // Masked, the first is shorter than its size, though whole; the second is marked cut.
    const b = socket([{ text: `token ${TOKEN}` }, { text: 'kept start', cut: true }]);
    b.knows = [TOKEN];
    const m = grow(start(), [TOKEN]);
    render(wsView(b, true, m));
    await settle();
    fireEvent.click(screen.getAllByTestId('ws-message')[0]!);
    expect(document.querySelector('.ws-detail')!.textContent).toContain('token [redacted]');
    expect(document.querySelector('.ws-detail')!.textContent).not.toMatch(/Showing the first/);
    fireEvent.click(screen.getAllByTestId('ws-message')[1]!);
    expect(document.querySelector('.ws-detail')!.textContent).toMatch(/Showing the first/);
  });

  it('keeps a message as left, unshown, when its answer hides less than what’s shown', async () => {
    const b = socket([{ text: `hello ${OTHER} and ${TOKEN}` }, { text: 'plain' }]);
    // Shown masked with OTHER (the stream taught it).
    b.knows = [OTHER];
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    expect(previews()).toEqual([`hello [redacted] and ${TOKEN}`, 'plain']);
    // The window learns TOKEN; the worker lost OTHER meanwhile.
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    await settle();
    expect(b.asks()).toEqual([[0]]);
    expect(previews()).toEqual(['Hidden: it holds a value Wirescry knows but couldn’t hide in it.', 'plain']);
    expect(everything()).not.toContain(OTHER);
    expect(everything()).not.toContain(TOKEN);
    // Not asked for again.
    await later(10_000);
    expect(b.asks()).toEqual([[0]]);
  });

  it('backs off asks that keep failing, and after three shows the message as not checked', async () => {
    const { b } = await learned([{ text: `hello ${TOKEN}` }, { text: 'plain' }], { fail: 'reject' });
    await settle();
    expect(b.asks()).toHaveLength(1);
    // 250 ms, doubled for each failure: the second after 500 ms, the third 1 s after that.
    await later(450);
    expect(b.asks()).toHaveLength(1);
    await later(100);
    expect(b.asks()).toHaveLength(2);
    await later(900);
    expect(b.asks()).toHaveLength(2);
    await later(200);
    expect(b.asks()).toHaveLength(3);
    expect(previews()).toEqual(['Hidden: Couldn’t check this message for secrets.', 'plain']);
    await later(120_000);
    expect(b.asks()).toHaveLength(3);
    fireEvent.click(screen.getAllByTestId('ws-message')[0]!);
    expect(document.querySelector('.ws-detail')!.textContent).toContain(
      'Couldn’t check this message for secrets.',
    );
    expect(everything()).not.toContain(TOKEN);
  });

  it('works the same under StrictMode', async () => {
    const b = socket([{ text: `hello ${TOKEN}` }, { text: 'plain' }]);
    let m = start();
    const strict = (known: Masking) => <StrictMode>{wsView(b, true, known)}</StrictMode>;
    const view = render(strict(m));
    await settle();
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(strict(m));
    expect(previews()).toEqual(['Hiding secrets…', 'plain']);
    await settle();
    expect(b.asks()).toEqual([[0]]);
    expect(previews()).toEqual(['hello [redacted]', 'plain']);
  });

  it('notes a message asked for again that still holds a value the window knows', async () => {
    // The backend didn't learn it.
    await learned([{ text: `hello ${TOKEN}` }, { text: 'plain' }], { knows: false });
    await settle();
    expect(previews()).toEqual(['Hidden: it holds a value Wirescry knows but couldn’t hide in it.', 'plain']);
    fireEvent.click(screen.getAllByTestId('ws-message')[0]!);
    expect(document.querySelector('.ws-detail')!.textContent).toContain(
      'This message holds a value Wirescry knows but couldn’t hide in it.',
    );
    expect(everything()).not.toContain(TOKEN);
  });

  it('holds a cut binary message whose end starts a new value, asks again and shows it hidden', async () => {
    const tail = `\u0080\u0081\u0005see ${TOKEN.slice(0, 12)}`;
    const b = socket([
      { text: tail, binary: true, size: 70_000 },
      { text: tail, binary: true },
      { text: `\u0080\u0081\u0005see ${TOKEN.slice(0, 7)}`, binary: true, size: 70_000 },
    ]);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    // Shown as binary: nothing known yet.
    expect(previews().every((p) => p.startsWith('Binary,'))).toBe(true);
    b.hold = true;
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    // Held at once: the cut one only. Whole, or with 7 characters, it isn't the start of the value.
    expect(previews()[0]).toBe('Hiding secrets…');
    expect(previews().slice(1)).not.toContain('Hiding secrets…');
    await settle();
    expect(b.asks()).toEqual([[0]]);
    b.hold = false;
    b.release();
    await settle();
    expect(previews()[0]).toMatch(/^Hidden: Holds one/);
    expect(previews().slice(1)).not.toContain('Hiding secrets…');
  });

  it('holds a cut binary message ending in a value’s start before a half character, and in UTF-16', async () => {
    await learnedHeld([
      { text: `\u0001see ${TOKEN.slice(0, 12)}\u00e2\u0082`, binary: true, size: 70_000 },
      { text: `\u0001see ${TOKEN.slice(0, 12)}\u00f0\u009f\u0098\u0080`, binary: true, size: 70_000 },
      {
        text: Buffer.from(`see ${TOKEN.slice(0, 12)}`, 'utf16le').toString('latin1'),
        binary: true,
        size: 70_000,
      },
      { text: `\u0001see ${TOKEN.slice(0, 12)}\n`, binary: true, size: 70_000 },
    ]);
    // Up to 3 trailing high bytes are passed over, not 4; NULs dropped; a line break ends it.
    expect(previews().map((p) => p === 'Hiding secrets…')).toEqual([true, false, true, false]);
  });

  it('holds an imported binary message marked cut, whose size is what was kept', async () => {
    await learnedHeld([
      { text: `\u0001see ${TOKEN.slice(0, 12)}`, binary: true, cut: true },
      { text: `\u0001see ${TOKEN.slice(0, 12)}`, binary: true },
    ]);
    expect(previews().map((p) => p === 'Hiding secrets…')).toEqual([true, false]);
  });

  it('holds text with a NUL in it for any new value, which the NUL could break up, and not text without', async () => {
    await learnedHeld([
      { text: `see ${TOKEN.slice(0, 4)}\u0000${TOKEN.slice(4, 12)}`, size: 70_000 },
      { text: 'plain text', size: 70_000 },
    ]);
    expect(previews().map((p) => p === 'Hiding secrets…')).toEqual([true, false]);
  });

  it('holds a binary message with a new value in UTF-16, whole, and not one without it', async () => {
    await learnedHeld([
      { text: Buffer.from(`\u0001${TOKEN}\u0002`, 'utf16le').toString('latin1'), binary: true },
      { text: Buffer.from('\u0001plain\u0002', 'utf16le').toString('latin1'), binary: true },
    ]);
    expect(previews().map((p) => p === 'Hiding secrets…')).toEqual([true, false]);
  });

  it('holds a binary message whose bytes hold a new value, and not one whose bytes don’t', async () => {
    await learned([
      { text: `\u0000\u0001${TOKEN}`, binary: true },
      { text: '\u0000\u0001ok', binary: true },
    ]);
    await settle();
    expect(previews()).toEqual([expect.stringMatching(/^Hidden: Holds one/), 'Binary, 4 B']);
  });

  it('sends nothing more once unmounted, with an ask out or waiting', async () => {
    const { b, view } = await learned([{ text: `hello ${TOKEN}` }]);
    b.hold = true;
    await settle();
    const asks = b.asks().length;
    view.unmount();
    b.hold = false;
    b.release();
    await later(10_000);
    expect(b.asks()).toHaveLength(asks);
  });
});

// ---------------------------------------------------------------- event stream items

interface Stream extends Backend {
  /** Events, or with `comment` a comment; `cut` if its data was cut short. */
  items: Array<{ data: string; type?: string; comment?: true; cut?: true }>;
  serial: number;
  /** Items no longer kept, from the start. */
  gone: number;
}

function stream(items: Stream['items']): Stream {
  const b = Object.assign(backend(), { items, serial: 1, gone: 0 }) as Stream;
  const one = (index: number, masked: boolean): SseItem => {
    const it = b.items[index - 1]!;
    const data = masked ? mask(it.data, b.all()) : it.data;
    if (it.comment) return { kind: 'comment', index, text: data };
    return {
      kind: 'event',
      index,
      type: it.type ?? 'message',
      data,
      ...(it.cut ? { cut: true as const } : {}),
    };
  };
  b.send.mockImplementation(async (c) => {
    if (c.command !== 'getSseEvents') throw new Error(`unexpected ${c.command}`);
    const base = { serial: b.serial, total: b.items.length, receiving: false };
    if (c.indices) {
      if (b.holdAsks) await b.wait();
      if (b.fail === 'reject') {
        await answered(b, () => undefined);
        throw new Error(`failed: ${TOKEN}`);
      }
      return answered(b, (): View => {
        const kept = c.indices!.filter((i) => i > b.gone && i <= b.items.length);
        const gone = c.indices!.filter((i) => i <= b.gone);
        return {
          ...base,
          items: kept.map((i) =>
            b.fail === 'unchecked'
              ? {
                  kind: 'event' as const,
                  index: i,
                  type: '[redacted]',
                  data: 'Couldn’t check.',
                  unchecked: true as const,
                }
              : one(i, true),
          ),
          ...(gone.length > 0 ? { gone } : {}),
          ...b.learnedFor(c),
        };
      });
    }
    return answered(b, (): View => ({
      ...base,
      items: b.items
        .map((_, i) => i + 1)
        .filter((i) => i > (c.after ?? 0))
        .map((i) => one(i, c.mask === true)),
      ...b.learnedFor(c),
    }));
  });
  return b;
}

const sseView = (b: Stream, known: Masking) => (
  <SecretsHidden.Provider value={true}>
    <KnownSecrets.Provider value={known}>
      <SseEventsView
        exchangeId="s1"
        responding={false}
        received={b.items.length}
        size={b.items.length}
        send={b.send}
      />
    </KnownSecrets.Provider>
  </SecretsHidden.Provider>
);
const shownItems = (): string[] =>
  [...document.querySelectorAll('[data-testid="sse-event"] .sse-data, [data-testid="sse-held"]')].map(
    (el) => el.textContent ?? '',
  );

describe('event stream items masked again', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const learned = async (items: Stream['items']) => {
    const b = stream(items);
    let m = start();
    const view = render(sseView(b, m));
    await settle();
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    return { b, m, view };
  };

  it('holds back only an item the new value shows in, then shows it masked', async () => {
    const { b, m, view } = await learned([{ data: `hello ${TOKEN}` }, { data: 'plain' }]);
    expect(shownItems()).toEqual([`hello ${TOKEN}`, 'plain']);
    b.hold = true;
    view.rerender(sseView(b, m));
    expect(shownItems()).toEqual(['Hiding secrets…', 'plain']);
    expect(everything()).not.toContain(TOKEN);
    await settle();
    expect(b.asks()).toEqual([[1]]);
    b.hold = false;
    b.release();
    await settle();
    expect(shownItems()).toEqual(['hello [redacted]', 'plain']);
  });

  it('holds an item by its type too', async () => {
    const { b, m, view } = await learned([{ data: 'x', type: `t-${TOKEN}` }, { data: 'plain' }]);
    b.hold = true;
    view.rerender(sseView(b, m));
    expect(shownItems()).toEqual(['Hiding secrets…', 'plain']);
  });

  it('starts over when an answer asked for by index is another body’s', async () => {
    const { b, m, view } = await learned([{ data: `hello ${TOKEN}` }, { data: 'plain' }]);
    // The same count, so only the ask by index sees the new body.
    b.serial = 2;
    b.items = [{ data: 'new one' }, { data: 'new two' }];
    view.rerender(sseView(b, m));
    await settle();
    expect(b.asks()).toEqual([[1]]);
    expect(shownItems()).toEqual(['new one', 'new two']);
    expect(everything()).not.toContain(TOKEN);
    // The stream's values start over too: the look from the start sends nothing of the old set.
    expect(b.send.mock.calls.at(-1)![0]).toMatchObject({ after: 0, learnedSince: { since: 0 } });
    expect(b.send.mock.calls.at(-1)![0].learnedSince).not.toHaveProperty('id');
  });

  it('asks by index only after a look that’s out has landed, in turn', async () => {
    const b = stream([{ data: `hello ${TOKEN}` }]);
    let m = start();
    const view = render(sseView(b, m));
    await settle();
    // A new item: a look goes out and waits.
    b.hold = true;
    b.items.push({ data: 'more' });
    view.rerender(sseView(b, m));
    await settle();
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(sseView(b, m));
    await settle();
    expect(shownItems()[0]).toBe('Hiding secrets…');
    // Not while the look is out.
    expect(b.send.mock.calls.filter(([c]) => c.indices).length).toBe(0);
    b.hold = false;
    b.release();
    await settle();
    expect(b.asks()).toEqual([[1]]);
    expect(shownItems()).toEqual(['hello [redacted]', 'more']);
  });

  it('drops a held item no longer kept, and keeps one not checked this time held', async () => {
    const { b, m, view } = await learned([
      { data: `one ${TOKEN}` },
      { data: `two ${TOKEN}` },
      { data: 'three' },
    ]);
    b.gone = 1;
    b.fail = 'unchecked';
    view.rerender(sseView(b, m));
    await settle();
    expect(b.asks()).toEqual([[1, 2]]);
    expect(shownItems()).toEqual(['Hiding secrets…', 'three']);
    expect(screen.getByText(/1 earlier item isn’t shown/)).toBeTruthy();
    b.fail = undefined;
    await later(5_000);
    expect(shownItems()).toEqual(['two [redacted]', 'three']);
  });

  it('keeps an item as left when its answer hides less', async () => {
    const b = stream([{ data: `hello ${OTHER} and ${TOKEN}` }, { data: 'plain' }]);
    b.knows = [OTHER];
    let m = start();
    const view = render(sseView(b, m));
    await settle();
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(sseView(b, m));
    await settle();
    expect(b.asks()).toEqual([[1]]);
    expect(everything()).not.toContain(OTHER);
    expect(screen.getByText(/This item holds a value Wirescry knows but couldn’t hide in it/)).toBeTruthy();
  });

  it('backs off failing asks and shows an item as not checked after three', async () => {
    const { b, m, view } = await learned([{ data: `hello ${TOKEN}` }, { data: 'plain' }]);
    b.fail = 'reject';
    view.rerender(sseView(b, m));
    await settle();
    // Each failure doubles the wait: 500 ms, then 1 s.
    for (let i = 0; i < 6; i++) await later(20_000);
    expect(b.asks()).toHaveLength(3);
    expect(screen.getByText('Couldn’t check this item for secrets.')).toBeTruthy();
    expect(everything()).not.toContain(TOKEN);
  });

  it('holds a comment and a cut item’s end, and not an item without the value', async () => {
    const b = stream([
      { data: 'plain' },
      { data: `see ${TOKEN.slice(0, 12)}`, cut: true },
      { data: `note ${TOKEN}`, comment: true },
    ]);
    let m = start();
    const view = render(sseView(b, m));
    await settle();
    b.hold = true;
    m = grow(m, [TOKEN]);
    view.rerender(sseView(b, m));
    expect(shownItems()).toEqual(['plain', 'Hiding secrets…', 'Hiding secrets…']);
    expect(everything()).not.toContain(TOKEN.slice(0, 12));
  });

  it('sends nothing more once unmounted', async () => {
    const { b, m, view } = await learned([{ data: `hello ${TOKEN}` }]);
    b.hold = true;
    view.rerender(sseView(b, m));
    await settle();
    const sent = b.send.mock.calls.length;
    view.unmount();
    b.hold = false;
    b.release();
    await later(10_000);
    expect(b.send.mock.calls.length).toBe(sent);
  });

  it('counts a held item gone from the middle with those not shown', async () => {
    const b = stream([{ data: 'one' }, { data: `two ${TOKEN}` }, { data: 'three' }]);
    let m = start();
    const view = render(sseView(b, m));
    await settle();
    expect(screen.queryByText(/earlier item/)).toBeNull();
    // Item 2 is no longer kept by the backend.
    b.gone = 2;
    b.knows = [TOKEN];
    m = grow(m, [TOKEN]);
    view.rerender(sseView(b, m));
    await settle();
    expect(b.asks()).toEqual([[2]]);
    expect(shownItems()).toEqual(['one', 'three']);
    expect(screen.getByText(/1 earlier item isn’t shown/)).toBeTruthy();
  });

  it('holds every item while the window isn’t covered', async () => {
    const b = stream([{ data: 'one' }]);
    const m = start();
    const view = render(sseView(b, m));
    await settle();
    view.rerender(sseView(b, { ...m, covered: false, version: 2 }));
    expect(shownItems()).toEqual(['Hiding secrets…']);
    view.rerender(sseView(b, { ...m, covered: true, version: 3 }));
    expect(shownItems()).toEqual(['one']);
    await later(10_000);
    expect(b.asks()).toEqual([]);
  });
});

// ---------------------------------------------------------------- values the stream taught

/** Every learnedSince sent, in order. */
const sinces = (b: Backend): Array<LearnedSince | undefined> =>
  b.send.mock.calls.map(([c]) => c.learnedSince);

describe('values the stream itself taught', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds a message shown before a later one taught a value in it, then shows it masked', async () => {
    const b = socket([{ text: `hello ${TOKEN}` }, { text: 'plain' }]);
    const m = start();
    const view = render(wsView(b, true, m));
    await settle();
    expect(previews()).toEqual([`hello ${TOKEN}`, 'plain']);
    // A later message teaches the token: the window knows nothing of it itself.
    b.holdAsks = true;
    b.messages.push({ text: JSON.stringify({ token: TOKEN }) });
    b.stream.values.push(TOKEN);
    view.rerender(wsView(b, true, m));
    await settle();
    expect(previews()).toEqual(['Hiding secrets…', 'plain', '{"token":"[redacted]"}']);
    expect(everything()).not.toContain(TOKEN);
    expect(b.asks()).toEqual([[0]]);
    b.holdAsks = false;
    b.release();
    await settle();
    expect(previews()).toEqual(['hello [redacted]', 'plain', '{"token":"[redacted]"}']);
    expect(everything()).not.toContain(TOKEN);
    expect(b.asks()).toEqual([[0]]);
    expect(sinces(b)).toEqual([{ since: 0 }, { id: 'set-1', since: 0 }, { id: 'set-1', since: 1 }]);
  });

  it('asks for nothing when a later page teaches a value no message shows', async () => {
    const b = socket([{ text: 'hello' }, { text: 'plain' }]);
    const m = start();
    const view = render(wsView(b, true, m));
    await settle();
    b.messages.push({ text: JSON.stringify({ token: TOKEN }) });
    b.stream.values.push(TOKEN);
    view.rerender(wsView(b, true, m));
    await settle();
    await later(10_000);
    expect(b.asks()).toEqual([]);
    expect(previews()).toEqual(['hello', 'plain', '{"token":"[redacted]"}']);
  });

  it('sends nothing of the stream’s values with Hide Secrets off', async () => {
    const b = socket([{ text: `hello ${TOKEN}` }]);
    render(wsView(b, false, start()));
    await settle();
    expect(b.send.mock.calls.length).toBeGreaterThan(0);
    for (const [c] of b.send.mock.calls) {
      expect(c).not.toHaveProperty('learnedSince');
      expect(c).not.toHaveProperty('mask');
    }
  });

  it('holds and masks a message again when the stream’s set is made again with a value it lacked', async () => {
    const b = socket([{ text: `hello ${TOKEN}` }, { text: 'plain' }]);
    const m = start();
    const view = render(wsView(b, true, m));
    await settle();
    // The backend lost the stream and taught it again, now with the token at the start.
    b.stream = { id: 'set-2', values: [TOKEN] };
    b.messages.push({ text: 'more' });
    view.rerender(wsView(b, true, m));
    await settle();
    expect(previews()).toEqual(['hello [redacted]', 'plain', 'more']);
    expect(b.asks()).toEqual([[0]]);
    expect(sinces(b).at(-1)).toEqual({ id: 'set-2', since: 1 });
  });

  it('holds what a list cut short can’t check, shows it once asked for again, then stops asking', async () => {
    const b = socket([{ text: `hello ${TOKEN}` }, { text: `hi ${OTHER}` }, { text: 'plain' }]);
    const m = start();
    const view = render(wsView(b, true, m));
    await settle();
    b.listCap = 1;
    b.messages.push({ text: JSON.stringify({ a: OTHER, token: TOKEN }) });
    b.stream.values.push('Qw8Zx1Yb6nRt5Lp3', OTHER, TOKEN);
    view.rerender(wsView(b, true, m));
    await settle();
    await later(30_000);
    expect(previews()).toEqual([
      'hello [redacted]',
      'hi [redacted]',
      'plain',
      expect.stringContaining('[redacted]'),
    ]);
    expect(everything()).not.toContain(TOKEN);
    expect(everything()).not.toContain(OTHER);
    // Each held one asked for once: its answer was masked with all three, so it's shown, and the
    // window needn't catch up further until a later page or ask brings more.
    expect(b.asks()).toEqual([[0, 1, 2]]);
    await later(60_000);
    expect(b.asks()).toEqual([[0, 1, 2]]);
    expect(sinces(b).at(-1)).toEqual({ id: 'set-1', since: 1 });
  });

  /**
   * The token taught by message 0; then the backend lost the stream and made its set again, its
   * list cut short before the token, and a message landed that the window can't tell holds it or
   * not (an escaped letter): noted as left.
   */
  const leftByOrphan = async () => {
    const b = socket([{ text: JSON.stringify({ token: TOKEN }) }]);
    b.stream.values.push(TOKEN);
    const m = start();
    const view = render(wsView(b, true, m));
    await settle();
    b.stream = { id: 'set-2', values: [TOKEN] };
    b.listCap = 0;
    b.messages.push({ text: 'see %41bc' });
    view.rerender(wsView(b, true, m));
    await settle();
    return { b, m, view };
  };

  it('asks again for a message noted as left once the set catches up, and shows it', async () => {
    const { b, m, view } = await leftByOrphan();
    expect(previews()[1]).not.toBe('see %41bc');
    // A later page brings the rest of the list.
    b.listCap = undefined;
    b.messages.push({ text: 'more' });
    view.rerender(wsView(b, true, m));
    await settle();
    await later(30_000);
    expect(previews()).toEqual(['{"token":"[redacted]"}', 'see %41bc', 'more']);
    expect(b.asks().flat()).toContain(1);
    expect(everything()).not.toContain(TOKEN);
  });

  it('doesn’t ask again for a message noted as left while the set still lacks the value', async () => {
    const { b } = await leftByOrphan();
    await later(60_000);
    expect(previews()[1]).not.toBe('see %41bc');
    expect(screen.getByText(/holds a value Wirescry knows but couldn’t hide in it/)).toBeTruthy();
    expect(b.asks().flat()).not.toContain(1);
    expect(everything()).not.toContain(TOKEN);
  });

  it('takes the set an ask again was answered with: taught again meanwhile, its message is shown', async () => {
    const b = socket([{ text: `hello ${TOKEN}` }, { text: 'plain' }]);
    let m = start();
    const view = render(wsView(b, true, m));
    await settle();
    // The window learns the token; meanwhile the backend lost the stream and made its set again.
    b.knows = [TOKEN];
    b.stream = { id: 'set-2', values: [] };
    m = grow(m, [TOKEN]);
    view.rerender(wsView(b, true, m));
    await settle();
    await later(30_000);
    expect(previews()).toEqual(['hello [redacted]', 'plain']);
    expect(b.asks()).toEqual([[0]]);
  });

  it('takes the set an item’s ask again was answered with, too', async () => {
    const b = stream([{ data: `hello ${TOKEN}` }, { data: 'plain' }]);
    let m = start();
    const view = render(sseView(b, m));
    await settle();
    b.knows = [TOKEN];
    b.stream = { id: 'set-2', values: [] };
    m = grow(m, [TOKEN]);
    view.rerender(sseView(b, m));
    await settle();
    await later(30_000);
    expect(shownItems()).toEqual(['hello [redacted]', 'plain']);
    expect(b.asks()).toEqual([[1]]);
  });

  it('holds an item shown before a later one taught a value in it, then shows it masked', async () => {
    const b = stream([{ data: `hello ${TOKEN}` }, { data: 'plain' }]);
    const m = start();
    const view = render(sseView(b, m));
    await settle();
    expect(shownItems()).toEqual([`hello ${TOKEN}`, 'plain']);
    b.holdAsks = true;
    b.items.push({ data: JSON.stringify({ token: TOKEN }) });
    b.stream.values.push(TOKEN);
    view.rerender(sseView(b, m));
    await settle();
    expect(shownItems()).toEqual(['Hiding secrets…', 'plain', '{"token":"[redacted]"}']);
    expect(everything()).not.toContain(TOKEN);
    b.holdAsks = false;
    b.release();
    await settle();
    expect(shownItems()).toEqual(['hello [redacted]', 'plain', '{"token":"[redacted]"}']);
    expect(b.asks()).toEqual([[1]]);
    expect(sinces(b).at(-1)).toEqual({ id: 'set-1', since: 1 });
  });

  it('starts the stream’s values over with another body', async () => {
    const b = stream([{ data: 'one' }]);
    const m = start();
    const view = render(sseView(b, m));
    await settle();
    b.items.push({ data: JSON.stringify({ token: TOKEN }) });
    b.stream.values.push(TOKEN);
    view.rerender(sseView(b, m));
    await settle();
    expect(sinces(b).at(-1)).toEqual({ id: 'set-1', since: 0 });
    const before = b.send.mock.calls.length;
    // Replaced: another body, another set.
    b.serial = 2;
    b.stream = { id: 'set-7', values: [] };
    b.items = [{ data: 'new one' }, { data: 'new two' }, { data: `new ${TOKEN}` }];
    view.rerender(sseView(b, m));
    await settle();
    const after = sinces(b).slice(before);
    // The look that found the new body, then the look over from the start, sending nothing of the old.
    expect(after).toEqual([{ id: 'set-1', since: 1 }, { since: 0 }]);
    expect(shownItems()).toEqual(['new one', 'new two', `new ${TOKEN}`]);
  });
});
