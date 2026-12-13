import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { harEntry, parseHar } from '../src/backend/har';
import {
  invalidAnswer,
  invalidExchange,
  isBodyError,
  MAX_HEADER_BYTES,
  MAX_PATH,
  parseClientError,
  type ClientErrorEvent,
} from '../src/backend/invalid-request';
import { upstreamTargetOf } from '../src/backend/upstream-target';
import type { ExchangeSummary } from '../src/shared/api';
import {
  describeClosedAfterInvalid,
  describeFailure,
  describeInvalidRequest,
  FAILURE_LABELS,
  MAX_QUOTED,
} from '../src/shared/failure';
import { compileQuery } from '../src/shared/query';

/** A client-error event as Mockttp sends one, with only the fields given. */
const event = (request: Record<string, unknown>, rest: Partial<ClientErrorEvent> = {}): ClientErrorEvent =>
  ({
    errorCode: 'HPE_INVALID_HEADER_TOKEN',
    request: {
      id: 'e1',
      timingEvents: {},
      tags: [],
      httpVersion: '1.1',
      headers: {},
      rawHeaders: [],
      ...request,
    },
    response: { statusCode: 400, statusMessage: 'Bad Request', rawHeaders: [['Connection', 'close']] },
    ...rest,
  }) as unknown as ClientErrorEvent;

const options = { now: 1_700_000_000_000, startTimestamp: 1234 };

