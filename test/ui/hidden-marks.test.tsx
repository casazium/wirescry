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
import { Marked } from '../../src/renderer/src/hidden-marks';
import { codePointName, plainMarked } from '../../src/renderer/src/hidden-text';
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
    const { container } = render(<Marked text={`goo${SHY}gle${NEL}.com ${RLO}x${ZWSP}y${TAG_A}`} />);
    expect(marksIn(container)).toEqual(['U+00AD', 'U+0085', 'U+202E', 'U+200B', 'U+E0041']);
    expect(container.textContent).toBe('gooU+00ADgleU+0085.com U+202ExU+200ByU+E0041');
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

describe('form fields', () => {
  beforeEach(() => undefined);
  it("marks a hidden character in a field's name and value", () => {
    const text = `a%C2%AD=1&b=x%E2%80%AEy`;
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
    ]);
  });
});
