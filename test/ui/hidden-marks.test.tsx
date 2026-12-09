/**
 * Characters a person doesn't see in captured text are shown as marks naming them, for display
 * only: a soft hyphen, a C1 control or a bidi control can't hide part of a header or a path, or
 * make it read as something else. What's copied or sent again keeps every character.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BodyContent, ExchangeSummary } from '../../src/shared/api';
import { BodyView } from '../../src/renderer/src/BodyView';
import { DetailPane } from '../../src/renderer/src/DetailPane';
import { MAX_MARKS, Marked } from '../../src/renderer/src/hidden-marks';
import { codePointName, plainMarked, previewOf } from '../../src/renderer/src/hidden-text';
import { TrafficList } from '../../src/renderer/src/TrafficList';
import { detail, summary } from './fixtures';

const SHY = '\u00ad';
const NEL = '\u0085';
const RLO = '\u202e';
const ZWSP = '\u200b';
const TAG_A = '\u{E0041}';

const marksIn = (el: Element) => [...el.querySelectorAll('.hidden-char')].map((m) => m.textContent);

describe('the marks for hidden characters', () => {
  it('names each one, in place, and keeps the text around them', () => {
    const { container } = render(<Marked text={`goo${SHY}gle${NEL}.com ${RLO}x${ZWSP}y${TAG_A}end`} />);
    expect(marksIn(container)).toEqual(['U+00AD', 'U+0085', 'U+202E', 'U+200B', 'U+E0041']);
    expect(container.textContent).toBe('gooU+00ADgleU+0085.com U+202ExU+200ByU+E0041end');
    expect(container.querySelector('.hidden-char')!.getAttribute('title')).toBe(
      "A character you can't see: U+00AD",
    );
  });

  it('leaves visible text alone: tabs, spaces, a no-break space, accents, other scripts, emoji', () => {
    const text = 'a\tb c\u00a0d \u00e9 \u05d0 \u4e2d \u{1F600} ~';
    const { container } = render(<Marked text={text} />);
    expect(marksIn(container)).toEqual([]);
    expect(container.textContent).toBe(text);
    expect(plainMarked(text)).toBe(text);
  });

  it("leaves a carriage return and an emoji's own joins alone, and marks the same characters elsewhere", () => {
    const heart = '\u2764\ufe0f';
    const family = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}';
    const toned = '\u{1F44B}\u{1F3FD}\u200d\u{1F525}';
    const joinedHeart = '\u2764\ufe0f\u200d\u{1F525}';
    const text = `line one\r\nline two ${heart} ${family} ${toned} ${joinedHeart}`;
    const plain = render(<Marked text={text} />);
    expect(marksIn(plain.container)).toEqual([]);
    expect(plain.container.textContent).toBe(text);
    expect(plainMarked(text)).toBe(text);
    // After a letter, or between letters, or at the end of an emoji with nothing after: marked.
    const marked = render(<Marked text={'a\ufe0f g\u200doogle \u{1F468}\u200d end\u200d\u{1F469}'} />);
    expect(marksIn(marked.container)).toEqual(['U+FE0F', 'U+200D', 'U+200D', 'U+200D']);
    expect(plainMarked('a\ufe0fb')).toBe('a[U+FE0F]b');
    // A carriage return alone, a second U+FE0F, two joins in a row, a join after a skin tone with
    // no emoji before it: marked.
    expect(plainMarked('a\rb')).toBe('a[U+000D]b');
    // A keycap's U+FE0F is its own; before the keycap mark after a letter, it isn't.
    expect(plainMarked('1\ufe0f\u20e3 #\ufe0f\u20e3')).toBe('1\ufe0f\u20e3 #\ufe0f\u20e3');
    expect(plainMarked('a\ufe0f\u20e3 1\ufe0f')).toBe('a[U+FE0F]\u20e3 1[U+FE0F]');
    expect(plainMarked('\u2764\ufe0f\ufe0f')).toBe('\u2764\ufe0f[U+FE0F]');
    expect(plainMarked('\u{1F468}\u200d\u200d\u{1F469}')).toBe('\u{1F468}[U+200D][U+200D]\u{1F469}');
    expect(plainMarked('a\u{1F3FD}\u200d\u2764')).toBe('a\u{1F3FD}[U+200D]\u2764');
  });

  it('has a text form for titles, and names characters past U+FFFF whole', () => {
    expect(plainMarked(`a${SHY}b${TAG_A}`)).toBe('a[U+00AD]b[U+E0041]');
    expect(plainMarked(undefined)).toBeUndefined();
    expect(codePointName(TAG_A)).toBe('U+E0041');
    expect(codePointName('\u0085')).toBe('U+0085');
    // Twice in a row: a global regex mustn't carry where it stopped from one call to the next.
    expect(plainMarked(`x${SHY}`)).toBe('x[U+00AD]');
    expect(plainMarked(`x${SHY}`)).toBe('x[U+00AD]');
  });
});

describe('the Traffic list', () => {
  it("marks a hidden character in a row's host and path, and in their titles", () => {
    render(
      <TrafficList
        rows={[
          summary('h', {
            host: `api${SHY}.test`,
            path: `/p${NEL}ath`,
            url: `https://api${SHY}.test/p${NEL}ath`,
            statusMessage: `O${RLO}K`,
            contentType: `text/plain${ZWSP}`,
          }),
        ]}
        staleIds={new Set()}
        selectedId={undefined}
        onSelect={vi.fn()}
        onKeyDown={vi.fn()}
        onContextMenu={vi.fn()}
        empty="Nothing here"
      />,
    );
    const row = screen.getByTestId('exchange-row');
    expect(marksIn(row.querySelector('.col-host')!)).toEqual(['U+00AD']);
    expect(marksIn(row.querySelector('.path')!)).toEqual(['U+0085']);
    expect(row.querySelector('.col-host')!.getAttribute('title')).toBe('api[U+00AD].test');
    expect(row.querySelector('.path')!.getAttribute('title')).toBe('https://api[U+00AD].test/p[U+0085]ath');
    expect(row.querySelector('.status')!.getAttribute('title')).toBe('O[U+202E]K');
    expect(row.querySelector('.col-type')!.getAttribute('title')).toBe('text/plain[U+200B]');
  });

  it('marks nothing in a row without hidden characters', () => {
    render(
      <TrafficList
        rows={[summary('plain', { host: 'caf\u00e9.test' })]}
        staleIds={new Set()}
        selectedId={undefined}
        onSelect={vi.fn()}
        onKeyDown={vi.fn()}
        onContextMenu={vi.fn()}
        empty="Nothing here"
      />,
    );
    const row = screen.getByTestId('exchange-row');
    expect(marksIn(row)).toEqual([]);
    expect(row.querySelector('.col-host')!.textContent).toBe('caf\u00e9.test');
  });
});

describe('the detail pane', () => {
  const settle = async () => {
    for (let i = 0; i < 4; i++) await act(async () => undefined);
  };
  const show = async (
    s: ExchangeSummary,
    requestHeaders: [string, string][],
    responseHeaders: [string, string][],
  ) => {
    const send = vi.fn((command: { command: string }) =>
      command.command === 'getExchange'
        ? Promise.resolve({ ...detail(s, 'm'), requestHeaders, responseHeaders })
        : Promise.resolve(null),
    );
    const view = render(
      <DetailPane summary={s} send={send} onClose={() => undefined} actions={[]} stale={false} />,
    );
    await settle();
    return view;
  };

  it("marks hidden characters in headers' names and values, the URL, the status and a redirect", async () => {
    const s = summary('d', {
      status: 302,
      statusMessage: `Fo${ZWSP}und`,
      url: `https://api.test/d${NEL}`,
    });
    const view = await show(
      s,
      [
        ['Host', `api${SHY}.test`],
        [`X-N${RLO}ame`, 'plain'],
      ],
      [['Location', `/next${SHY}`]],
    );
    const tables = [...view.container.querySelectorAll('table.headers')];
    const cells = (t: Element) =>
      [...t.querySelectorAll('tr')].map((tr) => [...tr.children].map((c) => marksIn(c)));
    const request = tables.find((t) => t.textContent!.includes('Host'))!;
    expect(cells(request)).toEqual([
      [[], ['U+00AD']],
      [['U+202E'], []],
    ]);
    expect(marksIn(view.container.querySelector('.detail-url')!)).toEqual(['U+0085']);
    expect(view.container.querySelector('.detail-url')!.getAttribute('title')).toBe(
      'https://api.test/d[U+0085]',
    );
    const status = [...view.container.querySelectorAll('dt')].find((d) => d.textContent === 'Status')!;
    expect(marksIn(status.nextElementSibling!)).toEqual(['U+200B']);
    // The Location's soft hyphen is in its path, so URL writes it as %C2%AD; one that can't be
    // read as a URL is shown as it is, marked.
    expect(view.container.querySelector('.redirect')!.textContent).toContain('/next%C2%AD');
  });

  it('marks a redirect target that is not a URL, a failure, and a gRPC message', async () => {
    const s = summary('f', {
      status: 302,
      grpc: true,
      grpcStatus: 3,
      grpcMessage: `bad${RLO}`,
      failure: { kind: 'other', code: `E${SHY}X`, message: `Could not${ZWSP} connect`, detail: `d${NEL}e` },
    });
    const view = await show(s, [], [['Location', `http://[${SHY}`]]);
    const failure = view.container.querySelector('.failure')!;
    expect(marksIn(failure.querySelector('strong')!)).toEqual(['U+200B']);
    expect(marksIn(failure.querySelector('code')!)).toEqual(['U+0085']);
    const dd = (label: string) =>
      [...view.container.querySelectorAll('dt')].find((d) => d.textContent === label)!.nextElementSibling!;
    expect(marksIn(dd('Status'))).toEqual(['U+00AD']);
    expect(marksIn(dd('gRPC status'))).toEqual(['U+202E']);
  });

  it('copies a header row, and sends nothing changed: the data keeps every character', async () => {
    const s = summary('c');
    const view = await show(s, [['X-Shy', `a${SHY}b`]], []);
    // The marks are in the page only; Copy as curl reads the data.
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (t: string) => ((copied = t), Promise.resolve()) },
    });
    await act(async () => fireEvent.click(screen.getByText('Copy as curl')));
    await settle();
    expect(copied).toContain(`X-Shy: a${SHY}b`);
    expect(copied).not.toContain('U+00AD');
    expect(marksIn(view.container)).toEqual(['U+00AD']);
  });
});

describe('the detail pane, other lines', () => {
  const settle = async () => {
    for (let i = 0; i < 4; i++) await act(async () => undefined);
  };
  const statusOf = (container: HTMLElement) =>
    [...container.querySelectorAll('dt')].find((d) => d.textContent === 'Status')!.nextElementSibling!;
  const send = (s: ExchangeSummary) =>
    vi.fn((command: { command: string }) =>
      command.command === 'getExchange' ? Promise.resolve(detail(s, 'm')) : Promise.resolve(null),
    );

  it('marks the status while the response arrives, and when it never finished', async () => {
    const s = summary('r', { statusMessage: `O${SHY}K`, responding: true });
    const receiving = render(
      <DetailPane summary={s} send={send(s)} onClose={() => undefined} actions={[]} stale={false} />,
    );
    await settle();
    expect(statusOf(receiving.container).textContent).toBe('200 OU+00ADK (receiving)');
    expect(marksIn(statusOf(receiving.container))).toEqual(['U+00AD']);
    receiving.unmount();
    const stale = render(
      <DetailPane summary={s} send={send(s)} onClose={() => undefined} actions={[]} stale={true} />,
    );
    await settle();
    expect(marksIn(statusOf(stale.container))).toEqual(['U+00AD']);
    expect(statusOf(stale.container).textContent).toContain('never finished');
  });

  it("marks a WebSocket's close reason", async () => {
    const s = summary('w', { websocket: true, status: 101, closeCode: 1000, closeReason: `bye${RLO}` });
    const view = render(
      <DetailPane summary={s} send={send(s)} onClose={() => undefined} actions={[]} stale={false} />,
    );
    await settle();
    const closed = [...view.container.querySelectorAll('dt')].find(
      (d) => d.textContent === 'Closed',
    )!.nextElementSibling!;
    expect(closed.textContent).toBe('Code 1000: byeU+202E');
    expect(marksIn(closed)).toEqual(['U+202E']);
  });
});

describe('the Traffic list, while a response arrives', () => {
  it('marks the status title of a row still receiving, and of one that never finished', () => {
    const row = summary('r', { statusMessage: `O${SHY}K`, responding: true });
    const props = {
      rows: [row],
      selectedId: undefined,
      onSelect: vi.fn(),
      onKeyDown: vi.fn(),
      onContextMenu: vi.fn(),
      empty: 'Nothing here',
    };
    const view = render(<TrafficList {...props} staleIds={new Set()} />);
    expect(view.container.querySelector('.status')!.getAttribute('title')).toBe(
      '200 O[U+00AD]K: still receiving the response',
    );
    view.unmount();
    const stale = render(<TrafficList {...props} staleIds={new Set(['r'])} />);
    expect(stale.container.querySelector('.status')!.getAttribute('title')).toBe(
      '200 O[U+00AD]K: the response never finished, as the proxy restarted',
    );
  });
});

describe('form fields', () => {
  beforeEach(() => undefined);
  it("marks a hidden character in a field's name and value", () => {
    const text = `a%C2%AD=1&b=x%E2%80%AEy&c=line%0D%0Anext`;
    const content: BodyContent = {
      base64: Buffer.from(text).toString('base64'),
      size: text.length,
      contentType: 'application/x-www-form-urlencoded',
      truncated: false,
    };
    const view = render(<BodyView content={content} format={async () => ({ ok: false, reason: 'x' })} />);
    const rows = [...view.container.querySelectorAll('table.headers tr')];
    expect(rows.map((tr) => [...tr.children].map((c) => marksIn(c)))).toEqual([
      [['U+00AD'], []],
      [[], ['U+202E']],
      // A textarea's CRLF line break isn't marked.
      [[], []],
    ]);
  });
});

describe('previewOf', () => {
  it('cuts at the length asked, and before a character past U+FFFF it would cut in two', () => {
    expect(previewOf('abcdef', 3)).toBe('abc');
    expect(previewOf('abc', 3)).toBe('abc');
    expect(previewOf('ab', 3)).toBe('ab');
    // A text no longer than asked is whole, even one that ends in half of a pair: nothing is cut.
    expect(previewOf('ab\ud83d', 3)).toBe('ab\ud83d');
    // The emoji is units 2 and 3: cut at 3, the preview ends before it.
    expect(previewOf('ab\u{1F600}c', 3)).toBe('ab');
    // Cut after it whole, it stays.
    expect(previewOf('ab\u{1F600}c', 4)).toBe('ab\u{1F600}');
    // A character just below the halves (U+D7FF) or a low half alone isn't the start of a pair.
    expect(previewOf('ab\ud7ffc', 3)).toBe('ab\ud7ff');
    expect(previewOf('ab\udc00c', 3)).toBe('ab\udc00');
    expect(previewOf('ab\udbffc', 3)).toBe('ab');
    expect(previewOf('ab\ud800c', 3)).toBe('ab');
    expect(previewOf('ab\ue000c', 3)).toBe('ab\ue000');
    // Not ending in what the marks leave alone only for what follows: the CR of a CRLF, the join
    // between two emoji, a keycap's U+FE0F.
    expect(previewOf('ab\r\ncd', 3)).toBe('ab');
    expect(previewOf('a\u{1F468}\u200d\u{1F469}', 4)).toBe('a\u{1F468}');
    expect(previewOf('a\u{1F468}\u{1F3FD}\u200d\u{1F469}', 6)).toBe('a\u{1F468}\u{1F3FD}');
    expect(previewOf('1\ufe0f\u20e3x', 2)).toBe('1');
    // Marked in the whole text as well, so kept: a CR alone, a join between letters, U+FE0F
    // after a letter, a soft hyphen.
    expect(previewOf('ab\rc', 3)).toBe('ab\r');
    expect(previewOf('g\u200doogle', 2)).toBe('g\u200d');
    expect(previewOf('a\ufe0fb', 2)).toBe('a\ufe0f');
    expect(previewOf('ab\u00adc', 3)).toBe('ab\u00ad');
    // An emoji's U+FE0F needs nothing after it: kept.
    expect(previewOf('\u2764\ufe0fz', 2)).toBe('\u2764\ufe0f');
  });
});

describe('many hidden characters in one text', () => {
  it('draws the first hundred as marks, and names the rest in plain text', () => {
    const text = `start${'\u200b'.repeat(MAX_MARKS + 50)}end\u00ad`;
    const view = render(<Marked text={text} />);
    expect(view.container.querySelectorAll('.hidden-char')).toHaveLength(MAX_MARKS);
    expect(view.container.textContent).toBe(
      `start${'U+200B'.repeat(MAX_MARKS)}${'[U+200B]'.repeat(50)}end[U+00AD]`,
    );
  });

  it('draws exactly a hundred as marks with nothing in plain text', () => {
    const view = render(<Marked text={`a${'\u200b'.repeat(MAX_MARKS)}z`} />);
    expect(view.container.querySelectorAll('.hidden-char')).toHaveLength(MAX_MARKS);
    expect(view.container.textContent).toBe(`a${'U+200B'.repeat(MAX_MARKS)}z`);
  });

  it('leaves what it leaves alone in plain text too (an emoji join, a CRLF)', () => {
    const text = `${'\u200b'.repeat(MAX_MARKS)}x\u{1F468}\u200d\u{1F469}\r\n\u200b`;
    const view = render(<Marked text={text} />);
    expect(view.container.textContent).toBe(
      `${'U+200B'.repeat(MAX_MARKS)}x\u{1F468}\u200d\u{1F469}\r\n[U+200B]`,
    );
  });
});
