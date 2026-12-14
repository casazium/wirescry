/** Copy as curl from a captured exchange (src/renderer/src/curl-command.ts). */
import { describe, expect, it, vi } from 'vitest';
import { curlCommand, fetchCurlCommand } from '../src/renderer/src/curl-command';
import type { BodyContent, ExchangeDetail, ExchangeSummary } from '../src/shared/api';
import { KnownValues } from '../src/shared/redact-body';
import type { Masking } from '../src/renderer/src/secrets';

const summary: ExchangeSummary = {
  id: 'x1',
  method: 'POST',
  protocol: 'https',
  httpVersion: '1.1',
  host: 'api.test',
  path: '/items',
  url: 'https://api.test/items',
  startedAt: 0,
  status: 201,
};
const detail = (headers: Array<[string, string]>, requestBody?: { size: number }): ExchangeDetail => ({
  summary,
  requestHeaders: headers,
  responseHeaders: [],
  timing: { startTimestamp: 0 },
  ...(requestBody ? { requestBody: { ...requestBody, stored: requestBody.size } } : {}),
});
const body = (text: string, extra: Partial<BodyContent> = {}): BodyContent => ({
  base64: Buffer.from(text).toString('base64'),
  size: text.length,
  truncated: false,
  ...extra,
});

describe('curlCommand', () => {
  it('sends a body the window decoded without its Content-Encoding header', () => {
    const command = curlCommand(
      summary,
      detail([
        ['Content-Type', 'application/json'],
        ['Content-Encoding', 'gzip'],
      ]),
      body('{"a":1}', { decodedSize: 7, encoding: 'gzip' }),
    );
    expect(command).toContain(`--data-raw '{"a":1}'`);
    expect(command).toContain(`-H 'Content-Type: application/json'`);
    expect(command.toLowerCase()).not.toContain('content-encoding');
  });

  it('keeps Content-Encoding when the body wasn’t decoded, so it matches what’s sent', () => {
    const command = curlCommand(summary, detail([['content-encoding', 'x-made-up']]), body('raw bytes'));
    expect(command).toContain(`-H 'content-encoding: x-made-up'`);
    expect(command).toContain(`--data-raw 'raw bytes'`);
  });

  it('keeps Content-Encoding when there’s no body to send', () => {
    const command = curlCommand(summary, detail([['Content-Encoding', 'gzip']]), null);
    expect(command).toContain(`-H 'Content-Encoding: gzip'`);
    expect(command).not.toContain('--data');
  });
});

describe('fetchCurlCommand', () => {
  it('asks for the request body only when there is one', async () => {
    const withBody = vi.fn(async (command: { command: string }) =>
      command.command === 'getExchange' ? detail([], { size: 7 }) : body('{"a":1}'),
    );
    expect((await fetchCurlCommand(summary, withBody as never)).command).toContain(`--data-raw '{"a":1}'`);
    expect(withBody.mock.calls.map(([c]) => c)).toEqual([
      { command: 'getExchange', exchangeId: 'x1' },
      { command: 'getBody', exchangeId: 'x1', side: 'request' },
    ]);

    for (const requestBody of [undefined, { size: 0 }]) {
      const without = vi.fn(async () => detail([], requestBody));
      expect((await fetchCurlCommand(summary, without as never)).command).not.toContain('--data');
      expect(without).toHaveBeenCalledTimes(1);
    }
  });
});

// Fake values, built at run time so the file holds nothing a secret scanner flags.
const TOKEN = 'tK9vQ2xZ' + '7pLw4RtY8nB3';
const SEEN = 'sN4mW8qR' + '2xT6yU1oP5aZ';
const known = (...values: string[]): KnownValues => {
  const set = new KnownValues();
  for (const value of values) set.add(value);
  return set;
};
const covered = (set: KnownValues): Masking => ({ known: set, version: 1, covered: true, full: false });
const secretHeaders: Array<[string, string]> = [
  ['Authorization', `Bearer ${TOKEN}`],
  ['X-Seen', `id ${SEEN}`],
  ['Accept', '*/*'],
];

