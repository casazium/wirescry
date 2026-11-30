/**
 * A body shown with View › Hide Secrets on is masked again when the window learns more values
 * (useBody, remask.ts): held back at once if a new value plainly shows in it, fetched again masked,
 * and shown again once that comes back. Each case has a control that must not change.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { BodyContent, ExchangeDetail, ExchangeSummary } from '../../src/shared/api';
import { DetailPane } from '../../src/renderer/src/DetailPane';
import { KnownSecrets, SecretsHidden, type Masking } from '../../src/renderer/src/secrets';
import { KnownValues } from '../../src/shared/redact-body';
import { detail, summary } from './fixtures';

// Fake tokens, made at run time so the file holds nothing a secret scanner flags.
const TOKEN = 'Zq9x' + 'Tk7Lm2Pw4Rt8Vn6Yb3';
const OTHER = 'Hp3k' + 'Wd8Ns5Qa1Xc7Jv2Mf';
const SHORT = 'Kp4W' + 'n8Rt2';
const b64 = (bytes: string | Uint8Array) => Buffer.from(bytes).toString('base64');

type Props = Parameters<typeof DetailPane>[0];
const pane = (hidden: boolean, props: Pick<Props, 'summary' | 'send'> & Partial<Props>, known: Masking) => (
  <SecretsHidden.Provider value={hidden}>
    <KnownSecrets.Provider value={known}>
      <DetailPane onClose={() => undefined} actions={[]} stale={false} {...props} />
    </KnownSecrets.Provider>
  </SecretsHidden.Provider>
);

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
const everything = (): string => {
  const parts = [document.body.textContent ?? ''];
  for (const el of document.body.querySelectorAll('*')) for (const a of el.attributes) parts.push(a.value);
  return parts.join('\n');
};

/** A command as the pane sends it, with the fields these tests read. */
interface Sent {
  command: string;
  exchangeId?: string;
  side?: 'request' | 'response';
  mask?: boolean;
}

interface Server {
  send: Mock<(command: Sent) => Promise<unknown>>;
  /** What the backend's mask worker knows. */
  knows: string[];
  /** getBody answers wait for `release` while set. */
  hold: boolean;
  release(): void;
  bodies(): Sent[];
  formats(): number;
}

/**
 * A backend for one exchange: its bodies masked by what `knows` holds, as the worker would, plain
 * text unless `type` says otherwise.
 */
