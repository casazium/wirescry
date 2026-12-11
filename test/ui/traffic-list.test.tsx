import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ExchangeSummary } from '../../src/shared/api';
import { KnownValues } from '../../src/shared/redact-body';
import { maskSummary, type Masking } from '../../src/renderer/src/secrets';
import { TrafficList } from '../../src/renderer/src/TrafficList';
import { summary } from './fixtures';

const list = (overrides: Partial<Parameters<typeof TrafficList>[0]> = {}) => {
  const props = {
    rows: [
      summary('a'),
      summary('b', { status: 404 }),
      summary('c', { failure: { kind: 'dns', code: 'ENOTFOUND', message: 'x' } as never, status: 502 }),
    ],
    staleIds: new Set<string>(),
    selectedId: undefined,
    onSelect: vi.fn(),
    onKeyDown: vi.fn(),
    onContextMenu: vi.fn(),
    empty: 'Nothing here',
    ...overrides,
  };
  render(<TrafficList {...props} />);
  return props;
};

// jsdom has no layout, so the list renders the rows its overscan allows from height 0.
describe('TrafficList', () => {
  it('shows each exchange, with failures by name', () => {
    list();
    const rows = screen.getAllByTestId('exchange-row');
    expect(rows).toHaveLength(3);
    expect(rows[1]!.textContent).toContain('404');
    expect(rows[2]!.textContent).toContain('DNS');
  });

  it('shows a request Wirescry could not read as Invalid, colored as an error', () => {
    list({
      rows: [
        summary('i', {
          status: 400,
          failure: { kind: 'invalid', code: 'HPE_INVALID_METHOD', message: 'x' } as never,
        }),
      ],
    });
    const row = screen.getByTestId('exchange-row');
    expect(row.textContent).toContain('Invalid');
    expect(row.textContent).not.toContain('400');
    expect(row.querySelector('.status.error')).toBeTruthy();
  });

  it("shows a failed gRPC call's status by name instead of HTTP's 200, colored as an error", () => {
    const grpc = { grpc: true as const, contentType: 'application/grpc' };
    list({
      rows: [
        summary('missing', { ...grpc, grpcStatus: 5, grpcMessage: 'order 42 not found' }),
        summary('fine', { ...grpc, grpcStatus: 0 }),
        summary('gave-up', { ...grpc, grpcStatus: 1 }),
        summary('odd', { ...grpc, grpcStatus: 42 }),
        summary('dropped', {
          ...grpc,
          grpcStatus: 14,
          failure: { kind: 'reset', code: 'ECONNRESET', message: 'reset' } as never,
        }),
      ],
    });
    const statusOf = (row: Element) => row.querySelector('[role="cell"]:nth-child(2)')!;
    const [missing, fine, gaveUp, odd, dropped] = screen.getAllByTestId('exchange-row');
    // A short label fits the narrow column; the tooltip has the full name.
    expect(statusOf(missing!).textContent).toBe('Not found');
    expect(statusOf(missing!).className).toBe('status error');
    expect(statusOf(missing!).getAttribute('title')).toBe('gRPC NOT_FOUND (5): order 42 not found');
    // OK shows HTTP's status as for any request.
    expect(statusOf(fine!).textContent).toBe('200');
    expect(statusOf(fine!).className).toBe('status ok');
    // The client gave up: not an error.
    expect(statusOf(gaveUp!).textContent).toBe('Canceled');
    expect(statusOf(gaveUp!).className).toBe('status warn');
    expect(statusOf(odd!).textContent).toBe('gRPC 42');
    expect(statusOf(odd!).getAttribute('title')).toBe('gRPC code 42 (42)');
    // A failure still says what failed.
    expect(statusOf(dropped!).textContent).toBe('Reset');
    // The type column says gRPC.
    expect(missing!.querySelector('.col-type')?.textContent).toBe('grpc');
  });

  it('shows a gRPC call its client canceled as Canceled, in amber; other closed requests as before', () => {
    const closed = {
      kind: 'client-closed',
      code: 'CLIENT_CLOSED',
      message: 'The client closed it.',
    } as never;
    list({
      rows: [
        summary('stream', { grpc: true, contentType: 'application/grpc', failure: closed }),
        summary('page', { failure: closed }),
        summary('late', {
          grpc: true,
          contentType: 'application/grpc',
          grpcDeadlineExceeded: true,
          failure: { kind: 'client-closed', code: 'CLIENT_CLOSED', message: 'The client gave up.' } as never,
        }),
      ],
    });
    const statusOf = (row: Element) => row.querySelector('[role="cell"]:nth-child(2)')!;
    const [stream, page, late] = screen.getAllByTestId('exchange-row');
    // Its deadline passed: an error, said as the client says it.
    expect(statusOf(late!).textContent).toBe('Deadline');
    expect(statusOf(late!).className).toBe('status error');
    expect(statusOf(late!).getAttribute('title')).toBe('The client gave up.');
    expect(statusOf(stream!).textContent).toBe('Canceled');
    expect(statusOf(stream!).className).toBe('status warn');
    expect(statusOf(stream!).getAttribute('title')).toBe('The client canceled the call.');
    expect(statusOf(page!).textContent).toBe('Closed');
    expect(statusOf(page!).className).toBe('status error');
    expect(statusOf(page!).getAttribute('title')).toBe('The client closed it.');
  });

  it("shows the device a request came from, and nothing for this computer's", () => {
    list({
      rows: [
        summary('a', { source: { kind: 'android', id: 'p', label: 'Pixel 8' } }),
        summary('b'),
        summary('c', { source: { kind: 'android', id: 'g', label: 'Samsung Galaxy Tab S9 FE+' } }),
        summary('d', { source: { kind: 'android', id: 'e', label: '📱📱📱📱📱📱📱📱📱📱📱📱📱📱📱📱📱' } }),
        summary('e', { source: { kind: 'android', id: 'f', label: '📱📱📱📱📱📱📱📱📱📱📱📱📱📱📱📱' } }),
        summary('f', { source: { kind: 'android', id: 'h', label: `${'x'.repeat(14)}🇬🇧🇫🇷` } }),
      ],
    });
    const [phone, mac, tablet, emoji, sixteen, flags] = screen.getAllByTestId('exchange-row');
    // A flag that doesn't fit is left out whole, not half shown as a letter in a box.
    expect(flags!.querySelector('.device-badge [aria-hidden="true"]')?.textContent).toBe(
      `${'x'.repeat(14)}…`,
    );
    // Shortened by characters: 15 whole emoji, none cut in half; 16 is short enough.
    expect(emoji!.querySelector('.device-badge [aria-hidden="true"]')?.textContent).toBe(
      `${'📱'.repeat(15)}…`,
    );
    expect(sixteen!.querySelector('.device-badge [aria-hidden="true"]')?.textContent).toBe('📱'.repeat(16));
    const badge = phone!.querySelector('.device-badge')!;
    expect(badge.getAttribute('title')).toBe('From Pixel 8');
    // Screen readers get the full name; the visible, possibly shortened one is hidden from them.
    expect(badge.querySelector('.visually-hidden')?.textContent).toBe('From Pixel 8');
    expect(badge.querySelector('[aria-hidden="true"]')?.textContent).toBe('Pixel 8');
    expect(mac!.querySelector('.device-badge')).toBeNull();
    // A long name is shortened, keeping the path in view; the full name is in the title.
    const long = tablet!.querySelector('.device-badge')!;
    expect(long.querySelector('[aria-hidden="true"]')?.textContent).toBe('Samsung Galaxy…');
    expect(long.querySelector('.visually-hidden')?.textContent).toBe('From Samsung Galaxy Tab S9 FE+');
    expect(long.getAttribute('title')).toBe('From Samsung Galaxy Tab S9 FE+');
  });

  it('shows a response still arriving with its status, a receiving look and its size so far', () => {
    const live = { status: 200, statusMessage: 'OK', responding: true as const, responseReceived: 2048 };
    list({
      rows: [
        summary('live', { ...live, responseSize: undefined, durationMs: undefined }),
        summary('stale', { ...live, responseSize: undefined, durationMs: undefined }),
        summary('done', { status: 200, statusMessage: 'OK', responseSize: 4096 }),
      ],
      staleIds: new Set(['stale']),
    });
    const [liveRow, staleRow, doneRow] = screen.getAllByTestId('exchange-row');
    const cell = (row: Element, n: number) => row.querySelector(`[role="cell"]:nth-child(${n})`)!;
    expect(cell(liveRow!, 2).className).toBe('status ok receiving');
    expect(cell(liveRow!, 2).textContent).toBe('200 (receiving)');
    expect(cell(liveRow!, 2).getAttribute('title')).toBe('200 OK: still receiving the response');
    expect(liveRow!.querySelector('.col-size')!.textContent).toBe('2.0 KB');
    // From before a restart: it will never finish, so it isn't shown as arriving.
    expect(cell(staleRow!, 2).className).toBe('status ok');
    expect(cell(staleRow!, 2).textContent).toBe('200');
    expect(cell(staleRow!, 2).getAttribute('title')).toBe(
      '200 OK: the response never finished, as the proxy restarted',
    );
    expect(staleRow!.querySelector('.col-size')!.textContent).toBe('');
    // Finished: as before.
    expect(cell(doneRow!, 2).className).toBe('status ok');
    expect(cell(doneRow!, 2).getAttribute('title')).toBe('OK');
    expect(doneRow!.querySelector('.col-size')!.textContent).toBe('4.0 KB');
  });

  it('selects on click, and clears the selection on a second click', () => {
    const props = list({ selectedId: 'a' });
    fireEvent.click(screen.getAllByTestId('exchange-row')[1]!);
    expect(props.onSelect).toHaveBeenLastCalledWith('b');
    fireEvent.click(screen.getAllByTestId('exchange-row')[0]!);
    expect(props.onSelect).toHaveBeenLastCalledWith(undefined);
  });

  it('opens its own menu on right-click instead of the window’s', () => {
    const props = list();
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    screen.getAllByTestId('exchange-row')[0]!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(props.onContextMenu).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
  });

  it('marks rows from before a restart, for screen readers too', () => {
    list({ staleIds: new Set(['b']) });
    const rows = screen.getAllByTestId('exchange-row');
    expect(rows[1]!.className).toContain('stale');
    expect(rows[1]!.textContent).toContain('from before the proxy restarted');
    expect(rows[0]!.className).not.toContain('stale');
  });

  it('says why it’s empty', () => {
    list({ rows: [] });
    expect(screen.getByText('Nothing here')).toBeTruthy();
  });
});

