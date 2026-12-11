/**
 * The detail pane's note for a URL whose user name or password the client put there
 * (src/renderer/src/DetailPane.tsx): the backend took them out of the URL and didn't send them on.
 */
import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ExchangeDetail, UrlUserInfo } from '../../src/shared/api';
import { DetailPane } from '../../src/renderer/src/DetailPane';
import { detail, summary } from './fixtures';

const s = summary('a', { url: 'http://api.test/items', path: '/items' });

async function show(userInfo?: UrlUserInfo) {
  const d: ExchangeDetail = { ...detail(s, 'm'), ...(userInfo ? { urlUserInfo: userInfo } : {}) };
  const send = vi.fn(async (command: { command: string }) => (command.command === 'getExchange' ? d : null));
  render(
    <DetailPane summary={s} send={send as never} onClose={() => undefined} actions={[]} stale={false} />,
  );
  await act(async () => undefined);
  await act(async () => undefined);
}

describe('a URL the client put a user name or password in', () => {
  it.each([
    [
      'both',
      'The client put a user name and password in the URL. Wirescry didn’t send them on, so the URL is shown without them.',
    ],
    [
      'user',
      'The client put a user name in the URL. Wirescry didn’t send it on, so the URL is shown without it.',
    ],
    [
      'password',
      'The client put a password in the URL. Wirescry didn’t send it on, so the URL is shown without it.',
    ],
  ] as const)('says so for %s, and how a client logs in', async (userInfo, said) => {
    await show(userInfo);
    const note = screen.getByText(/The client put/);
    expect(note.textContent).toBe(
      `${said} To log in, a client sends a user name and password in an Authorization header.`,
    );
  });

  it('says nothing when the URL had none', async () => {
    await show();
    expect(screen.queryByText(/The client put/)).toBeNull();
    expect(screen.getByText('Overview')).toBeTruthy();
  });
});