describe('describing a request the proxy could not read', () => {
  it('labels the kind "Invalid"', () => {
    expect(FAILURE_LABELS.invalid).toBe('Invalid');
  });

  it.each([
    ['HPE_INVALID_METHOD', "its method isn't valid HTTP"],
    ['HPE_INVALID_HEADER_TOKEN', "a header has a character HTTP doesn't allow"],
    ['HPE_HEADER_OVERFLOW', 'its headers are larger than 16 KB, the most Wirescry accepts'],
    ['HPE_INVALID_CONTENT_LENGTH', "its Content-Length isn't valid"],
    ['HPE_INVALID_CHUNK_SIZE', "its body's chunk sizes aren't valid"],
    ['HPE_INVALID_VERSION', "its HTTP version isn't valid"],
    ['ERR_HTTP2_ERROR', "the client agreed to use HTTP/2, then didn't"],
  ])('says why for %s', (code, reason) => {
    expect(describeInvalidRequest(code)).toEqual({
      kind: 'invalid',
      code,
      message: `Wirescry couldn't read this request, so it didn't send it on: ${reason}.`,
    });
  });

  it('quotes the reason for a request with nowhere to go, and does not repeat it as the detail', () => {
    for (const code of ['PREPROCESSING_FAILED', 'ERR_INVALID_URL']) {
      const failure = describeInvalidRequest(code, 'Invalid port: abc');
      expect(failure.message).toBe(
        "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid port: abc).",
      );
      expect(failure.detail).toBeUndefined();
      expect(describeInvalidRequest(code).message).toMatch(/its destination isn't valid\.$/);
    }
    // What Node 24 (and so the app) gives for a URL whose port isn't a number.
    expect(describeInvalidRequest('ERR_INVALID_URL', 'Invalid URL').message).toBe(
      "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid URL).",
    );
  });

  it("quotes only the problem from Node's own check of a URL, as a destination that isn't valid", () => {
    const nodeMessage = "The argument 'url' http://example.com:abc/p. Received 'Invalid port in url'";
    const failure = describeInvalidRequest('ERR_INVALID_ARG_VALUE', nodeMessage);
    expect(failure.message).toBe(
      "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid port in url).",
    );
    expect(failure.detail).toBeUndefined();
    expect(failure.code).toBe('ERR_INVALID_ARG_VALUE');
    expect(describeInvalidRequest('ERR_INVALID_ARG_VALUE', nodeMessage, true).message).toBe(
      "Wirescry couldn't read the rest of this request, so it stopped there: its destination isn't valid (Invalid port in url).",
    );
  });

  it('leaves the user name and password out of a request target the reason quotes', () => {
    const reason = (text: string, code = 'PREPROCESSING_FAILED') => {
      const message = describeInvalidRequest(code, text).message;
      const m = /its destination isn't valid \(([^]*)\)\.$/.exec(message);
      return m ? m[1] : message;
    };
    const path = (target: string) => reason(`Invalid request path: ${target}`);
    // Taken out: a user name and password, a user name alone, an empty one, an "@" in the password.
    expect(path('ftp://user:hunter2@a.test/x?token=abc')).toBe(
      'Invalid request path: ftp://a.test/x?token=abc',
    );
    expect(path('ws://user@a.test/x')).toBe('Invalid request path: ws://a.test/x');
    expect(path('ftp://:hunter2@a.test')).toBe('Invalid request path: ftp://a.test');
    expect(path('ftp://@a.test/x')).toBe('Invalid request path: ftp://a.test/x');
    expect(path('ftp://u:p@ss@a.test/x')).toBe('Invalid request path: ftp://a.test/x');
    expect(path('FTP+X.Y-Z://u:p@a.test#f')).toBe('Invalid request path: FTP+X.Y-Z://a.test#f');
    // After any number of slashes, either way: an empty authority doesn't end it first.
    expect(path('ftp:///user:hunter2@a.test/x')).toBe('Invalid request path: ftp:///a.test/x');
    expect(path('ftp:\\\\user:hunter2@a.test/x')).toBe('Invalid request path: ftp:\\\\a.test/x');
    expect(path('ftp:/user:hunter2@a.test/x')).toBe('Invalid request path: ftp:/a.test/x');
    // With no scheme, the target's start is the authority.
    expect(path('u:hunter2@a.test/x')).toBe('Invalid request path: a.test/x');
    expect(path('u:hunter2@a.test:443')).toBe('Invalid request path: a.test:443');
    // A scheme only at its start: one later in the target isn't where the authority starts.
    expect(path('u:hunter2@a.test/x://y')).toBe('Invalid request path: a.test/x://y');
    // A "\" doesn't end it: more is taken out, never less.
    expect(path('ftp://u:p\\w@a.test/x')).toBe('Invalid request path: ftp://a.test/x');
    expect(path('ftp://a.test\\x@b.test/y')).toBe('Invalid request path: ftp://b.test/y');
    // Mockttp's other message that quotes the target.
    expect(reason('Ambiguous request URL: http://u:p@a.test/x')).toBe(
      'Ambiguous request URL: http://a.test/x',
    );
    // Kept: an "@" after the authority (in the path, query or fragment), and targets with none.
    for (const target of [
      'ftp://a.test/x@y',
      'ftp://a.test?u=a@b.test',
      'ftp://a.test#a@b',
      'a.test/u:p@b.test',
      'evil.test:443',
      '*',
      'ftp://a.test',
      '',
    ]) {
      expect(path(target), target).toBe(`Invalid request path: ${target}`.trim());
    }
    // Only Mockttp's messages that quote a target: others are left as they are.
    expect(reason('Invalid port: u@a')).toBe('Invalid port: u@a');
    expect(reason('Unknown problem: ftp://u:p@a.test/x')).toBe('Unknown problem: ftp://u:p@a.test/x');
    expect(reason('Wrapped Invalid request path: ftp://u:p@a.test/x')).toBe(
      'Wrapped Invalid request path: ftp://u:p@a.test/x',
    );
    expect(reason('Wrapped Invalid request path: u:p@a.test')).toBe(
      'Wrapped Invalid request path: u:p@a.test',
    );
    // Taken out before the text is cut, so no part of a long password is left.
    const long = `Invalid request path: ftp://u:${'p'.repeat(5000)}@a.test/x`;
    expect(reason(long)).toBe('Invalid request path: ftp://a.test/x');
    // A reason that doesn't quote the error's text: nothing to take out.
    expect(
      describeInvalidRequest('HPE_INVALID_URL', 'Invalid request path: ftp://u:p@a.test').message,
    ).not.toContain('u:p');
  });

  it("caps the error's text it quotes, at MAX_QUOTED characters with an ellipsis", () => {
    const prefix =
      "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (";
    // Mockttp quotes the client's own text: a request path that isn't one, as sent.
    const long = `Invalid request path: ftp://example.com/${'a'.repeat(5000)}`;
    for (const code of ['PREPROCESSING_FAILED', 'ERR_INVALID_URL']) {
      const failure = describeInvalidRequest(code, long);
      expect(failure.message).toBe(`${prefix}${long.slice(0, MAX_QUOTED)}…).`);
      expect(failure.detail).toBeUndefined();
    }
    expect(describeInvalidRequest('PREPROCESSING_FAILED', long, true).message).toBe(
      `Wirescry couldn't read the rest of this request, so it stopped there: its destination isn't valid (${long.slice(0, MAX_QUOTED)}…).`,
    );
    // At the cap exactly: kept whole. One more: cut.
    const atCap = 'x'.repeat(MAX_QUOTED);
    expect(describeInvalidRequest('PREPROCESSING_FAILED', atCap).message).toBe(`${prefix}${atCap}).`);
    expect(describeInvalidRequest('PREPROCESSING_FAILED', `${atCap}y`).message).toBe(`${prefix}${atCap}…).`);
    // Characters, not UTF-16 units: an emoji across the cap isn't split in half.
    const emoji = `${'x'.repeat(MAX_QUOTED - 1)}😀😀`;
    expect(describeInvalidRequest('PREPROCESSING_FAILED', emoji).message).toBe(
      `${prefix}${'x'.repeat(MAX_QUOTED - 1)}😀…).`,
    );
  });

  it("caps and cleans Node's message kept as the detail, too", () => {
    const detail = describeInvalidRequest('HPE_INVALID_METHOD', `Parse Error: ${'m'.repeat(1000)}`).detail!;
    expect(detail).toBe(`Parse Error: ${'m'.repeat(MAX_QUOTED - 'Parse Error: '.length)}…`);
    expect(
      describeInvalidRequest('HPE_INVALID_METHOD', 'Parse Error: a\u0000b\u001b[31mc\u007f').detail,
    ).toBe('Parse Error: a\uFFFDb\uFFFD[31mc\uFFFD');
  });

  it('replaces C1 controls (U+0080 to U+009F) in the text it quotes and the detail, and nothing either side', () => {
    expect(
      describeInvalidRequest('PREPROCESSING_FAILED', 'Invalid port: a\u0080b\u0085c\u009bd\u009fe').message,
    ).toBe(
      "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid port: a\uFFFDb\uFFFDc\uFFFDd\uFFFDe).",
    );
    // The neighbours stay: ~ (U+007E), no-break space (U+00A0), ¡ (U+00A1), é, and ƀ (U+0180, low byte 0x80).
    expect(describeInvalidRequest('PREPROCESSING_FAILED', 'Invalid port: ~\u00a0\u00a1é\u0180').message).toBe(
      "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid port: ~\u00a0\u00a1é\u0180).",
    );
    expect(describeInvalidRequest('HPE_INVALID_METHOD', 'Parse Error: a\u0080b\u009fc').detail).toBe(
      'Parse Error: a\uFFFDb\uFFFDc',
    );
    // A replaced C1 counts as one character toward the cap.
    const long = describeInvalidRequest('HPE_INVALID_METHOD', `\u0085${'m'.repeat(1000)}`).detail!;
    expect(long).toBe(`\uFFFD${'m'.repeat(MAX_QUOTED - 1)}…`);
  });

  it('replaces characters a person does not see in the text it quotes and the detail, keeping visible ones', () => {
    // A right-to-left override would reorder the rest of the sentence; a zero-width space, a soft
    // hyphen and a tag character (outside the basic plane: one character) would hide in it.
    expect(
      describeInvalidRequest('PREPROCESSING_FAILED', 'Invalid port: a\u202eb\u200bc\u00add\u{E0041}e\u2066f')
        .message,
    ).toBe(
      "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid port: a\uFFFDb\uFFFDc\uFFFDd\uFFFDe\uFFFDf).",
    );
    // Visible characters stay: no-break space, é, Hebrew (right to left, but seen), an emoji, CJK.
    expect(
      describeInvalidRequest('PREPROCESSING_FAILED', 'Invalid port: \u00a0é\u05d0\u{1F600}\u4e2d').message,
    ).toBe(
      "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid port: \u00a0é\u05d0\u{1F600}\u4e2d).",
    );
    expect(describeInvalidRequest('HPE_INVALID_METHOD', 'Parse Error: a\ufeffb\u2028c').detail).toBe(
      'Parse Error: a\uFFFDb\uFFFDc',
    );
    // A replaced tag character counts as one character toward the cap.
    const long = describeInvalidRequest('HPE_INVALID_METHOD', `\u{E0041}${'m'.repeat(1000)}`).detail!;
    expect(long).toBe(`\uFFFD${'m'.repeat(MAX_QUOTED - 1)}…`);
  });

  it('replaces control characters in the text it quotes, keeping the rest', () => {
    const failure = describeInvalidRequest(
      'PREPROCESSING_FAILED',
      'Invalid port: a\u0007b\u001b[2Jc\td\u007fé',
    );
    expect(failure.message).toBe(
      "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid port: a\uFFFDb\uFFFD[2Jc\uFFFDd\uFFFDé).",
    );
    // A short message with nothing to replace is quoted as it is (the code isn't touched).
    expect(describeInvalidRequest('PREPROCESSING_FAILED', 'Invalid port: abc')).toMatchObject({
      code: 'PREPROCESSING_FAILED',
      message:
        "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid port: abc).",
    });
  });

  it('caps the detail of an ERR_INVALID_ARG_VALUE that is not about a URL, keeping the reason generic', () => {
    const detail = `The argument 'x' is bad. Received ${'v'.repeat(900)}`;
    const failure = describeInvalidRequest('ERR_INVALID_ARG_VALUE', detail);
    expect(failure.message).toBe(
      "Wirescry couldn't read this request, so it didn't send it on: it isn't valid HTTP (ERR_INVALID_ARG_VALUE).",
    );
    expect(failure.detail).toBe(`${detail.slice(0, MAX_QUOTED)}…`);
  });

  it('keeps exactly MAX_QUOTED characters outside the basic plane whole, with no ellipsis', () => {
    const astral = '😀'.repeat(MAX_QUOTED);
    expect(describeInvalidRequest('PREPROCESSING_FAILED', astral).message).toBe(
      `Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (${astral}).`,
    );
  });

  it('says only part of the headers are shown after a capped reason', () => {
    const long = `Invalid port: ${'k'.repeat(1000)}`;
    expect(
      invalidAnswer(event({}, { errorCode: 'PREPROCESSING_FAILED', errorMessage: long }), true).failure
        .message,
    ).toBe(
      `Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (${long.slice(0, MAX_QUOTED)}…). Only the first 16 KB of its headers are shown.`,
    );
  });

  it('says Wirescry, not the client, closed a request waiting on a connection a bad request closed', () => {
    expect(describeClosedAfterInvalid(false)).toEqual({
      kind: 'other',
      code: 'CLOSED_AFTER_INVALID',
      message:
        "Wirescry closed the connection before the response arrived: what the client sent after this request, on the same connection, couldn't be read.",
    });
    expect(describeClosedAfterInvalid(true)).toEqual({
      kind: 'other',
      code: 'CLOSED_AFTER_INVALID',
      partial: true,
      message:
        "Wirescry closed the connection part way through the response: what the client sent after this request, on the same connection, couldn't be read.",
    });
    // Not "Closed" (the client gave up) nor "Invalid" (the request itself was fine).
    expect(FAILURE_LABELS[describeClosedAfterInvalid(false).kind]).toBe('Failed');
    const row = { id: 'w', failure: describeClosedAfterInvalid(false) } as unknown as ExchangeSummary;
    expect(compileQuery('failure=client-closed').matches(row)).toBe(false);
    expect(compileQuery('failure=invalid').matches(row)).toBe(false);
    expect(compileQuery('failure=CLOSED_AFTER_INVALID').matches(row)).toBe(true);
    expect(compileQuery('failure=other').matches(row)).toBe(true);
  });

  it("still reads Node's own check of a very long URL, quoting only the problem", () => {
    const nodeMessage = `The argument 'url' http://example.com:abc/${'p'.repeat(5000)}. Received 'Invalid port in url'`;
    expect(describeInvalidRequest('ERR_INVALID_ARG_VALUE', nodeMessage).message).toBe(
      "Wirescry couldn't read this request, so it didn't send it on: its destination isn't valid (Invalid port in url).",
    );
  });

  it('treats ERR_INVALID_ARG_VALUE about anything but a URL, or with no problem named, as any unknown code', () => {
    for (const detail of [
      undefined,
      "The argument 'path' x. Received 'nope'",
      "The argument 'url' http://example.com:abc/p",
      "The argument 'url' http://example.com:abc/p. Received ''",
      "Received 'Invalid port in url'",
    ]) {
      const failure = describeInvalidRequest('ERR_INVALID_ARG_VALUE', detail);
      expect(failure.message).toMatch(/: it isn't valid HTTP \(ERR_INVALID_ARG_VALUE\)\.$/);
      expect(failure.message).not.toContain('destination');
    }
    // Were Node to name the problem first and the URL second, the URL is never quoted.
    const swapped = describeInvalidRequest(
      'ERR_INVALID_ARG_VALUE',
      "The argument 'url' Invalid port in url. Received 'http://user:hunter2@example.com:abc/p'",
    );
    expect(swapped.message).not.toContain('hunter2');
    expect(swapped.message).toMatch(/it isn't valid HTTP \(ERR_INVALID_ARG_VALUE\)\.$/);
    // The same text under another code isn't read as a URL problem.
    expect(
      describeInvalidRequest(
        'HPE_SOMETHING_NEW',
        "The argument 'url' http://example.com:abc/p. Received 'Invalid port in url'",
      ).message,
    ).not.toContain('destination');
  });

  it("keeps Node's message as the detail for a known code, and names an unknown code", () => {
    expect(
      describeInvalidRequest('HPE_INVALID_METHOD', 'Parse Error: Invalid method encountered').detail,
    ).toBe('Parse Error: Invalid method encountered');
    expect(describeInvalidRequest('HPE_SOMETHING_NEW').message).toMatch(
      /isn't valid HTTP \(HPE_SOMETHING_NEW\)\.$/,
    );
    expect(describeInvalidRequest(undefined)).toMatchObject({ code: 'UNKNOWN' });
    expect(describeInvalidRequest(undefined).message).toMatch(/isn't valid HTTP\.$/);
    expect(describeInvalidRequest('HPE_INVALID_METHOD', '   ').detail).toBeUndefined();
  });
});

describe('the rest of a request already under way', () => {
  it("says only the rest couldn't be read, not that none was sent", () => {
    expect(describeInvalidRequest('HPE_INVALID_CHUNK_SIZE', undefined, true).message).toBe(
      "Wirescry couldn't read the rest of this request, so it stopped there: its body's chunk sizes aren't valid.",
    );
    expect(
      invalidAnswer(event({}, { errorCode: 'HPE_INVALID_CHUNK_SIZE' }), false, true).failure.message,
    ).toMatch(/^Wirescry couldn't read the rest of this request/);
  });

  it('tells errors in a body from errors in a head', () => {
    for (const code of ['HPE_INVALID_CHUNK_SIZE', 'HPE_CHUNK_EXTENSIONS_OVERFLOW', 'HPE_INVALID_EOF_STATE'])
      expect(isBodyError(code)).toBe(true);
    for (const code of [
      'HPE_INVALID_METHOD',
      'HPE_INVALID_HEADER_TOKEN',
      'HPE_HEADER_OVERFLOW',
      'PREPROCESSING_FAILED',
    ])
      expect(isBodyError(code)).toBe(false);
    expect(isBodyError(undefined)).toBe(false);
    expect(isBodyError(7)).toBe(false);
  });
});

describe('reading a client-error event', () => {
  it('builds an entry from what was parsed', () => {
    const e = invalidExchange(
      event({
        method: 'POST',
        url: 'http://api.test:8080/v1/x?y=1',
        rawHeaders: [['Host', 'api.test:8080']],
        destination: { hostname: 'api.test', port: 8080 },
        remoteIpAddress: '127.0.0.1',
      }),
      options,
    )!;
    expect(e.summary).toEqual({
      id: 'e1',
      method: 'POST',
      protocol: 'http',
      httpVersion: '1.1',
      host: 'api.test:8080',
      path: '/v1/x?y=1',
      url: 'http://api.test:8080/v1/x?y=1',
      startedAt: options.now,
      status: 400,
      statusMessage: 'Bad Request',
      responseSize: 0,
      failure: describeInvalidRequest('HPE_INVALID_HEADER_TOKEN'),
    });
    expect(e.requestHeaders).toEqual([['Host', 'api.test:8080']]);
    expect(e.responseHeaders).toEqual([['Connection', 'close']]);
    expect(e.timing).toEqual({ startTimestamp: 1234 });
    expect(e.destination).toEqual({ hostname: 'api.test', port: 8080 });
    expect(e.fromThisComputer).toBe(true);
  });

  it('reads a Host with no value, or a value that is no text, as no Host', () => {
    for (const rawHeaders of [
      [['Host']],
      [['Host', 8]],
      [['Host', null]],
      [[':authority']],
      'Host: a.test',
    ]) {
      const e = invalidExchange(
        event({
          method: 'GET',
          url: 'http://h.test/x',
          rawHeaders,
          destination: { hostname: 'h.test', port: 80 },
        }),
        options,
      );
      expect(e?.summary, JSON.stringify(rawHeaders)).toMatchObject({ host: 'h.test', path: '/x' });
      expect(e?.destination).toEqual({ hostname: 'h.test', port: 80 });
    }
  });

  it('keeps no destination Mockttp read from a URL whose host parsers disagree on, and keeps others', () => {
    // Node read it, so Mockttp took the destination from URL: the host a browser reads.
    const doubtful = invalidExchange(
      event({
        method: 'GET',
        url: 'http:///user:12345\\@a.test/x',
        rawHeaders: [['Host', 'h.test']],
        destination: { hostname: 'user', port: 12345 },
      }),
      options,
    )!;
    expect(doubtful.summary).toMatchObject({ host: 'h.test', path: '/' });
    expect(doubtful.destination).toBeUndefined();
    expect(JSON.stringify(doubtful)).not.toContain('12345');
    // The Host header's host or a tunnel's, with the same URL: kept.
    const other = invalidExchange(
      event({
        method: 'GET',
        url: 'http:///user:12345\\@a.test/x',
        rawHeaders: [['Host', 'h.test']],
        destination: { hostname: 'h.test', port: 80 },
      }),
      options,
    )!;
    expect(other.destination).toEqual({ hostname: 'h.test', port: 80 });
    // A URL that isn't in doubt keeps its destination, even named as it reads.
    const plain = invalidExchange(
      event({
        method: 'GET',
        url: 'http://user:12345/x',
        rawHeaders: [['Host', 'h.test']],
        destination: { hostname: 'user', port: 12345 },
      }),
      options,
    )!;
    expect(plain.destination).toEqual({ hostname: 'user', port: 12345 });
  });

  it('sets the source and leaves out fromThisComputer for another machine', () => {
    const source = { kind: 'android' as const, id: 'p', label: 'Pixel' };
    const e = invalidExchange(event({ method: 'GET', url: 'http://a.test/', remoteIpAddress: '10.0.0.9' }), {
      ...options,
      source,
    })!;
    expect(e.summary.source).toEqual(source);
    expect(e.fromThisComputer).toBeUndefined();
  });

  it('finds the host in the Host header, :authority, or the destination, and the method in :method', () => {
    expect(
      parseClientError(event({ method: 'GET', url: '/p', rawHeaders: [['host', 'h.test:abc']] })),
    ).toMatchObject({
      host: 'h.test:abc',
      path: '/p',
    });
    expect(
      parseClientError(
        event({
          url: '/h2',
          httpVersion: '2.0',
          rawHeaders: [
            [':method', 'DELETE'],
            [':scheme', 'https'],
            [':authority', 'h2.test'],
            [':path', '/h2'],
          ],
        }),
      ),
    ).toMatchObject({ method: 'DELETE', host: 'h2.test', protocol: 'https', httpVersion: '2.0' });
    expect(
      parseClientError(
        event({ method: 'GET', protocol: 'https', destination: { hostname: 'd.test', port: 443 } }),
      ),
    ).toMatchObject({ host: 'd.test:443', path: '/', protocol: 'https' });
    expect(parseClientError(event({ method: 'GET', url: 'https://u.test/a' }))?.httpVersion).toBe('1.1');
    expect(
      parseClientError(event({ method: 'GET', url: 'https://u.test/a', httpVersion: '2' }))?.httpVersion,
    ).toBe('2.0');
  });

  it.each([
    ['no method', { url: 'http://a.test/' }],
    ['a method that is not a token', { method: 'SSH-2.0 OpenSSH', url: 'http://a.test/' }],
    ['a method of control characters', { method: '\u0000\u0001\t', url: 'http://a.test/' }],
    ['a method too long', { method: 'A'.repeat(33), url: 'http://a.test/' }],
    ['no host anywhere', { method: 'AUTH', url: 'hunter2secret' }],
    ['an empty host (https:///)', { method: 'GET', url: 'https:///' }],
    ['a host with spaces', { method: 'GET', url: '/', rawHeaders: [['Host', 'a b']] }],
    ['a host too long', { method: 'GET', url: '/', rawHeaders: [['Host', `${'a'.repeat(300)}.test`]] }],
    ['nothing at all', {}],
  ])('shows nothing for %s', (_name, request) => {
    expect(invalidExchange(event(request), options)).toBeUndefined();
  });

  it("keeps the host, path and scheme of an absolute URL that doesn't parse, as sent", () => {
    const bad = (url: string, rawHeaders: [string, string][] = []) =>
      parseClientError(event({ method: 'GET', url, rawHeaders }));
    expect(bad('http://example.com:abc/ho53-port?q=1', [['Host', 'example.com:abc']])).toMatchObject({
      protocol: 'http',
      host: 'example.com:abc',
      path: '/ho53-port?q=1',
    });
    // The URL's host wins over a Host header that names another.
    expect(bad('http://127.0.0.1:abc/p', [['Host', '127.0.0.1:9']])).toMatchObject({
      host: '127.0.0.1:abc',
      path: '/p',
    });
    expect(bad('HTTPS://example.com:99999/x#frag')).toMatchObject({
      protocol: 'https',
      host: 'example.com:99999',
      path: '/x',
    });
    expect(bad('http://example.com:abc?x=1')).toMatchObject({ host: 'example.com:abc', path: '/?x=1' });
    expect(bad('http://example.com:abc')).toMatchObject({ host: 'example.com:abc', path: '/' });
    expect(bad('http://example.com:abc#only')).toMatchObject({ path: '/' });
    expect(bad('http://[::1]:abc/v6')).toMatchObject({ host: '[::1]:abc', path: '/v6' });
    expect(bad('http://[::1/v6')).toMatchObject({ host: '[::1', path: '/v6' });
    // A port with no name before it is no host; a name of colons (IPv6 without brackets) is one.
    expect(bad('http://:80/p')).toBeUndefined();
    expect(bad('http://:abc/p', [['Host', 'h.test']])).toMatchObject({ host: 'h.test', path: '/' });
    expect(bad('http://::1:abc/p')).toMatchObject({ host: '::1:abc', path: '/p' });
    // Only http and https URLs are split: others keep the Host header and no path, as before.
    for (const url of ['ws://example.com:abc/w', 'foo://example.com:abc/f']) {
      expect(bad(url, [['Host', 'h.test']])).toMatchObject({ host: 'h.test', path: '/' });
    }
    expect(
      invalidExchange(event({ method: 'GET', url: 'http://example.com:abc/p' }), options)?.summary.url,
    ).toBe('http://example.com:abc/p');
  });

  it("doesn't take a host from an unparsable URL that has none, or user details, and cleans its path", () => {
    const bad = (url: string, rawHeaders: [string, string][] = []) =>
      parseClientError(event({ method: 'GET', url, rawHeaders }));
    // user:password@ isn't part of the host: only what follows the last @ is.
    for (const rawHeaders of [[['Host', 'other.test']], []] as [string, string][][]) {
      const withUser = bad('http://user:hunt@er2@example.com:abc/p', rawHeaders);
      expect(withUser).toMatchObject({ host: 'example.com:abc', path: '/p' });
      expect(JSON.stringify(withUser)).not.toContain('hunt');
    }
    // A backslash ends the host, as URL parsers read it, and stands for a slash in the path.
    expect(bad('http://127.0.0.1:abc\\back/p')).toMatchObject({ host: '127.0.0.1:abc', path: '/back/p' });
    expect(bad('http://127.0.0.1:abc\\')).toMatchObject({ host: '127.0.0.1:abc', path: '/' });
    // A backslash in the query is kept as sent.
    expect(bad('http://127.0.0.1:abc/p\\x?q=a\\b&r=c\\d')).toMatchObject({
      host: '127.0.0.1:abc',
      path: '/p/x?q=a\\b&r=c\\d',
    });
    expect(bad('http://127.0.0.1:abc?q=a\\b')).toMatchObject({ path: '/?q=a\\b' });
    // No host in the URL: the Host header's, and not the URL's path on it.
    expect(bad('http:///p:abc', [['Host', 'h.test']])).toMatchObject({ host: 'h.test', path: '/' });
    expect(bad('http:///p:abc')).toBeUndefined();
    expect(bad('http://exa mple.com:abc/p')).toBeUndefined();
    expect(bad('ftp://example.com:abc/p', [['Host', 'h.test']])).toMatchObject({ host: 'h.test', path: '/' });
    const dirty = bad(`http://example.com:abc/a\u0001b/${'x'.repeat(MAX_PATH * 2)}`);
    expect(dirty?.path.startsWith('/a\uFFFDb/')).toBe(true);
    expect(dirty?.path).toHaveLength(MAX_PATH);
  });

  it('never throws, whatever is missing or of the wrong type', () => {
    const odd: unknown[] = [
      { request: undefined },
      { request: null },
      { request: { id: 'x' } },
      { request: { id: 'x', method: 'GET', rawHeaders: 'nope', url: 42, destination: 'x' } },
      { request: { id: 'x', method: 'GET', rawHeaders: [null, [1, 2], ['Host']], url: 'http://[bad/' } },
      {
        errorCode: 7,
        request: { id: 'x', method: 'GET', url: 'http://a.test/' },
        response: { statusCode: 'x' },
      },
    ];
    for (const e of odd) expect(() => invalidExchange(e as ClientErrorEvent, options)).not.toThrow();
  });

  it('needs an id', () => {
    expect(
      invalidExchange(event({ id: undefined, method: 'GET', url: 'http://a.test/' }), options),
    ).toBeUndefined();
  });

  it('cleans control characters out of the path and headers', () => {
    const e = invalidExchange(
      event({
        method: 'GET',
        url: '/a\u0000b',
        rawHeaders: [
          ['Host', 'a.test'],
          ['X\u0001', 'v\u0007'],
        ],
      }),
      options,
    )!;
    expect(e.summary.path).toBe('/a�b');
    expect(e.requestHeaders).toEqual([
      ['Host', 'a.test'],
      ['X�', 'v�'],
    ]);
    // Tab and newline too, which plain text keeps elsewhere: here they'd break a row's one line.
    const tab = invalidExchange(
      event({
        method: 'GET',
        url: '/a\tb\nc',
        rawHeaders: [
          ['Host', 'a.test'],
          ['X\t', 'v\tw\nx'],
        ],
      }),
      options,
    )!;
    expect(tab.summary.path).toBe('/a\uFFFDb\uFFFDc');
    expect(tab.requestHeaders).toEqual([
      ['Host', 'a.test'],
      ['X\uFFFD', 'v\uFFFDw\uFFFDx'],
    ]);
  });

  it('cleans C1 controls out of the path and headers, keeping the characters either side', () => {
    const e = invalidExchange(
      event({
        method: 'GET',
        url: '/a\u0080b\u009fc~\u00a0é',
        rawHeaders: [
          ['Host', 'a.test'],
          ['X\u0085', 'v\u009b[2J\u007e\u00a1'],
        ],
      }),
      options,
    )!;
    expect(e.summary.path).toBe('/a\uFFFDb\uFFFDc~\u00a0é');
    expect(e.requestHeaders).toEqual([
      ['Host', 'a.test'],
      ['X\uFFFD', 'v\uFFFD[2J~\u00a1'],
    ]);
  });

  it('shows a Host header with a C1 control in it cleaned, as it does one with a C0 control', () => {
    const from = (rawHeaders: [string, string][]) =>
      invalidExchange(event({ method: 'GET', url: '/p', rawHeaders }), options)?.summary.host;
    expect(from([['Host', 'a\u0085.test']])).toBe('a\uFFFD.test');
    expect(from([['Host', 'a\u0001.test']])).toBe('a\uFFFD.test');
    // A name outside ASCII is shown as punycode: see 'shows a name outside ASCII…'.
    expect(from([['Host', 'caf\u00e9.test']])).toBe('xn--caf-dma.test');
  });

  it('reads a host sent in UTF-8 back as UTF-8, and shows it as punycode', () => {
    const from = (url: string, rawHeaders: [string, string][] = []) =>
      invalidExchange(event({ method: 'GET', url, rawHeaders }), options)?.summary.host;
    // As Node gives a header or a request line: one byte to a character.
    const latin1 = (text: string) => Buffer.from(text, 'utf8').toString('latin1');
    // café arrives as "cafÃ©", which IDNA takes: it showed as xn--caf-1ea30a.test, another name.
    expect(from('/p', [['Host', latin1('caf\u00e9.test:abc')]])).toBe('xn--caf-dma.test:abc');
    expect(from('/p', [['Host', latin1('caf\u00e9.test')]])).toBe('xn--caf-dma.test');
    // ā is C4 81, and 81 reads as a control, so the name was refused and the request left no row.
    expect(from('/p', [['Host', latin1('x\u0101.test')]])).toBe('xn--x-oha.test');
    // A look-alike in UTF-8 is shown as punycode, never as the name it mimics.
    expect(from('/p', [['Host', latin1('g\u043e\u043egle.com')]])).toBe('xn--ggle-55da.com');
    // The same in a URL Mockttp built from the Host header, and in an absolute URL sent so.
    expect(from(`http://${latin1('caf\u00e9.test')}/p`, [['Host', latin1('caf\u00e9.test')]])).toBe(
      'xn--caf-dma.test',
    );
    expect(from(`http://${latin1('caf\u00e9.test')}:abc/p`)).toBe('xn--caf-dma.test:abc');
    // And in HTTP/2's :authority.
    expect(from('/p', [[':authority', latin1('caf\u00e9.test')]])).toBe('xn--caf-dma.test');

    // Read as UTF-8, a hidden character is still hidden: a zero-width space (E2 80 8B), a
    // right-to-left override (E2 80 AE), a no-break space (C2 A0). A Host header's is cleaned to
    // U+FFFD, as a C1 control is; a URL's makes it no host.
    for (const hidden of ['\u200b', '\u202e']) {
      expect(from('/p', [['Host', latin1(`a${hidden}.test`)]]), hidden).toBe('a\uFFFD.test');
      expect(from(`http://${latin1(`a${hidden}.test`)}/p`), hidden).toBeUndefined();
    }
    // A no-break space is a space, which no host has, in a Host header or a URL.
    expect(from('/p', [['Host', latin1('a\u00a0.test')]])).toBeUndefined();
    expect(from(`http://${latin1('a\u00a0.test')}/p`)).toBeUndefined();
    // A name IDNA would map to another is none, as before: full-width ｇｏｏｇｌｅ.com is google.com.
    expect(from('/p', [['Host', latin1('\uff47\uff4f\uff4f\uff47\uff4c\uff45.com')]])).toBeUndefined();
    // Read back once only: "xÃ" + a soft hyphen + ".test" in UTF-8 has a hidden character, so no host
    // (decoded twice it was xí.test).
    expect(from('/p', [['Host', latin1('x\u00c3\u00ad.test')]])).toBeUndefined();
    // Bytes that aren't UTF-8 are left as they came: a lone latin1 é (E9) is é.
    expect(from('/p', [['Host', 'caf\u00e9.test']])).toBe('xn--caf-dma.test');
    // A C1 control that isn't part of UTF-8 is cleaned in a Host, as before.
    expect(from('/p', [['Host', 'a\u0085.test']])).toBe('a\uFFFD.test');
  });

  it("shows a refused request's header values sent in UTF-8 as sent, and cleaned", () => {
    const latin1 = (text: string) => Buffer.from(text, 'utf8').toString('latin1');
    const shown = (value: string) =>
      invalidExchange(
        event({
          method: 'GET',
          url: '/p',
          rawHeaders: [
            ['Host', 'h.test'],
            ['X-Name', value],
          ],
        }),
        options,
      )?.requestHeaders.find(([name]) => name === 'X-Name')?.[1];
    expect(shown(latin1('caf\u00e9 \u2615'))).toBe('caf\u00e9 \u2615');
    // A hidden character in it is still cleaned: a right-to-left override, in UTF-8.
    expect(shown(latin1('a\u202eb'))).toBe('a\uFFFDb');
    // Not UTF-8: as it came, cleaned.
    expect(shown('caf\u00e9')).toBe('caf\u00e9');
    expect(shown('a\u0085b')).toBe('a\uFFFDb');
  });

  it("takes no host with a C1 control from a URL that doesn't parse, falling back to the cleaned Host", () => {
    const from = (url: string, rawHeaders: [string, string][] = []) =>
      invalidExchange(event({ method: 'GET', url, rawHeaders }), options)?.summary.host;
    // As Mockttp gives it: the Host header's value in an absolute URL, which URL refuses.
    expect(from('http://a\u0085.test/p', [['Host', 'a\u0085.test']])).toBe('a\uFFFD.test');
    expect(from('http://a\u0080.test:abc/p', [['Host', 'h.test']])).toBe('h.test');
    expect(from('http://a\u009f.test:abc/p')).toBeUndefined();
    // Either side of C1 is still a host.
    expect(from('http://a~b.test:abc/p')).toBe('a~b.test:abc');
    expect(from('http://a\u00a1.test:abc/p')).toBe('xn--a-6ba.test:abc');
    expect(from('http://caf\u00e9.test:abc/p')).toBe('xn--caf-dma.test:abc');
  });

  it('cleans characters a person does not see out of the path and headers, keeping visible ones', () => {
    const hidden = [
      '\u202e', // right-to-left override
      '\u2066', // left-to-right isolate
      '\u061c', // Arabic letter mark
      '\u200b', // zero-width space
      '\u200d', // zero-width joiner
      '\u00ad', // soft hyphen
      '\ufeff', // byte order mark
      '\u2028', // line separator
      '\u{E0041}', // tag character
      '\ue000', // private use
      '\ufe0f', // variation selector (as in an emoji): ignorable only
      '\u3164', // Hangul filler: ignorable only
    ];
    const e = invalidExchange(
      event({
        method: 'GET',
        url: `/p${hidden.join('x')}`,
        rawHeaders: [
          ['Host', 'a.test'],
          [`X\u200b`, hidden.join('y')],
          ['X-Seen', '\u00a0é\u05d0\u{1F600}\u4e2d'],
        ],
      }),
      options,
    )!;
    expect(e.summary.path).toBe(`/p${Array(hidden.length).fill('\uFFFD').join('x')}`);
    expect(e.requestHeaders).toEqual([
      ['Host', 'a.test'],
      ['X\uFFFD', Array(hidden.length).fill('\uFFFD').join('y')],
      ['X-Seen', '\u00a0é\u05d0\u{1F600}\u4e2d'],
    ]);
  });

  it('takes no host with a hidden character from a URL, falling back to the cleaned Host header', () => {
    const from = (url: string, rawHeaders: [string, string][] = []) =>
      invalidExchange(event({ method: 'GET', url, rawHeaders }), options)?.summary.host;
    // As Mockttp gives it: "evil" then an override, so the rest would show reversed, as google.com.
    expect(from('http://evil\u202emoc.elgoog/p', [['Host', 'evil\u202emoc.elgoog']])).toBe(
      'evil\uFFFDmoc.elgoog',
    );
    expect(from('http://a\u200b.test:abc/p', [['Host', 'h.test']])).toBe('h.test');
    expect(from('http://a\u00ad.test:abc/p')).toBeUndefined();
    expect(from('/p', [['Host', 'a\u2066b.test']])).toBe('a\uFFFDb.test');
    // Visible characters are still a host.
    expect(from('http://\u05d0.test:abc/p')).toBe('xn--4db.test:abc');
    expect(from('http://caf\u00e9.test:abc/p')).toBe('xn--caf-dma.test:abc');
    expect(from('/p', [['Host', 'a\u00a0b.test']])).toBeUndefined();
  });

  it('takes no host from a URL sent with a character URL drops, showing the cleaned Host header', () => {
    const at = (url: string, rawHeaders: [string, string][] = []) =>
      invalidExchange(event({ method: 'GET', url, rawHeaders }), options)?.summary;
    // URL drops these from a host, so the row would read google.com.
    for (const dropped of ['\u00ad', '\u200b', '\u2060', '\ufe0f', '\u034f']) {
      const row = at(`http://goo${dropped}gle.com/p?q`, [['Host', `goo${dropped}gle.com`]]);
      // The URL's host is refused, so the path is / (see the path tests below).
      expect(row).toMatchObject({ host: 'goo\uFFFDgle.com', path: '/' });
      expect(at(`http://goo${dropped}gle.com/p`)).toBeUndefined();
    }
    expect(at('http://google.com\u3164.evil.test/p', [['Host', 'google.com\u3164.evil.test']])?.host).toBe(
      'google.com\uFFFD.evil.test',
    );
    // Wherever URL finds the host: after extra slashes or a backslash, or across a tab it removes.
    for (const url of [
      'http:///goo\u00adgle.com/p',
      'http://\\goo\u00adgle.com/p',
      'http:////\\/goo\u200bgle.com/p',
      'http:/\t/goo\u00adgle.com/p',
      'http://goo\tgle.com/p',
    ]) {
      expect(at(url, [['Host', 'h.test']])?.host).toBe('h.test');
      expect(at(url)).toBeUndefined();
    }
    // A hidden character in the path: the URL is kept as sent, so its tab isn't dropped but cleaned.
    expect(at('http://a.test/p\tq')).toMatchObject({ host: 'a.test', path: '/p\uFFFDq' });
    expect(at('http://a.test/p\u00adq?r\u200bs')).toMatchObject({
      host: 'a.test',
      path: '/p\uFFFDq?r\uFFFDs',
    });
    // User details aren't the host, and aren't shown: one with a hidden character leaves the host.
    const withUser = at('http://u\u200b:pw@a.test/p', [['Host', 'h.test']]);
    expect(withUser).toMatchObject({ host: 'a.test', path: '/p', url: 'http://a.test/p' });
    // A URL with nothing hidden in it gives its host.
    expect(at('http://google.com/p', [['Host', 'h.test']])?.host).toBe('google.com');
    // A path outside ASCII is as sent: URL would write it in % escapes of its UTF-8 bytes.
    expect(at('http://a.test/\u00f0\u00e1')?.path).toBe('/\u00f0\u00e1');
  });

  it('shows a name outside ASCII as punycode, and takes no name that IDNA or a % escape would turn into another', () => {
    const at = (url: string, rawHeaders: [string, string][] = []) =>
      parseClientError(event({ method: 'GET', url, rawHeaders }))?.host;
    // Punycode, which no other name has: Cyrillic o twice looks like google.com.
    expect(at('http://g\u043e\u043egle.com/p')).toBe('xn--ggle-55da.com');
    expect(at('/p', [['Host', 'g\u043e\u043egle.com:8080']])).toBe('xn--ggle-55da.com:8080');
    expect(at('http://CAF\u00c9.test/p')).toBe('xn--caf-dma.test');
    // IDNA maps these to ASCII: each would read as google.com or apple.com. Not a host; the
    // Host header is tried next, and with none there is no row.
    for (const name of [
      'g\u00ba\u00bagle.com',
      '\u00aapple.com',
      '\uff47\uff4f\uff4f\uff47\uff4c\uff45.com',
      'google\u3002com',
    ]) {
      expect(at(`http://${name}/p`, [['Host', 'h.test']])).toBe('h.test');
      expect(at(`http://${name}/p`)).toBeUndefined();
      expect(at('/p', [['Host', name]])).toBeUndefined();
    }
    // URL reads % escapes in a host: each of these is google.com to it.
    // URL skips extra slashes and a backslash before the host, so these too.
    for (const url of ['http:///%67oogle.com/p', 'http:////%67oogle.com/p', 'http://\\%67oogle.com/p']) {
      expect(at(url, [['Host', 'h.test']])).toBe('h.test');
      expect(at(url)).toBeUndefined();
    }
    for (const name of ['%67oogle.com', 'g%C2%BA%C2%BAgle.com', 'goo%C2%ADgle.com', 'google%E3%80%82com']) {
      expect(at(`http://${name}/p`, [['Host', 'h.test']])).toBe('h.test');
      expect(at(`http://${name}/p`)).toBeUndefined();
      expect(at('/p', [['Host', name]])).toBeUndefined();
    }
    // A % in the path, or in a port, is no part of the name.
    expect(at('http://a.test/p%20q')).toBe('a.test');
    expect(at('/p', [['Host', 'a.test:%41']])).toBe('a.test:%41');
    // Characters outside ASCII in a port are shown as U+FFFD, so a port can't hold a name.
    expect(at('/p', [['Host', 'a.test:\u00e9']])).toBe('a.test:\uFFFD');
    expect(at('/p', [['Host', 'x:g\u043e\u043egle.com']])).toBe('x:g\uFFFD\uFFFDgle.com');
    // A header comes as latin1: a UTF-8 digit's bytes in a port can read as a no-break space (٨٠,
    // D9 A8 D9 A0) or a control (full-width ８, EF BC 98). Read back as UTF-8, each character is
    // shown as one U+FFFD, and it's a row's host.
    const latin1 = (text: string) => Buffer.from(text, 'utf8').toString('latin1');
    expect(at('/p', [['Host', `x.test:${latin1('\u0668\u0660')}`]])).toBe('x.test:\uFFFD\uFFFD');
    expect(at('/p', [['Host', `x.test:8${latin1('\u0660')}`]])).toBe('x.test:8\uFFFD');
    expect(at('/p', [['Host', `x.test:${latin1('\uff18')}`]])).toBe('x.test:\uFFFD');
    expect(at('http://x.test:abc\u00a0/p')).toBe('x.test:abc\uFFFD');
    // In a name, a space or a hidden character still means no host; in a port, an ASCII space too.
    expect(at('/p', [['Host', `x${latin1('\u0660')}.test:80`]])).toBeUndefined();
    expect(at('/p', [['Host', 'x\u00a0.test']])).toBeUndefined();
    expect(at('/p', [['Host', 'x.test:8 0']])).toBeUndefined();
    expect(at('http://x\u00ad.test:abc/p')).toBeUndefined();
    // A hidden character in a URL's port is shown as U+FFFD too: that URL's own host, and its path,
    // rather than the Host header's (as when the whole host was refused).
    expect(
      parseClientError(
        event({ method: 'GET', url: 'http://x.test:\u202e80/p', rawHeaders: [['Host', 'b.test']] }),
      ),
    ).toMatchObject({ host: 'x.test:\uFFFD80', path: '/p' });
    // After an IPv6 address's brackets: a hidden character in the port is U+FFFD; anything but a
    // port there is no host.
    expect(at('/p', [['Host', '[::1]:\u202e']])).toBe('[::1]:\uFFFD');
    expect(at('/p', [['Host', '[::1]\u00a0']])).toBeUndefined();
    expect(at('/p', [['Host', '[::1]\u202e:80']])).toBeUndefined();
    // An ASCII control in a URL's port (not cleaned, as a header is) still means no host.
    for (const url of ['http://x.test:a\u001bb/p', 'x.test:8\u001b[2J/p', 'http://x.test:8\u007f/p']) {
      expect(at(url), JSON.stringify(url)).toBeUndefined();
    }
    // After an IPv6 address's brackets, only a port.
    expect(at('/p', [['Host', '[::1]:8080']])).toBe('[::1]:8080');
    expect(at('/p', [['Host', '[a]g\u043e\u043egle.com']])).toBeUndefined();
    expect(at('/p', [['Host', '[a]google.com']])).toBeUndefined();
    // A name sent decomposed (e and a combining accent, as a Mac may) is the same name.
    expect(at('/p', [['Host', 'cafe\u0301.test']])).toBe('xn--caf-dma.test');
    // U+FFFD where a hidden character was is shown, with ASCII around it; with a name outside
    // ASCII it can't be made punycode, so there's no host.
    expect(at('/p', [['Host', 'goo\u00adgle.com']])).toBe('goo\uFFFDgle.com');
    expect(at('/p', [['Host', 'g\u043e\u00adgle.com']])).toBeUndefined();
  });

  it('checks each host it tries on its own, whatever came before', () => {
    // A host refused for a hidden character doesn't let a later one through, in the next event or
    // in this one: Mockttp's destination comes from the Host header as sent.
    const at = (hostname: string, url = '/p') =>
      invalidExchange(event({ method: 'GET', url, destination: { hostname, port: 80 } }), options);
    expect(at('aaaaaaaaaaaa\u202e')).toBeUndefined();
    expect(at('evil\u202emoc.elgoog')).toBeUndefined();
    expect(at('aaaaaaaaaaaa\u202e', 'http://bbbbbbbbbbbb\u202e:abc/')).toBeUndefined();
    expect(at('evil\u202emoc.elgoog')).toBeUndefined();
    // URLs with no headers (nothing cleaned between them): the second would read google.com.
    const url = (u: string) => invalidExchange(event({ method: 'GET', url: u }), options);
    expect(url('http://a.test/')?.summary.host).toBe('a.test');
    expect(url('http://aaaaaaaaaa\u00ad:abc/')).toBeUndefined();
    expect(url('http://goo\u00adgle.com/p')).toBeUndefined();
    // And one with nothing hidden is still a host.
    expect(at('a.test')?.summary.host).toBe('a.test:80');
  });

  it('keeps the destination only when its hostname could be a host', () => {
    const at = (hostname: string) =>
      invalidExchange(
        event({
          method: 'GET',
          url: '/p',
          rawHeaders: [['Host', 'h.test']],
          destination: { hostname, port: 80 },
        }),
        options,
      )!;
    expect(at('evil\u202emoc.elgoog').destination).toBeUndefined();
    expect(at('a b').destination).toBeUndefined();
    expect(at('a.test').destination).toEqual({ hostname: 'a.test', port: 80 });
  });

  it('keeps an HTTP version only when it is one, and says 1.1 otherwise', () => {
    const version = (httpVersion: unknown) =>
      invalidExchange(
        event({ method: 'GET', url: '/p', rawHeaders: [['Host', 'h.test']], httpVersion }),
        options,
      )!.summary.httpVersion;
    expect(version('1.0')).toBe('1.0');
    expect(version('1.1')).toBe('1.1');
    expect(version('2')).toBe('2.0');
    expect(version('2.0')).toBe('2.0');
    // Whatever followed "HTTP/" in the request line: text after a tab, a control, an override.
    expect(version('1.1\tevil\u0001')).toBe('1.1');
    expect(version('9\u202e9')).toBe('1.1');
    expect(version('1.1 ')).toBe('1.1');
    expect(version('10.1')).toBe('1.1');
    expect(version('')).toBe('1.1');
    expect(version(11)).toBe('1.1');
  });

  it('says headers after the first 16 KB of a request too large aren’t shown, however few are left', () => {
    const e = invalidExchange(
      event(
        {
          method: 'GET',
          url: 'http://a.test/p',
          rawHeaders: [
            ['Host', 'a.test'],
            ['X-Small', '1'],
          ],
        },
        {
          errorCode: 'HPE_HEADER_OVERFLOW',
          response: {
            statusCode: 431,
            statusMessage: 'Request Header Fields Too Large',
            rawHeaders: [['Connection', 'close']],
          } as ClientErrorEvent['response'],
        },
      ),
      options,
    )!;
    expect(e.summary.failure!.message).toMatch(
      /the most Wirescry accepts\. Headers after its first 16 KB aren't shown\.$/,
    );
    // Not said to be Wirescry's own cut: a long URL can leave every header there.
    expect(e.summary.failure!.message).not.toContain('Only the first 16 KB');
    expect(e.requestHeaders).toEqual([
      ['Host', 'a.test'],
      ['X-Small', '1'],
    ]);
    // Another error with the same few headers isn't said to be cut.
    const other = invalidExchange(
      event({
        method: 'GET',
        url: 'http://a.test/p',
        rawHeaders: [
          ['Host', 'a.test'],
          ['X-Small', '1'],
        ],
      }),
      options,
    )!;
    expect(other.summary.failure!.message).not.toContain('16 KB');
  });

  it('caps the path and the headers, and says the headers were cut', () => {
    const e = invalidExchange(
      event(
        {
          method: 'GET',
          url: `http://a.test/${'p'.repeat(10_000)}`,
          rawHeaders: [
            ['Host', 'a.test'],
            ['Cookie', 'c'.repeat(MAX_HEADER_BYTES)],
            ['After', '1'],
          ],
        },
        { errorCode: 'HPE_HEADER_OVERFLOW' },
      ),
      options,
    )!;
    expect(e.summary.path).toHaveLength(MAX_PATH);
    expect(e.requestHeaders).toEqual([['Host', 'a.test']]);
    // A head too large has one note, whether Wirescry's cap cut it or Node's reads did: here only
    // Host is shown, so "only the first 16 KB" would say more than is there.
    expect(e.summary.failure!.message).toMatch(
      /the most Wirescry accepts\. Headers after its first 16 KB aren't shown\.$/,
    );
    expect(e.summary.failure!.message).not.toContain('Only the first');
    expect(e.summary.failure!.detail).toBeUndefined();
    // Exactly at the limit is kept whole.
    const exact = invalidExchange(
      event({
        method: 'GET',
        url: 'http://a.test/',
        rawHeaders: [['Host', 'a'.repeat(MAX_HEADER_BYTES - 4)]],
      }),
      options,
    );
    expect(exact?.summary.failure!.message).not.toContain('Only the first 16 KB');
  });

  it('shows no status when the client got no answer, except the 400 Wirescry gives HTTP/2', () => {
    const aborted = invalidAnswer(
      event({ method: 'GET' }, { response: 'aborted', errorCode: 'HPE_INVALID_EOF_STATE' }),
    );
    expect(aborted.status).toBeUndefined();
    const h2 = invalidAnswer(
      event({ httpVersion: '2.0' }, { response: 'aborted', errorCode: 'PREPROCESSING_FAILED' }),
    );
    expect(h2.status).toBe(400);
    // Not for another HTTP/2 error (a bad preface gets no answer), nor PREPROCESSING_FAILED over HTTP/1.
    expect(
      invalidAnswer(event({ httpVersion: '2' }, { response: 'aborted', errorCode: 'ERR_HTTP2_ERROR' }))
        .status,
    ).toBeUndefined();
    expect(
      invalidAnswer(event({}, { response: 'aborted', errorCode: 'PREPROCESSING_FAILED' })).status,
    ).toBeUndefined();
    const e = invalidExchange(
      event({ method: 'GET', url: 'http://a.test/' }, { response: 'aborted' }),
      options,
    )!;
    expect(e.summary.status).toBeUndefined();
    expect(e.summary.responseSize).toBeUndefined();
    expect(e.responseHeaders).toBeUndefined();
  });

  it("uses the patch's reason when there is one, and works without it", () => {
    const withReason = invalidAnswer(
      event({}, { errorCode: 'PREPROCESSING_FAILED', errorMessage: 'Invalid port: abc' }),
    );
    expect(withReason.failure.message).toContain('(Invalid port: abc)');
    expect(invalidAnswer(event({}, { errorCode: 'PREPROCESSING_FAILED' })).failure.message).toMatch(
      /its destination isn't valid\.$/,
    );
  });
});

describe('an invalid request elsewhere in Wirescry', () => {
  const invalid = invalidExchange(
    event({
      method: 'GET',
      url: 'http://a.test/x',
      rawHeaders: [['Host', 'a.test']],
      remoteIpAddress: '127.0.0.1',
    }),
    options,
  )!;

  it('keeps its kind through HAR export and import', async () => {
    const entry = harEntry({ detail: invalid, requestBody: null, responseBody: null });
    const parsed = await parseHar(JSON.stringify({ log: { version: '1.2', entries: [entry] } }), 10);
    expect(parsed.skipped).toBe(0);
    expect(parsed.exchanges[0]!.summary.failure).toEqual(invalid.summary.failure);
    expect(parsed.exchanges[0]!.summary.status).toBe(400);
  });

  it('is skipped on import when its host is no valid URL host, as other such entries are', async () => {
    const badHost = invalidExchange(
      event(
        { method: 'GET', url: '/p', rawHeaders: [['Host', 'example.com:abc']] },
        { errorCode: 'PREPROCESSING_FAILED' },
      ),
      options,
    )!;
    const entry = harEntry({ detail: badHost, requestBody: null, responseBody: null });
    const parsed = await parseHar(JSON.stringify({ log: { version: '1.2', entries: [entry] } }), 10);
    expect(parsed.exchanges).toHaveLength(0);
    expect(parsed.skipped).toBe(1);
  });

  it('is found by failure=invalid, and only it', () => {
    const rows: ExchangeSummary[] = [
      invalid.summary,
      { ...invalid.summary, id: 'tls', failure: describeFailure('ERR_TLS_CERT_ALTNAME_INVALID', 'a.test') },
      { ...invalid.summary, id: 'upstream', failure: describeFailure('HPE_INVALID_CONSTANT', 'a.test') },
      { ...invalid.summary, id: 'ok', failure: undefined },
    ];
    const ids = (q: string) => {
      const query = compileQuery(q);
      return rows.filter((r) => query.matches(r)).map((r) => r.id);
    };
    expect(ids('failure=invalid')).toEqual(['e1']);
    expect(ids('-failure=invalid')).toEqual(['tls', 'upstream', 'ok']);
    expect(ids('failure=HPE_INVALID_HEADER_TOKEN')).toEqual(['e1']);
  });

  it("can't be asked of its server: it never reached one", () => {
    expect(upstreamTargetOf(invalid, [])).toEqual({ refused: "It didn't reach a server." });
  });

  it("takes the path from the URL Mockttp gives, as sent, and / for a target that isn't a path", () => {
    const at = (url: unknown, host = 'a.test:abc') =>
      parseClientError(event({ method: 'GET', url, path: '/from-path', rawHeaders: [['Host', host]] }));
    // Mockttp now gives the target as sent when the Host's port can't be read.
    expect(at('/p?q=1')).toMatchObject({ host: 'a.test:abc', path: '/p?q=1' });
    expect(at('/a\u202eb')?.path).toBe('/a\uFFFDb');
    // The URL wins over Mockttp's path.
    expect(at('/from-url')?.path).toBe('/from-url');
    // A target that isn't a path: /, never the text.
    for (const target of ['evil.test:443', '*', 'ftp://x/y', 'no-slash', 42, undefined]) {
      expect(at(target)?.path).toBe('/');
    }
  });

  it('shows path / for a URL whose own host is refused, unless Mockttp built it from the Host header', () => {
    // Mockttp's own guess at the refused request, as the proxy gets it (the installed, patched copy).
    const require = createRequire(import.meta.url);
    const packageDir = path.dirname(path.dirname(require.resolve('mockttp')));
    const { LastHopEncrypted } = require(path.join(packageDir, 'dist/util/socket-extensions.js')) as {
      LastHopEncrypted: symbol;
    };
    const { tryToParseHttpRequest } = require(path.join(packageDir, 'dist/util/request-utils.js')) as {
      tryToParseHttpRequest(input: Buffer, socket: object): Record<string, unknown>;
    };
    const sent = (target: string, host: string | undefined, socket: object = {}) =>
      parseClientError({
        request: tryToParseHttpRequest(
          Buffer.from(
            `GET ${target} HTTP/1.1\r\n${host === undefined ? '' : `Host: ${host}\r\n`}Bad Header: x\r\n\r\n`,
          ),
          socket,
        ),
      } as never);

    // Sent with a path, and a Host that can't be shown as sent: Mockttp builds the URL from it, its
    // own way (no default port, no leading zeros, brackets for IPv6). The path is kept.
    for (const host of [
      'x\u00ad.test',
      'x\u00ad.test:80',
      'x\u00ad.test:0080',
      'x\u00ad.test:08080',
      'x\u00ad.test:8080',
      'x\u00ad.test:',
      'X\u00ad.TEST',
    ]) {
      expect(sent('/secret?q=1', host), host).toMatchObject({ path: '/secret?q=1' });
    }
    expect(sent('/secret', 'x\u00ad.test:8080')?.host).toBe('x\uFFFD.test:8080');
    // Over TLS, without its default port 443.
    const tls = { [LastHopEncrypted]: true };
    expect(sent('/secret', 'x\u00ad.test:443', tls)).toMatchObject({ protocol: 'https', path: '/secret' });
    expect(sent('/secret', 'x\u00ad.test:80', tls)).toMatchObject({ protocol: 'https', path: '/secret' });
    // An IPv6 address with a zone, which Mockttp puts in brackets.
    expect(sent('/secret', 'fe80::1%eth0')).toMatchObject({ host: 'fe80::1%eth0', path: '/secret' });
    // A target without its slash, which Mockttp adds.
    expect(sent('secret', 'x\u00ad.test')?.path).toBe('/secret');

    // A Host with a character that ends a URL's host: Mockttp joins it into the URL as it is, which
    // would read as another host and a path never sent (x.test, /evil/secret). No host to show.
    for (const host of [
      'x.test\\evil',
      'x\u00ad.test\\evil',
      'x.test\\evil:8080',
      'x.test/evil',
      'u@x.test',
      'x.test?q',
      'x.test#f',
    ]) {
      expect(sent('/secret', host), host).toBeUndefined();
    }
    // Nor as the Host of a URL whose own host is refused.
    expect(sent('http://%67oogle.com/secret', 'x.test\\evil')).toBeUndefined();
    // An ordinary Host, in any case: as before.
    expect(sent('/secret', 'A.TEST:8080')).toMatchObject({ host: 'a.test:8080', path: '/secret' });
    // A URL the client sent with a backslash is read as a browser reads it: the backslash ends the host.
    expect(sent('http://a\\b.test/secret', 'h.test')).toMatchObject({ host: 'a', path: '/b.test/secret' });
    // Inside a tunnel, the URL is built from the tunnel's host, whatever the Host says.
    expect(sent('/secret', 'x.test\\evil', { servername: 'tun.test' })).toMatchObject({
      host: 'tun.test',
      path: '/secret',
    });
    // Hosts Mockttp writes its own way (a bracket it doesn't close, or that is followed by more,
    // gains :80): the URL still starts with the Host as sent, so it says nothing either.
    for (const host of [
      '[::1]@evil.test',
      '[::1]\\evil',
      '[::1]/evil',
      '[::1]?q',
      '[x.test]\\evil',
      '[::1\\evil',
    ]) {
      expect(sent('/secret', host), host).toBeUndefined();
    }
    // A URL the client sent, with such a Host: the URL's own host and path, as before.
    expect(sent('http://a.test/secret', 'x.test\\evil')).toMatchObject({ host: 'a.test', path: '/secret' });
    expect(sent('http://a.test/secret', 'u@x.test')).toMatchObject({ host: 'a.test', path: '/secret' });
    expect(sent('http://a.test/secret', '')).toMatchObject({ host: 'a.test', path: '/secret' });
    expect(sent('http://u@a.test/secret', '')).toMatchObject({ host: 'a.test', path: '/secret' });
    // Inside a tunnel whose host has one of those characters (CONNECT answered 200), with no Host
    // header: no host to show. Mockttp writes some of them its own way ("[::1]@evil.test:80:80").
    for (const servername of [
      'tun.test/evil:80',
      'tun.test?q:80',
      'tun.test\\evil',
      '[::1]@evil.test:80',
      '[::1]/evil:80',
      ':80',
    ]) {
      expect(sent('/secret', undefined, { servername }), servername).toBeUndefined();
    }
    // With a Host header there: its host, and the path as sent.
    expect(sent('/secret', 'x.test', { servername: '[::1]@evil.test:80' })).toMatchObject({
      host: 'x.test',
      path: '/secret',
    });
    // A URL the client sent is read as sent, whatever the Host header: Mockttp didn't build it.
    expect(sent('http://u@a.test/secret', 'u@a.test')).toMatchObject({ host: 'a.test', path: '/secret' });
    expect(sent('http://u@a.test?q', 'u@a.test')).toMatchObject({ host: 'a.test', path: '/?q' });
    // A URL that doesn't end with the path sent isn't one Mockttp built from a host it knows: no
    // host from it.
    expect(
      parseClientError({ request: { method: 'GET', url: 'http://a.test/other', path: '/secret' } } as never),
    ).toBeUndefined();
    expect(
      parseClientError({ request: { method: 'GET', url: 'http://a.test/secret', path: '/secret' } } as never),
    ).toMatchObject({ host: 'a.test', path: '/secret' });
    // A URL with a backslash and then an "@" in its authority: a browser reads the host before the
    // backslash ("user"), another parser the one after the "@". No host from it, so no user name or
    // password shows as one: the Host header's host, and path /.
    for (const target of [
      'http://user:pw\\@a.test:abc/x',
      'http://user:pw\\@a.test/x',
      'http://user\\@a.test/x',
      'https://user:pw\\@a.test/x',
      'HTTP://u\\@a.test/x',
      'http://a.test\\x@b.test/y',
      'http://a.test\\\\x@b.test/y',
      // Extra slashes or backslashes before the host, which a browser skips.
      'http:///user:12345\\@a.test/x',
      'http:////user:12345\\@a.test/x',
      'http://\\/user:12345\\@a.test/x',
      'http://\\\\/user\\@a.test/x',
      'http:///user\\@a.test/x',
    ]) {
      expect(sent(target, 'h.test'), target).toMatchObject({ host: 'h.test', path: '/' });
      expect(sent(target, undefined), target).toBeUndefined();
    }
    // In a tunnel, with no Host header: the tunnel's host, which Mockttp takes before the URL's. One
    // named as the browser reads the URL's host can't be told from it: no row.
    expect(sent('http://user\\@a.test/x', undefined, { servername: 'tun.test' })).toMatchObject({
      host: 'tun.test:80',
      path: '/',
    });
    expect(sent('http://user:pw\\@a.test/x', undefined, { servername: 'tun.test' })).toMatchObject({
      host: 'tun.test:80',
      path: '/',
    });
    expect(sent('http://USER\\@a.test/x', undefined, { servername: 'user' })).toBeUndefined();
    // User details before the host a browser reads, too: Mockttp's destination is the host after them.
    expect(sent('http://u@user\\@a.test/x', undefined)).toBeUndefined();
    expect(sent('http://u:p@user:pw\\@a.test/x', undefined)).toBeUndefined();
    // Read with its port, or as an IPv6 address, which Mockttp gives without brackets.
    expect(sent('http://user:8080\\@a.test/x', undefined)).toBeUndefined();
    expect(sent('http://[::1]\\@a.test/x', undefined)).toBeUndefined();
    expect(sent('http://USER\\@a.test/x', undefined)).toBeUndefined();
    expect(sent('http://[::1]:8080\\@a.test/x', undefined)).toBeUndefined();
    // A tunnel's host that only starts as the URL's does is another host.
    expect(sent('http://user\\@a.test/x', undefined, { servername: 'use' })).toMatchObject({
      host: 'use:80',
      path: '/',
    });
    expect(sent('http://user.test\\@a.test/x', undefined, { servername: 'user' })).toMatchObject({
      host: 'user:80',
      path: '/',
    });
    // Both read the same host: an "@" only after the authority, none, one before the backslash, or
    // backslashes right after the "//", which a browser skips.
    expect(sent('http://a.test\\x/y@z', 'h.test')).toMatchObject({ host: 'a.test', path: '/x/y@z' });
    expect(sent('http://a.test\\x?y@z', 'h.test')).toMatchObject({ host: 'a.test', path: '/x?y@z' });
    expect(sent('http://a.test\\x#y@z', 'h.test')).toMatchObject({ host: 'a.test', path: '/x' });
    expect(sent('http://a.test:abc\\x/y', 'h.test')).toMatchObject({ host: 'a.test:abc', path: '/x/y' });
    expect(sent('http://u@a.test\\b/x', 'h.test')).toMatchObject({ host: 'a.test', path: '/b/x' });
    expect(sent('http://\\user:pw@a.test/x', 'h.test')).toMatchObject({ host: 'a.test', path: '/x' });
    expect(sent('http://\\\\user:pw@a.test/x', 'h.test')).toMatchObject({ host: 'a.test', path: '/x' });
    expect(sent('http://u:p@a.test:abc/x', 'h.test')).toMatchObject({ host: 'a.test:abc', path: '/x' });
    // A target that is neither a path nor an http(s) URL, which Node refuses: shown as a path, without
    // its user name and password, as in the reason. The rest as sent.
    const userInfo: [string, string][] = [
      ['http:/user:pw@a.test/x', '/http:/a.test/x'],
      ['http:user:pw@a.test/x', '/a.test/x'],
      ['user:pw@a.test/x', '/a.test/x'],
      ['ftp:\\\\user:pw@a.test/x', '/ftp://a.test/x'],
      ['http:\\\\user:pw@a.test/x', '/http://a.test/x'],
      ['http:/\\user:pw@a.test/x', '/http://a.test/x'],
      ['\\\\user:pw@a.test/x', '/a.test/x'],
      ['u@a.test?q', '/a.test?q'],
      ['user:pw@a.test', '/a.test'],
      ['user:pw@', '/'],
      ['u:p@ss@a.test/x', '/a.test/x'],
    ];
    for (const [target, path] of userInfo) {
      expect(sent(target, 'h.test'), target).toMatchObject({ host: 'h.test', path });
    }
    // Taking them out can leave a URL (`x@http://evil.test/secret`): never read as one. Mockttp keeps
    // such a target, with "://" in it, as its URL, which isn't one: the Host header's host and path /,
    // as before; with no Host, no row.
    for (const target of [
      'x@http://evil.test/secret',
      'sekrit:hunter2@http://evil.test/secret',
      'x@HTTPS://evil.test/secret',
      'x@y@http://evil.test/secret',
      'x@http:///evil.test/secret',
    ]) {
      expect(sent(target, 'h.test'), target).toMatchObject({ host: 'h.test', path: '/' });
      expect(sent(target, undefined), target).toBeUndefined();
      expect(JSON.stringify(sent(target, undefined, { servername: 'tun.test' })), target).not.toContain(
        'evil',
      );
    }
    // Or a path: still on the tunnel's host, with the path as sent less them.
    expect(sent('x@/secret', 'h.test', { servername: 'tun.test' })).toMatchObject({
      host: 'tun.test',
      path: '//secret',
    });
    expect(sent('x@/secret', 'h.test')).toMatchObject({ host: 'h.test', path: '//secret' });
    // Joined to a tunnel's host that can't be read, with a Host header to show: the path as sent, less them.
    expect(sent('user:pw@a.test/x', 'x.test', { servername: 'tun.test?q:80' })).toMatchObject({
      host: 'x.test',
      path: '/a.test/x',
    });
    // A fragment, never part of a path, with an "@" in it: as before.
    expect(sent('a.test#x@y', 'h.test')).toMatchObject({ host: 'h.test', path: '/a.test' });
    // In a tunnel (whose host comes before the Host header's), and with a Host that can't be read
    // (no row): the same.
    expect(sent('user:pw@a.test/x', undefined, { servername: 'tun.test' })).toMatchObject({
      host: 'tun.test',
      path: '/a.test/x',
    });
    expect(sent('user:pw@a.test/x', 'x.test\\evil')).toBeUndefined();
    expect(sent('user:pw@a.test/x', 'x.test\\evil', { servername: 'tun.test' })).toMatchObject({
      host: 'tun.test',
      path: '/a.test/x',
    });
    // Kept as sent: an "@" only after the authority, and targets with none.
    for (const target of ['a.test/x@y', 'a.test?u=x@y', 'secret', '*', 'http:/a.test/x']) {
      expect(sent(target, 'h.test'), target).toMatchObject({ host: 'h.test', path: `/${target}` });
    }
    // An empty target (two spaces in the request line): Mockttp builds the URL from the host alone.
    expect(sent('', 'x.test\\evil')).toBeUndefined();
    expect(sent('', '[::1]@evil.test')).toBeUndefined();
    expect(sent('', undefined, { servername: 'tun.test?q:80' })).toBeUndefined();
    expect(sent('', 'x.test')).toMatchObject({ host: 'x.test', path: '/' });
    // A target without its slash, with a host that can't be read: the path as Mockttp gives it.
    expect(sent('secret', 'x.test', { servername: 'tun.test?q:80' })).toMatchObject({
      host: 'x.test',
      path: '/secret',
    });
    // Empty brackets are no host.
    expect(sent('/secret', '[]')).toBeUndefined();
    // A Host with no name: Mockttp's URL (http:///secret) would read as host secret.
    expect(sent('/secret', ':80')).toBeUndefined();
    expect(sent('/secret', '')).toBeUndefined();
    // A tunnel whose host has a slash: Mockttp's URL reads as a path never sent. The Host header's
    // host, with the path as sent; with no Host header, no host to show.
    const odd = { servername: 'tun.test/evil:80' };
    expect(sent('/secret', 'x.test', odd)).toMatchObject({ host: 'x.test', path: '/secret' });
    expect(sent('/secret', undefined, odd)).toBeUndefined();
    // With no Host header, Mockttp takes its destination from a URL the client sent: that URL is
    // read as sent, user details and all, in a tunnel or not.
    expect(sent('http://u@a.test/secret', undefined)).toMatchObject({ host: 'a.test', path: '/secret' });
    expect(sent('http://u@a.test/secret', undefined, { servername: 'tun.test' })).toMatchObject({
      host: 'a.test',
      path: '/secret',
    });
    expect(sent('http://a.test?q', undefined)).toMatchObject({ host: 'a.test', path: '/?q' });
    expect(sent('http://a\\b.test/secret', undefined)).toMatchObject({ host: 'a', path: '/b.test/secret' });
    // A tunnel with no Host header: its host and the path as sent.
    expect(sent('/secret', undefined, { servername: 'tun.test' })).toMatchObject({
      host: 'tun.test',
      path: '/secret',
    });

    // An absolute URL whose own host is refused, with a Host naming another: that host, path /.
    for (const target of [
      'http://%67oogle.com/secret',
      // A Cyrillic look-alike as it arrives: its UTF-8 bytes read one byte to a character.
      'http://g\u00d0\u00be\u00d0\u00begle.com/secret',
      `http://${'a'.repeat(300)}.test/secret`,
    ]) {
      expect(sent(target, 'other.test:8080'), target).toMatchObject({ host: 'other.test:8080', path: '/' });
      expect(sent(target, 'other.test:abc'), target).toMatchObject({ host: 'other.test:abc', path: '/' });
      expect(sent(target, 'other.test:80'), target).toMatchObject({ host: 'other.test:80', path: '/' });
    }
    // Even with a Host the same as the URL's host: Mockttp didn't build that URL, the client sent it.
    expect(sent('http://%67oogle.com/secret', '%67oogle.com')).toBeUndefined();
    // A URL whose host is usable keeps its path, whatever the Host header says.
    expect(sent('http://real.test/secret', 'other.test:abc')).toMatchObject({
      host: 'real.test',
      path: '/secret',
    });

    // Inside a tunnel: Mockttp's destination is the tunnel's, not the Host header's. A URL it built
    // from that destination, with a Host that can be shown: the Host's host and the path, as sent.
    const tunnel = { servername: 'tun\u00ad.test' };
    expect(sent('/secret', 'h.test', tunnel)).toMatchObject({ host: 'h.test', path: '/secret' });
    // An absolute URL whose host is refused, inside a tunnel to another: the path is /.
    const shown = sent('https://%67oogle.com/secret', '%67oogle.com', { servername: 'other.test' });
    expect(shown).toMatchObject({ host: 'other.test:80', path: '/' });

    // No host in the URL, and no Host header to build one from: no host to show the path on.
    expect(sent('http:///secret:abc', undefined)).toBeUndefined();
    expect(sent('http:///secret:abc', '')).toBeUndefined();
    expect(sent('http:///secret:abc', 'h.test')).toMatchObject({ host: 'h.test', path: '/' });
    // Two Host headers: Mockttp builds the URL from neither, and the path sent is kept.
    const twice = parseClientError({
      request: tryToParseHttpRequest(
        Buffer.from(
          'GET /secret HTTP/1.1\r\nHost: x\u00ad.test\r\nHost: other.test\r\nBad Header: x\r\n\r\n',
        ),
        {},
      ),
    } as never);
    expect(twice).toMatchObject({ path: '/secret' });
  });

  it('shows no host whose port Mockttp read as another, and keeps the ones it read right', () => {
    // Mockttp's own guess at the refused request, as the proxy gets it (the installed, patched copy).
    const require = createRequire(import.meta.url);
    const packageDir = path.dirname(path.dirname(require.resolve('mockttp')));
    const { LastHopEncrypted } = require(path.join(packageDir, 'dist/util/socket-extensions.js')) as {
      LastHopEncrypted: symbol;
    };
    const { tryToParseHttpRequest } = require(path.join(packageDir, 'dist/util/request-utils.js')) as {
      tryToParseHttpRequest(input: Buffer, socket: object): Record<string, unknown>;
    };
    const guess = (target: string, host: string, socket: object = {}) =>
      tryToParseHttpRequest(
        Buffer.from(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nBad Header: x\r\n\r\n`),
        socket,
      );
    const sent = (target: string, host: string, socket: object = {}) =>
      parseClientError({ request: guess(target, host, socket) } as never);
    const detail = (target: string, host: string, socket: object = {}) =>
      invalidExchange(event({ ...guess(target, host, socket), id: 'id-1' }), options);

    // Mockttp reads a port up to its first character that isn't a digit: x.test:8e1 is x.test:8.
    // The Host as sent is shown, as a port that isn't a number is, with the path.
    for (const host of ['x.test:8e1', 'x.test:8080x', 'x.test:+80', 'x.test:80.5', 'X.Test:8e1']) {
      expect(sent('/secret?q=1', host), host).toMatchObject({ host, path: '/secret?q=1' });
      expect(detail('/secret', host)?.destination, host).toBeUndefined();
    }
    // Mockttp no longer reads it as x.test, port 8 (Wirescry's patch "ports are digits"): no destination.
    expect(guess('/secret', 'x.test:8e1').destination).toBeUndefined();
    // The default port read from "80x": the URL Mockttp built has no port, and read as x.test.
    expect(sent('/secret', 'x.test:80x')).toMatchObject({ host: 'x.test:80x', path: '/secret' });
    // In brackets, an IPv6 address.
    expect(sent('/secret', '[::1]:80x')).toMatchObject({ host: '[::1]:80x', path: '/secret' });
    // Over TLS, the default port 443 read from "443x".
    expect(sent('/secret', 'x.test:443x', { [LastHopEncrypted]: true })).toMatchObject({
      protocol: 'https',
      host: 'x.test:443x',
      path: '/secret',
    });
    // A port with a character that ends a host: no host to show, so no row, rather than x.test.
    for (const host of ['x.test:80\\evil', 'x.test:8080\\evil', 'x.test:80 evil']) {
      expect(guess('/secret', host).destination, host).toBeUndefined();
      expect(sent('/secret', host), host).toBeUndefined();
      expect(detail('/secret', host), host).toBeUndefined();
    }

    // Read right: as before, with the destination.
    expect(sent('/secret', 'x.test:8080')).toMatchObject({ host: 'x.test:8080', path: '/secret' });
    expect(detail('/secret', 'x.test:8080')?.destination).toEqual({ hostname: 'x.test', port: 8080 });
    expect(sent('/secret', 'x.test')).toMatchObject({ host: 'x.test', path: '/secret' });
    expect(detail('/secret', 'x.test')?.destination).toEqual({ hostname: 'x.test', port: 80 });
    expect(sent('/secret', 'x.test:0080')).toMatchObject({ host: 'x.test', path: '/secret' });
    expect(sent('/secret', '[::1]:8080')).toMatchObject({ host: '[::1]:8080', path: '/secret' });
    expect(detail('/secret', '[::1]:8080')?.destination).toEqual({ hostname: '::1', port: 8080 });
    expect(sent('/secret', '::1')).toMatchObject({ path: '/secret' });
    // Not a number at all: Mockttp has no destination, as before.
    expect(sent('/secret', 'x.test:abc')).toMatchObject({ host: 'x.test:abc', path: '/secret' });
    // An empty port: the default, read right.
    expect(sent('/secret', 'x.test:')).toMatchObject({ path: '/secret' });
    // Inside a tunnel, the tunnel's host, whatever the Host's port says.
    expect(sent('/secret', 'x.test:8e1', { servername: 'tun.test' })).toMatchObject({
      host: 'tun.test',
      path: '/secret',
    });
    expect(detail('/secret', 'x.test:8e1', { servername: 'tun.test' })?.destination).toEqual({
      hostname: 'tun.test',
      port: 80,
    });
    // A Host after more headers than a row keeps (16 KB): still checked, from the headers as sent.
    const long = tryToParseHttpRequest(
      Buffer.from(
        `GET /secret HTTP/1.1\r\nX-Big: ${'b'.repeat(17_000)}\r\nHost: x.test:8e1\r\nBad Header: x\r\n\r\n`,
      ),
      {},
    );
    expect(long.destination).toBeUndefined();
    // The Host is past what's kept, so there's no host to show: no row, rather than x.test:8.
    expect(parseClientError({ request: long } as never)).toBeUndefined();
    // The same Host sooner is shown as sent.
    const sooner = tryToParseHttpRequest(
      Buffer.from(
        `GET /secret HTTP/1.1\r\nHost: x.test:8e1\r\nX-Big: ${'b'.repeat(17_000)}\r\nBad Header: x\r\n\r\n`,
      ),
      {},
    );
    expect(parseClientError({ request: sooner } as never)).toMatchObject({
      host: 'x.test:8e1',
      path: '/secret',
    });
    // A tunnel to the port Mockttp would read, on another host; and to the same host on another port.
    expect(sent('/secret', 'x.test:8e1', { servername: 'tun.test:8' })).toMatchObject({
      host: 'tun.test:8',
      path: '/secret',
    });
    expect(sent('/secret', 'x.test:8e1', { servername: 'x.test' })).toMatchObject({
      host: 'x.test',
      path: '/secret',
    });
    // An absolute URL keeps its own host, whatever the Host's port says.
    expect(sent('http://real.test/secret', 'x.test:8e1')).toMatchObject({
      host: 'real.test',
      path: '/secret',
    });
  });
});