describe('TrafficList plugin badges', () => {
  const badge = (label: string) =>
    [...document.querySelectorAll('.plugin-badge')].find((b) => b.firstChild?.textContent === label)!;

  it('shows each plugin’s badge with its tone, and its title to the mouse and to screen readers', () => {
    list({
      rows: [
        summary('a', {
          annotations: [
            { plugin: 'pro', label: 'Spec', tone: 'warn', title: 'Response 200 is missing "email"' },
            { plugin: 'other', label: 'Seen', tone: 'info' },
          ],
        }),
        summary('b'),
      ],
    });
    const [, second] = screen.getAllByTestId('exchange-row');
    const spec = badge('Spec');
    expect(spec.className).toContain('tone-warn');
    expect(spec.getAttribute('title')).toBe('Response 200 is missing "email"');
    expect(spec.querySelector('.visually-hidden')!.textContent).toBe(': Response 200 is missing "email".');
    // No title: no tooltip, and nothing extra read out.
    const seen = badge('Seen');
    expect(seen.className).toContain('tone-info');
    expect(seen.hasAttribute('title')).toBe(false);
    expect(seen.querySelector('.visually-hidden')).toBeNull();
    expect(second!.querySelector('.plugin-badge')).toBeNull();
  });

  it('doesn’t double the full stop of a title that has one', () => {
    list({
      rows: [
        summary('a', {
          annotations: [{ plugin: 'pro', label: 'Spec', tone: 'ok', title: 'Matches getPet.' }],
        }),
      ],
    });
    expect(document.querySelector('.plugin-badge .visually-hidden')!.textContent).toBe(': Matches getPet.');
  });

  it('shows at most three badges on a row, so the path stays visible', () => {
    list({
      rows: [
        summary('a', {
          annotations: ['p1', 'p2', 'p3', 'p4', 'p5'].map((plugin) => ({
            plugin,
            label: plugin,
            tone: 'ok' as const,
          })),
        }),
      ],
    });
    // The first three, in the order they came.
    expect([...document.querySelectorAll('.plugin-badge')].map((b) => b.textContent)).toEqual([
      'p1',
      'p2',
      'p3',
    ]);
  });
});