function server(
  s: ExchangeSummary,
  bodies: { request?: string; response?: string },
  opts: { type?: string; binary?: boolean; truncated?: boolean; info?: Partial<ExchangeDetail> } = {},
): Server {
  const waiting: Array<() => void> = [];
  const state: Server = {
    knows: [],
    hold: false,
    release: () => {
      for (const go of waiting.splice(0)) go();
    },
    bodies: () => state.send.mock.calls.map(([c]) => c).filter((c) => c.command === 'getBody'),
    formats: () =>
      state.send.mock.calls.filter(([c]) => (c as { command: string }).command === 'formatBody').length,
    send: vi.fn<(command: Sent) => Promise<unknown>>(),
  };
  const full: ExchangeDetail = {
    ...detail(s, 'm'),
    ...(bodies.request !== undefined
      ? { requestBody: { size: bodies.request.length, stored: bodies.request.length } }
      : {}),
    ...(bodies.response !== undefined
      ? { responseBody: { size: bodies.response.length, stored: bodies.response.length } }
      : {}),
    ...opts.info,
  };
  const masked = (text: string, mask: boolean): BodyContent => {
    const type = opts.type ?? 'text/plain';
    if (!mask)
      return { base64: b64(text), size: text.length, contentType: type, truncated: opts.truncated ?? false };
    if (opts.binary) {
      const bytes = Buffer.from(text);
      return {
        base64: b64(bytes),
        size: bytes.length,
        contentType: type,
        truncated: false,
        masked: state.knows.some((v) => text.includes(v))
          ? { hidden: 'It holds a known value.' }
          : { ranges: [], binary: true },
      };
    }
    let out = text;
    for (const v of state.knows) out = out.split(v).join('[redacted]');
    return {
      base64: b64(out),
      size: text.length,
      contentType: type,
      truncated: opts.truncated ?? false,
      masked: { text: out, ranges: [] },
    };
  };
  state.send.mockImplementation(
    async (command: { command: string; side?: 'request' | 'response'; mask?: boolean }) => {
      if (command.command === 'getExchange') return full;
      if (command.command === 'formatBody') {
        const text = bodies[command.side!]!;
        let out = text;
        if (command.mask) for (const v of state.knows) out = out.split(v).join('[redacted]');
        return { ok: true, language: 'js', text: `/* formatted */ ${out}` };
      }
      if (command.command === 'getBody') {
        // Masked with what the worker knows when it's asked, not when it answers.
        const answer = masked(bodies[command.side!]!, command.mask === true);
        if (state.hold) await new Promise<void>((go) => waiting.push(go));
        return answer;
      }
      return null;
    },
  );
  return state;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

const s = summary('r', { contentType: 'text/plain', responseSize: 1 });

describe('a shown body is masked again when the window learns more', () => {
  it('holds it back at once when a new value shows in it, then shows it masked again', async () => {
    const api = server(s, { response: `note ${TOKEN} end` });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    expect(screen.getByText(`note ${TOKEN} end`)).toBeTruthy();
    await later(1000);

    // A later request's Authorization teaches it: the worker and the window both know it now.
    api.knows.push(TOKEN);
    m = grow(m, [TOKEN]);
    // At once: in the same act as the new values, before any fetch has answered.
    act(() => view.rerender(pane(true, { summary: s, send: api.send }, m)));
    expect(everything()).not.toContain(TOKEN);
    expect(screen.getByText('Hiding secrets…')).toBeTruthy();
    await settle();
    expect(api.bodies()).toHaveLength(2);
    expect(api.bodies().every((c) => c.mask === true)).toBe(true);
    expect(screen.getByText('note [redacted] end')).toBeTruthy();
    expect(everything()).not.toContain(TOKEN);
  });

  it('keeps showing it while a value it doesn’t hold is checked, and keeps the view chosen', async () => {
    const api = server(s, { response: `plain words ${OTHER.slice(0, 3)} here` });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Hex' }));
    const before = document.querySelector('pre.hex');
    await later(1000);
    api.knows.push(OTHER);
    m = grow(m, [OTHER]);
    act(() => view.rerender(pane(true, { summary: s, send: api.send }, m)));
    expect(screen.queryByText('Hiding secrets…')).toBeNull();
    await settle();
    expect(api.bodies()).toHaveLength(2);
    // The same answer: the same view, not drawn again.
    expect(screen.getByRole('button', { name: 'Hex' }).getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('pre.hex')).toBe(before);
  });

  it('keeps the view chosen when the answer differs', async () => {
    const api = server(s, { response: `a ${TOKEN} b` });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Hex' }));
    await later(1000);
    api.knows.push(TOKEN);
    m = grow(m, [TOKEN]);
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await settle();
    expect(screen.getByRole('button', { name: 'Hex' }).getAttribute('aria-pressed')).toBe('true');
    expect(everything()).not.toContain(TOKEN);
    expect(document.querySelector('pre.hex')!.textContent).toContain('[redacted]');
  });

  it('does nothing with the switch off', async () => {
    const api = server(s, { response: `note ${TOKEN} end` });
    let m = start();
    const view = render(pane(false, { summary: s, send: api.send }, m));
    await settle();
    await later(1000);
    m = grow(m, [TOKEN]);
    view.rerender(pane(false, { summary: s, send: api.send }, m));
    await settle();
    await later(6000);
    expect(api.bodies()).toHaveLength(1);
    expect(screen.getByText(`note ${TOKEN} end`)).toBeTruthy();
  });

  it('fetches nothing for a request from before a restart', async () => {
    const api = server(s, { response: `note ${TOKEN} end` });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send, stale: true }, m));
    await settle();
    m = grow(m, [TOKEN]);
    view.rerender(pane(true, { summary: s, send: api.send, stale: true }, m));
    await later(6000);
    expect(api.bodies()).toHaveLength(0);
  });

  it('holds it back while not covered, and fetches again once covered if it rose meanwhile', async () => {
    const api = server(s, { response: 'just words here' });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    await later(1000);
    // Uncovered (a lost push), then a rise, then covered again.
    m = { ...m, covered: false, version: m.version + 1 };
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await settle();
    expect(screen.queryByText('just words here')).toBeNull();
    expect(document.querySelector('.body-view')!.textContent).toContain('Hiding secrets…');
    expect(api.bodies()).toHaveLength(1);
    m = { ...m, covered: true };
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await settle();
    expect(api.bodies()).toHaveLength(2);
    expect(screen.getByText('just words here')).toBeTruthy();
  });

  it('control: covered again with nothing new fetches nothing', async () => {
    const api = server(s, { response: 'just words here' });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    m = { ...m, covered: false };
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await settle();
    m = { ...m, covered: true };
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await later(6000);
    expect(api.bodies()).toHaveLength(1);
    expect(screen.getByText('just words here')).toBeTruthy();
  });

  it('never shows an answer sent before a value was learned, and asks again after it lands', async () => {
    const api = server(s, { response: `note ${TOKEN} end` });
    api.hold = true;
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    // Learned while the first fetch is out: its answer, masked without it, lands after.
    api.knows.push(TOKEN);
    m = grow(m, [TOKEN]);
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await settle();
    api.hold = false;
    act(() => api.release());
    expect(everything()).not.toContain(TOKEN);
    await settle();
    expect(everything()).not.toContain(TOKEN);
    await later(300);
    expect(api.bodies()).toHaveLength(2);
    expect(screen.getByText('note [redacted] end')).toBeTruthy();
  });

  it('holds it back for a new set (a Clear or a rebuild), though nothing new is in it', async () => {
    const api = server(s, { response: 'just words here' });
    const m = start([OTHER]);
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    await later(1000);
    // A new set, with as many values as before and more.
    const rebuilt = start([OTHER, TOKEN]);
    rebuilt.version = m.version + 1;
    api.hold = true;
    view.rerender(pane(true, { summary: s, send: api.send }, rebuilt));
    await settle();
    expect(screen.getByText('Hiding secrets…')).toBeTruthy();
    expect(api.bodies()).toHaveLength(2);
    api.hold = false;
    act(() => api.release());
    await settle();
    expect(screen.getByText('just words here')).toBeTruthy();
  });

  it('holds back a binary body whose bytes hold a new value, in the Hex view', async () => {
    const bs = summary('b', { contentType: 'application/octet-stream', responseSize: 1 });
    const api = server(
      bs,
      { response: `\u0001\u0002${TOKEN}\u0003` },
      { type: 'application/octet-stream', binary: true },
    );
    api.hold = false;
    let m = start();
    const view = render(pane(true, { summary: bs, send: api.send }, m));
    await settle();
    expect(document.querySelector('pre.hex')!.textContent).toContain(TOKEN.slice(0, 8));
    await later(1000);
    api.knows.push(TOKEN);
    api.hold = true;
    m = grow(m, [TOKEN]);
    act(() => view.rerender(pane(true, { summary: bs, send: api.send }, m)));
    expect(document.querySelector('pre.hex')).toBeNull();
    expect(screen.getByText('Hiding secrets…')).toBeTruthy();
    api.hold = false;
    act(() => api.release());
    await settle();
    expect(screen.getByText(/It holds a known value/)).toBeTruthy();
  });

  it('control: a binary body without the value stays shown', async () => {
    const bs = summary('b', { contentType: 'application/octet-stream', responseSize: 1 });
    const api = server(
      bs,
      { response: '\u0001\u0002plain bytes\u0003' },
      { type: 'application/octet-stream', binary: true },
    );
    let m = start();
    const view = render(pane(true, { summary: bs, send: api.send }, m));
    await settle();
    await later(1000);
    api.hold = true;
    m = grow(m, [TOKEN]);
    act(() => view.rerender(pane(true, { summary: bs, send: api.send }, m)));
    expect(document.querySelector('pre.hex')).not.toBeNull();
    expect(screen.queryByText('Hiding secrets…')).toBeNull();
  });

  it('holds back a cut body that ends in the start of a new value; not a whole one', async () => {
    const body = `the end is ${TOKEN.slice(0, 12)}`;
    for (const cut of [true, false]) {
      const api = server(s, { response: body }, { truncated: cut });
      let m = start();
      const view = render(pane(true, { summary: s, send: api.send }, m));
      await settle();
      await later(1000);
      api.hold = true;
      m = grow(m, [TOKEN]);
      act(() => view.rerender(pane(true, { summary: s, send: api.send }, m)));
      expect(screen.queryByText('Hiding secrets…') !== null).toBe(cut);
      view.unmount();
    }
  });

  it('holds back a body cut where it was stored, by its info', async () => {
    const body = `the end is ${TOKEN.slice(0, 12)}`;
    const api = server(s, { response: body }, { info: { responseBody: { size: 400, stored: body.length } } });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    await later(1000);
    api.hold = true;
    m = grow(m, [TOKEN]);
    act(() => view.rerender(pane(true, { summary: s, send: api.send }, m)));
    expect(screen.getByText('Hiding secrets…')).toBeTruthy();
  });

  it('disables Copy while held back', async () => {
    const api = server(s, { response: `note ${TOKEN} end` });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    await later(1000);
    api.hold = true;
    m = grow(m, [TOKEN]);
    act(() => view.rerender(pane(true, { summary: s, send: api.send }, m)));
    expect((screen.getByRole('button', { name: 'Copy' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('formats a changed body again, and Copy copies the new formatted text', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const js = summary('j', { contentType: 'application/javascript', responseSize: 1 });
    const api = server(js, { response: `var t = "${TOKEN}";` }, { type: 'application/javascript' });
    let m = start();
    const view = render(pane(true, { summary: js, send: api.send }, m));
    await settle();
    expect(api.formats()).toBe(1);
    expect(screen.getByText(`/* formatted */ var t = "${TOKEN}";`)).toBeTruthy();
    await later(1000);
    api.knows.push(TOKEN);
    m = grow(m, [TOKEN]);
    view.rerender(pane(true, { summary: js, send: api.send }, m));
    await settle();
    expect(api.formats()).toBe(2);
    expect(everything()).not.toContain(TOKEN);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Copy' })));
    expect(writeText).toHaveBeenLastCalledWith('/* formatted */ var t = "[redacted]";');
  });

  it('formats again a body that changed though nothing was held back, and Copy never copies the old', async () => {
    const writeText = vi.fn(async (text: string) => void text);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const js = summary('j', { contentType: 'application/javascript', responseSize: 1 });
    const api = server(js, { response: `var t = "${TOKEN}";` }, { type: 'application/javascript' });
    const answer = api.send.getMockImplementation()!;
    let formatHeld = false;
    const formatWaits: Array<() => void> = [];
    api.send.mockImplementation(async (command: Sent) => {
      const result = answer(command);
      if (command.command === 'formatBody' && formatHeld)
        await new Promise<void>((go) => formatWaits.push(go));
      return result;
    });
    let m = start();
    const view = render(pane(true, { summary: js, send: api.send }, m));
    await settle();
    expect(screen.getByText(`/* formatted */ var t = "${TOKEN}";`)).toBeTruthy();
    await later(1000);
    // The worker learned TOKEN, though the window's own set turned it away: the window learns
    // only OTHER, which isn't in the body, so nothing is held back meanwhile.
    api.knows.push(TOKEN);
    formatHeld = true;
    m = grow(m, [OTHER]);
    view.rerender(pane(true, { summary: js, send: api.send }, m));
    await settle();
    expect(api.bodies()).toHaveLength(2);
    expect(api.formats()).toBe(2);
    expect(everything()).not.toContain(TOKEN);
    // Before the new formatting lands, Copy copies the new text, not the old formatted text.
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Copy' })));
    expect(writeText).toHaveBeenCalled();
    for (const [copied] of writeText.mock.calls) expect(copied).not.toContain(TOKEN);
    formatHeld = false;
    act(() => {
      for (const go of formatWaits.splice(0)) go();
    });
    await settle();
    expect(screen.getByText('/* formatted */ var t = "[redacted]";')).toBeTruthy();
  });

  it('control: an unchanged body isn’t formatted again', async () => {
    const js = summary('j', { contentType: 'application/javascript', responseSize: 1 });
    const api = server(js, { response: 'var t = 1;' }, { type: 'application/javascript' });
    let m = start();
    const view = render(pane(true, { summary: js, send: api.send }, m));
    await settle();
    await later(1000);
    api.knows.push(TOKEN);
    m = grow(m, [TOKEN]);
    view.rerender(pane(true, { summary: js, send: api.send }, m));
    await settle();
    expect(api.bodies()).toHaveLength(2);
    expect(api.formats()).toBe(1);
    expect(screen.queryByText('Formatting…')).toBeNull();
  });

  it('doesn’t fetch again a body the backend hid, or one that failed', async () => {
    const bs = summary('b', { contentType: 'application/octet-stream', responseSize: 1 });
    const hidden = server(
      bs,
      { response: `\u0001${TOKEN}` },
      { type: 'application/octet-stream', binary: true },
    );
    hidden.knows.push(TOKEN);
    let m = start([TOKEN]);
    const one = render(pane(true, { summary: bs, send: hidden.send }, m));
    await settle();
    await later(1000);
    m = grow(m, [OTHER]);
    one.rerender(pane(true, { summary: bs, send: hidden.send }, m));
    await later(6000);
    expect(hidden.bodies()).toHaveLength(1);
    one.unmount();

    const failing = server(s, { response: 'x' });
    failing.send.mockImplementation(async (command: { command: string }) => {
      if (command.command === 'getExchange')
        return { ...detail(s, 'm'), responseBody: { size: 1, stored: 1 } };
      if (command.command === 'getBody') throw new Error('Mask too slow');
      return null;
    });
    let n = start();
    const two = render(pane(true, { summary: s, send: failing.send }, n));
    await settle();
    await later(1000);
    n = grow(n, [OTHER]);
    two.rerender(pane(true, { summary: s, send: failing.send }, n));
    await later(6000);
    expect(failing.bodies()).toHaveLength(1);
    expect(screen.getByText('Mask too slow')).toBeTruthy();
  });

  it('fetches a failed body again once covered again after not being (a reconnect)', async () => {
    let fail = true;
    const api = server(s, { response: 'just words here' });
    const answer = api.send.getMockImplementation()!;
    api.send.mockImplementation(async (command: { command: string }) => {
      if (command.command === 'getBody' && fail) throw new Error('Disconnected');
      return answer(command);
    });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    expect(screen.getByText('Disconnected')).toBeTruthy();
    fail = false;
    m = { ...m, covered: false };
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await settle();
    expect(api.bodies()).toHaveLength(1);
    m = { ...m, covered: true };
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await settle();
    expect(api.bodies()).toHaveLength(2);
    expect(screen.getByText('just words here')).toBeTruthy();
  });

  it('under steady pushes, still fetches again, and no more than about every 250 ms', async () => {
    const api = server(s, { response: `note ${TOKEN} end` });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    // A value every 50 ms for 2 s, the batcher's pace.
    for (let i = 0; i < 40; i++) {
      m = grow(m, [`Vx${i}q` + 'Lm2Pw4Rt8Vn6Yb3']);
      view.rerender(pane(true, { summary: s, send: api.send }, m));
      await later(50);
    }
    const fetched = api.bodies().length;
    expect(fetched).toBeGreaterThan(2);
    expect(fetched).toBeLessThanOrEqual(1 + 2000 / 250 + 1);
    // The last rise is fetched too.
    await later(300);
    const last = api.bodies().length;
    await later(6000);
    expect(api.bodies()).toHaveLength(last);
  });

  it('asks one at a time: rises while a fetch is out are fetched once, after it lands', async () => {
    const api = server(s, { response: 'just words here' });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    await later(1000);
    api.hold = true;
    for (let i = 0; i < 5; i++) {
      m = grow(m, [`Vx${i}q` + 'Lm2Pw4Rt8Vn6Yb3']);
      view.rerender(pane(true, { summary: s, send: api.send }, m));
      await later(1000);
    }
    expect(api.bodies()).toHaveLength(2);
    api.hold = false;
    act(() => api.release());
    await settle();
    // Spaced by what the last one took (5 s held, so the most).
    await later(5100);
    expect(api.bodies()).toHaveLength(3);
    await later(6000);
    expect(api.bodies()).toHaveLength(3);
  });

  it('spaces fetches by about twice what the last one took', async () => {
    const api = server(s, { response: 'just words here' });
    const answer = api.send.getMockImplementation()!;
    // Each getBody takes a second.
    api.send.mockImplementation(async (command: { command: string }) => {
      if (command.command === 'getBody') await new Promise((go) => setTimeout(go, 1000));
      return answer(command);
    });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    await later(1000);
    expect(api.bodies()).toHaveLength(1);
    expect(screen.getByText('just words here')).toBeTruthy();
    m = grow(m, [OTHER]);
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await later(1500);
    expect(api.bodies()).toHaveLength(1);
    await later(600);
    expect(api.bodies()).toHaveLength(2);
  });

  it('keeps the two sides apart: a slow response doesn’t hold up the request', async () => {
    const post = summary('p', { method: 'POST', contentType: 'text/plain', responseSize: 1 });
    const api = server(post, { request: `sent ${TOKEN}`, response: 'got it here' });
    const answer = api.send.getMockImplementation()!;
    let slow = false;
    api.send.mockImplementation(async (command: Sent) => {
      if (slow && command.command === 'getBody' && command.side === 'response')
        return new Promise(() => undefined);
      return answer(command);
    });
    let m = start();
    const view = render(pane(true, { summary: post, send: api.send }, m));
    await settle();
    await later(1000);
    slow = true;
    api.knows.push(TOKEN);
    m = grow(m, [TOKEN]);
    view.rerender(pane(true, { summary: post, send: api.send }, m));
    await settle();
    expect(screen.getByText('sent [redacted]')).toBeTruthy();
    expect(screen.getByText('got it here')).toBeTruthy();
  });

  it('says so, rather than show it, when a value the window knows is left in it', async () => {
    // The backend's list was full: it couldn't mask TOKEN, which the window knows.
    const api = server(s, { response: `note ${TOKEN} end` });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    await later(1000);
    m = grow(m, [TOKEN]);
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await settle();
    expect(api.bodies()).toHaveLength(2);
    expect(everything()).not.toContain(TOKEN);
    expect(screen.getByText(/holds a value Wirescry knows but couldn’t hide/)).toBeTruthy();
  });

  it('keeps saying a value is left while asking again, until an answer without it lands', async () => {
    // The window knew it already, but the backend didn't mask it.
    const api = server(s, { response: `note ${TOKEN} end` });
    let m = start([TOKEN]);
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    expect(screen.getByText(/holds a value Wirescry knows but couldn’t hide/)).toBeTruthy();
    await later(1000);
    api.hold = true;
    m = grow(m, [OTHER]);
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await settle();
    expect(api.bodies()).toHaveLength(2);
    expect(screen.getByText(/holds a value Wirescry knows but couldn’t hide/)).toBeTruthy();
    expect(everything()).not.toContain(TOKEN);
    // That answer was masked as before; then the backend learns it, and the next rise asks again.
    api.hold = false;
    act(() => api.release());
    await settle();
    expect(screen.getByText(/holds a value Wirescry knows but couldn’t hide/)).toBeTruthy();
    api.knows.push(TOKEN);
    m = grow(m, ['Wq2' + 'Lm8Pz4Rt8Vn6Yb3']);
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await later(1000);
    expect(screen.getByText('note [redacted] end')).toBeTruthy();
    expect(screen.queryByText(/holds a value Wirescry knows/)).toBeNull();
  });

  it('shows a refetch that failed as its error, not the old text', async () => {
    const api = server(s, { response: `note ${TOKEN} end` });
    const answer = api.send.getMockImplementation()!;
    let fail = false;
    api.send.mockImplementation(async (command: Sent) => {
      if (fail && command.command === 'getBody') throw new Error('Mask too slow');
      return answer(command);
    });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    await later(1000);
    fail = true;
    m = grow(m, [OTHER]);
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await settle();
    expect(api.bodies()).toHaveLength(2);
    expect(screen.getByText('Mask too slow')).toBeTruthy();
    expect(everything()).not.toContain(TOKEN);
  });

  it('asks nothing more once the switch is turned off while held', async () => {
    const api = server(s, { response: `note ${TOKEN} end` });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    await later(1000);
    api.hold = true;
    m = grow(m, [TOKEN]);
    act(() => view.rerender(pane(true, { summary: s, send: api.send }, m)));
    expect(screen.getByText('Hiding secrets…')).toBeTruthy();
    view.rerender(pane(false, { summary: s, send: api.send }, m));
    api.hold = false;
    act(() => api.release());
    await settle();
    // Off: the body as it is, fetched once without mask.
    expect(screen.getByText(`note ${TOKEN} end`)).toBeTruthy();
    const asks = api.bodies();
    expect(asks.filter((c) => !c.mask)).toHaveLength(1);
    m = grow(m, [OTHER]);
    view.rerender(pane(false, { summary: s, send: api.send }, m));
    await later(6000);
    expect(api.bodies()).toHaveLength(asks.length);
  });

  it('drops a refetch waiting on its timer when no longer covered', async () => {
    const api = server(s, { response: 'just words here' });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    // A rise within 250 ms of landing: its refetch waits on the timer. Then uncovered.
    m = grow(m, [OTHER]);
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await settle();
    m = { ...m, covered: false };
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await later(1000);
    expect(api.bodies()).toHaveLength(1);
  });

  it('drops a refetch waiting on its timer when another row is selected', async () => {
    const api = server(s, { response: 'just words here' });
    const t = summary('t', { contentType: 'text/plain', responseSize: 1 });
    const answer = api.send.getMockImplementation()!;
    api.send.mockImplementation(async (command: Sent) => {
      if (command.exchangeId === 't') {
        if (command.command === 'getExchange')
          return { ...detail(t, 'n'), responseBody: { size: 5, stored: 5 } };
        if (command.command === 'getBody')
          return {
            base64: b64('other'),
            size: 5,
            truncated: false,
            contentType: 'text/plain',
            masked: { text: 'other', ranges: [] },
          };
      }
      return answer(command);
    });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    // A rise within 250 ms of landing: its refetch waits on the timer.
    m = grow(m, [OTHER]);
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await settle();
    view.rerender(pane(true, { summary: t, send: api.send }, m));
    await settle();
    await later(6000);
    const forFirst = api.bodies().filter((c) => c.exchangeId !== 't');
    expect(forFirst).toHaveLength(1);
    expect(screen.getByText('other')).toBeTruthy();
  });

  it('control: a short value inside a longer word is held only until checked again', async () => {
    const api = server(s, { response: `word abc${SHORT}xyz end` });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    await later(1000);
    api.hold = true;
    m = grow(m, [SHORT]);
    act(() => view.rerender(pane(true, { summary: s, send: api.send }, m)));
    expect(screen.getByText('Hiding secrets…')).toBeTruthy();
    api.hold = false;
    act(() => api.release());
    await settle();
    expect(screen.getByText(`word abc${SHORT}xyz end`)).toBeTruthy();
  });

  it('never shows an answer for another exchange', async () => {
    const api = server(s, { response: `note ${TOKEN} end` });
    const t = summary('t', { contentType: 'text/plain', responseSize: 1 });
    const answer = api.send.getMockImplementation()!;
    api.send.mockImplementation(async (command: { command: string; exchangeId?: string }) => {
      if (command.exchangeId === 't') {
        if (command.command === 'getExchange')
          return { ...detail(t, 'n'), responseBody: { size: 5, stored: 5 } };
        if (command.command === 'getBody')
          return {
            base64: b64('other'),
            size: 5,
            truncated: false,
            contentType: 'text/plain',
            masked: { text: 'other', ranges: [] },
          };
      }
      return answer(command);
    });
    let m = start();
    const view = render(pane(true, { summary: s, send: api.send }, m));
    await settle();
    await later(1000);
    api.hold = true;
    api.knows.push(TOKEN);
    m = grow(m, [TOKEN]);
    view.rerender(pane(true, { summary: s, send: api.send }, m));
    await settle();
    // Another row is selected while the refetch is out; then it lands.
    view.rerender(pane(true, { summary: t, send: api.send }, m));
    await settle();
    api.hold = false;
    act(() => api.release());
    await settle();
    expect(screen.getByText('other')).toBeTruthy();
    expect(screen.queryByText(/note/)).toBeNull();
  });
});