describe('curlCommand with secrets hidden', () => {
  const at = { ...summary, url: `https://api.test/items?access_token=${TOKEN}&q=${SEEN}` };

  it('hides the URL’s, headers’ and the masked body’s secrets, keeping the rest', () => {
    const masked = body(`{"pw":"${'*'.repeat(8)}","n":1}`, {
      masked: { text: '{"pw":"[redacted]","n":1}', ranges: [[7, 15]] },
    });
    const command = curlCommand(at, detail(secretHeaders), masked, [known(SEEN)]);
    expect(command).toBe(
      [
        'curl',
        `'https://api.test/items?access_token=[redacted]&q=[redacted]'`,
        `-H 'Authorization: Bearer [redacted]'`,
        `-H 'X-Seen: id [redacted]'`,
        `-H 'Accept: */*'`,
        `--data-raw '{"pw":"[redacted]","n":1}'`,
      ].join(' \\\n  '),
    );
  });

  it('shows the same command with no `known`, secrets and all', () => {
    const command = curlCommand(at, detail(secretHeaders), body('{"pw":"x"}'));
    expect(command).toContain(TOKEN);
    expect(command).toContain(SEEN);
  });

  it('hides a known value used as the method', () => {
    const command = curlCommand({ ...summary, method: SEEN }, detail([]), null, [known(SEEN)]);
    expect(command).not.toContain(SEEN);
    expect(command).toContain(`-X '[redacted]'`);
  });

  it('sends a body the backend hid, or didn’t mask, as [redacted] and without Content-Encoding', () => {
    for (const requestBody of [
      body('', { masked: { hidden: 'Couldn’t check this body for secrets.' } }),
      body(`{"pw":"${TOKEN}"}`),
    ]) {
      const command = curlCommand(summary, detail([['Content-Encoding', 'gzip']]), requestBody, [known()]);
      expect(command).not.toContain(TOKEN);
      expect(command).toMatch(/--data-raw '\[redacted\]'$/);
      expect(command.toLowerCase()).not.toContain('content-encoding');
    }
  });

  it('leaves out a masked body where a value the window knows still shows, as the screen does', () => {
    // The backend didn't know it (its set was full, or it restarted); the window does.
    const missed = body('', { masked: { text: `{"t":"${SEEN}"}`, ranges: [] } });
    const command = curlCommand(summary, detail([]), missed, [known(SEEN)]);
    expect(command).not.toContain(SEEN);
    expect(command).toMatch(/--data-raw '\[redacted\]'$/);
    // Found in the request's own values too.
    expect(curlCommand(summary, detail([]), missed, [known(SEEN), known()])).not.toContain(SEEN);
    expect(curlCommand(summary, detail([]), missed, [known(), known(SEEN)])).not.toContain(SEEN);
    // Nothing known left: the masked text as is.
    expect(curlCommand(summary, detail([]), missed, [known(TOKEN)])).toContain(
      `--data-raw '{"t":"${SEEN}"}'`,
    );
  });

  it('keeps the overwritten bytes of a masked body that isn’t UTF-8 text', () => {
    const bytes = Buffer.concat([Buffer.from('k=***** '), Buffer.from([0xc3, 0x28])]).toString('base64');
    const command = curlCommand(
      summary,
      detail([]),
      { base64: bytes, size: 10, truncated: false, masked: { ranges: [[2, 7]] } },
      [known()],
    );
    expect(command).toMatch(/--data-binary @body\.bin$/);
  });

  it('keeps a masked body that isn’t text as bytes, for body.bin', () => {
    const bytes = Buffer.from([0xff, 0x00, 0x2a, 0x2a]).toString('base64');
    const command = curlCommand(
      summary,
      detail([]),
      { base64: bytes, size: 4, truncated: false, masked: { ranges: [[2, 4]], binary: true } },
      [known()],
    );
    expect(command).toMatch(/--data-binary @body\.bin$/);
  });
});

describe('fetchCurlCommand with secrets hidden', () => {
  it('asks for the body masked, and hides the request’s own values even when the set lacks them', async () => {
    const send = vi.fn(async (command: { command: string }) =>
      command.command === 'getExchange'
        ? {
            ...detail(secretHeaders, { size: 7 }),
            summary: { ...summary, url: `https://api.test/r/${TOKEN}` },
          }
        : body('{"a":1}', { masked: { text: '{"a":1}', ranges: [] } }),
    );
    // The summary as the list has it: the token in its path, which no rule reads.
    const { command, bodyLeftOut } = await fetchCurlCommand(
      { ...summary, url: `https://api.test/r/${TOKEN}` },
      send as never,
      covered(known(SEEN)),
    );
    expect(bodyLeftOut).toBe(false);
    expect(send.mock.calls.map(([c]) => c)).toEqual([
      { command: 'getExchange', exchangeId: 'x1' },
      { command: 'getBody', exchangeId: 'x1', side: 'request', mask: true },
    ]);
    expect(command).not.toContain(TOKEN);
    expect(command).not.toContain(SEEN);
    expect(command).toContain(`'https://api.test/r/[redacted]'`);
    expect(command).toContain(`--data-raw '{"a":1}'`);
  });

  it('says when the body was left out', async () => {
    for (const answer of [
      body('', { masked: { hidden: 'Couldn’t check this body for secrets.', again: true } }),
      body(`{"t":"${SEEN}"}`, { masked: { text: `{"t":"${SEEN}"}`, ranges: [] } }),
    ]) {
      const send = vi.fn(async (command: { command: string }) =>
        command.command === 'getExchange' ? detail([], { size: 7 }) : answer,
      );
      const copy = await fetchCurlCommand(summary, send as never, covered(known(SEEN)));
      expect(copy.bodyLeftOut).toBe(true);
      expect(copy.command).not.toContain(SEEN);
    }
  });

  it('doesn’t ask for it masked without masking', async () => {
    const send = vi.fn(async (command: { command: string }) =>
      command.command === 'getExchange' ? detail(secretHeaders, { size: 7 }) : body('{"a":1}'),
    );
    expect(await fetchCurlCommand(summary, send as never)).toEqual({
      command: expect.stringContaining(TOKEN),
      bodyLeftOut: false,
    });
    expect(send.mock.calls.at(-1)![0]).toEqual({ command: 'getBody', exchangeId: 'x1', side: 'request' });
  });
});