describe('TrafficList with Hide Secrets', () => {
  // A token learned elsewhere: no rule finds it in a path.
  const TOKEN = 'Zq9x' + 'Tk7Lm2Pw4Rt8Vn6Yb3';
  const masking = (values: string[], covered = true, version = 1): Masking => {
    const known = new KnownValues();
    for (const v of values) known.add(v);
    return { known, version, covered, full: false };
  };
  const many = Array.from({ length: 10_000 }, (_, i) =>
    summary(`r${i}`, { path: `/u/${TOKEN}/${i}`, url: `https://api.test/u/${TOKEN}/${i}` }),
  );
  const paths = () => screen.getAllByTestId('exchange-row').map((r) => r.querySelector('.path')!.textContent);

  it('masks only the rows in view, and again when the values change', () => {
    const shown = vi.fn((s: ExchangeSummary) => maskSummary(s, before));
    const before = masking([]);
    const props = list({ rows: many, shown });
    // jsdom has no layout: the overscan's rows, not 10,000.
    expect(shown.mock.calls.length).toBeLessThanOrEqual(20);
    expect(paths()[0]).toContain(TOKEN);
    const after = masking([TOKEN], true, 2);
    const again = vi.fn((s: ExchangeSummary) => maskSummary(s, after));
    cleanup();
    render(<TrafficList {...props} shown={again} />);
    expect(again.mock.calls.length).toBeLessThanOrEqual(20);
    expect(paths()[0]).toBe('/u/[redacted]/0');
    expect(paths().join('')).not.toContain(TOKEN);
  });

  it('shows "Checking…", read as "Checking for secrets", while not covered; the type from the row', () => {
    list({ rows: [many[0]!], shown: (s) => maskSummary(s, masking([], false)) });
    const row = screen.getByTestId('exchange-row');
    expect(row.textContent).not.toContain(TOKEN);
    expect(row.querySelector('.path .checking')?.textContent).toBe('Checking…Checking for secrets');
    expect(row.querySelector('.method .checking')).toBeTruthy();
    expect(row.querySelector('.col-type')?.textContent).toBe('json');
  });

  it('gives the row as captured to its menu', () => {
    const props = list({ rows: [many[0]!], shown: (s) => maskSummary(s, masking([TOKEN])) });
    fireEvent.contextMenu(screen.getByTestId('exchange-row'));
    expect(props.onContextMenu).toHaveBeenCalledWith(many[0]);
  });

  it('costs little to mask a screenful of rows against 10,000 values', () => {
    const values = Array.from({ length: 10_000 }, (_, i) => `Filler${i}Zx8Wv6Ut4Sr2Qp`);
    const rows = many.slice(0, 70).map((s) => ({ ...s, statusMessage: `OK ${TOKEN}` }));
    let best = Infinity;
    for (let run = 0; run < 3; run++) {
      // A new Masking each run, so nothing comes from the cache.
      const m = masking([...values.slice(0, 9_999), TOKEN], true, run + 2);
      const start = performance.now();
      for (const s of rows) maskSummary(s, m);
      best = Math.min(best, performance.now() - start);
    }
    // Measured at 2-3 ms; budget 30 ms for a slow, shared machine.
    expect(best).toBeLessThan(30);
  });
});
