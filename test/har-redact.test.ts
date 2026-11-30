import { describe, expect, it } from 'vitest';
import { harEntry, type HarEntryMeta, type HarExportItem } from '../src/backend/har';
import { collectKnown, knownPart, redactHarEntry, type EntryMeta } from '../src/backend/har-redact';
import type { BodyContent, ExchangeDetail } from '../src/shared/api';
import { KnownValues } from '../src/shared/redact-body';

// Fake tokens, built at run time so the file itself holds nothing a secret scanner flags.
const BEARER = 'mK7vQ2xZ' + '9pLw4RtY8nB3';
const PASSWORD = 'hunter2' + 'Correct9Horse';
const API_KEY = 'ak_' + 'Zx8Wv6Ut4Sr2Qp0';
const OTHER = 'Q2xA9fK3' + 'mZ7pL1sW8eR4tY6u';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const NO_META: EntryMeta = { cut: { request: false, response: false }, base64Frames: [], cutFrames: [] };

const detail = (overrides: Partial<ExchangeDetail> = {}): ExchangeDetail => ({
  summary: {
    id: 'a',
    method: 'GET',
    protocol: 'https',
    httpVersion: '1.1',
    host: 'example.com',
    path: '/',
    url: 'https://example.com/',
    startedAt: 0,
    status: 200,
  },
  requestHeaders: [],
  responseHeaders: [],
  timing: { startTimestamp: 0 },
  ...overrides,
});

const body = (bytes: string | Buffer, extra: Partial<BodyContent> = {}): BodyContent => {
  const buffer = typeof bytes === 'string' ? Buffer.from(bytes) : bytes;
  return { base64: buffer.toString('base64'), size: buffer.length, truncated: false, ...extra };
};

/** harEntry's entry and meta, then redacted, with a header's bearer token known beforehand. */
function redact(item: HarExportItem, known = new KnownValues()) {
  const meta: HarEntryMeta = { cut: { request: false, response: false }, base64Frames: [], cutFrames: [] };
  const entry = harEntry(item, meta);
  collectKnown(knownPart(entry), known);
  const result = redactHarEntry(entry, meta, known);
  // Always something JSON can write and read back the same.
  expect(JSON.parse(JSON.stringify(result.entry))).toEqual(result.entry);
  return { ...result, entry: result.entry as Json, input: entry as Json };
}

/** Every string anywhere in a value, with its path. */
function leaves(value: unknown, at = ''): Array<[string, string]> {
  if (typeof value === 'string') return [[at, value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => leaves(v, `${at}[${i}]`));
  if (typeof value === 'object' && value !== null)
    return Object.entries(value).flatMap(([k, v]) => leaves(v, at ? `${at}.${k}` : k));
  return [];
}

describe('redactHarEntry', () => {
  it('redacts the URL, and rebuilds the query string and redirect from the redacted values', () => {
    const url = `https://example.com/cb?api_key=${API_KEY}&page=2`;
    const { entry, values } = redact({
      detail: detail({
        summary: { ...detail().summary, url, status: 302 },
        responseHeaders: [['location', `https://example.com/next?token=${OTHER}`]],
      }),
      requestBody: null,
      responseBody: null,
    });
    expect(entry.request.url).toBe('https://example.com/cb?api_key=[redacted]&page=2');
    expect(entry.request.queryString).toEqual([
      { name: 'api_key', value: '[redacted]' },
      { name: 'page', value: '2' },
    ]);
    expect(entry.response.redirectURL).toBe('https://example.com/next?token=[redacted]');
    expect(entry.response.headers).toEqual([
      { name: 'location', value: 'https://example.com/next?token=[redacted]' },
    ]);
    expect(values).toBe(2);
    expect(entry._wirescryRedactions).toEqual([
      { in: 'request.url', name: 'api_key', count: 1 },
      { in: 'response.headers', name: 'token', count: 1 },
    ]);
    expect(JSON.stringify(entry)).not.toContain(API_KEY);
    expect(JSON.stringify(entry)).not.toContain(OTHER);
  });

  it('leaves an entry without secrets as it was, with no records', () => {
    const item: HarExportItem = {
      detail: detail({
        summary: { ...detail().summary, url: 'https://example.com/a?page=2' },
        requestHeaders: [
          ['accept', 'application/json'],
          ['content-type', 'application/json'],
        ],
        responseHeaders: [
          ['content-type', 'application/json'],
          ['content-length', '13'],
        ],
        requestBody: { size: 9, stored: 9 },
        responseBody: { size: 13, stored: 13 },
      }),
      requestBody: body('{"page":2}'),
      responseBody: body('{"items":[1]}'),
    };
    const { entry, input, values, notScanned, leftOut } = redact(item);
    expect([values, notScanned, leftOut]).toEqual([0, 0, 0]);
    expect(entry._wirescryRedactions).toBeUndefined();
    expect(entry).toEqual(input);
  });

  it('redacts headers and trailers on both sides, by name', () => {
    const { entry, values } = redact({
      detail: detail({
        requestHeaders: [
          ['authorization', `Bearer ${BEARER}`],
          ['cookie', `session=${OTHER}; theme=dark`],
          ['x-request-id', 'abc'],
        ],
        responseHeaders: [['set-cookie', `sid=${OTHER}; Path=/; HttpOnly`]],
        requestTrailers: [['x-api-key', API_KEY]],
        responseTrailers: [['grpc-status', '0']],
      }),
      requestBody: null,
      responseBody: null,
    });
    expect(entry.request.headers).toEqual([
      { name: 'authorization', value: 'Bearer [redacted]' },
      // Every cookie's value: their names don't say which are secret.
      { name: 'cookie', value: 'session=[redacted]; theme=[redacted]' },
      { name: 'x-request-id', value: 'abc' },
    ]);
    expect(entry.request._trailers).toEqual([{ name: 'x-api-key', value: '[redacted]' }]);
    expect(entry.response._trailers).toEqual([{ name: 'grpc-status', value: '0' }]);
    expect(entry.response.headers[0].value).toMatch(/^sid=\[redacted\]; Path=\/; HttpOnly$/);
    expect(values).toBe(5);
    const text = JSON.stringify(entry);
    for (const secret of [BEARER, OTHER, API_KEY]) expect(text).not.toContain(secret);
  });

  it('redacts a form body, its params rebuilt from the redacted text, and takes the type from the redacted header', () => {
    const form = `user=ada&password=${PASSWORD}&remember=1`;
    const { entry, values } = redact({
      detail: detail({
        summary: { ...detail().summary, method: 'POST' },
        requestHeaders: [['content-type', 'application/x-www-form-urlencoded']],
        requestBody: { size: form.length, stored: form.length },
      }),
      requestBody: body(form),
      responseBody: null,
    });
    expect(entry.request.postData).toEqual({
      mimeType: 'application/x-www-form-urlencoded',
      text: 'user=ada&password=[redacted]&remember=1',
      params: [
        { name: 'user', value: 'ada' },
        { name: 'password', value: '[redacted]' },
        { name: 'remember', value: '1' },
      ],
    });
    expect(values).toBe(1);
    // The sizes stay as captured.
    expect(entry.request.bodySize).toBe(form.length);
  });

  it('finds a value from a header in a body, by value alone', () => {
    const page = `<p>Your token is ${BEARER}</p>`;
    const { entry } = redact({
      detail: detail({
        requestHeaders: [['authorization', `Bearer ${BEARER}`]],
        responseHeaders: [['content-type', 'text/html']],
        responseBody: { size: page.length, stored: page.length },
      }),
      requestBody: null,
      responseBody: body(page),
    });
    expect(entry.response.content.text).toBe('<p>Your token is [redacted]</p>');
    expect(entry.response.content.size).toBe(page.length);
    expect(entry._wirescryRedactions).toContainEqual(expect.objectContaining({ in: 'response.content' }));
  });

  it('redacts a JSON body, and records where and what, never the value', () => {
    const json = JSON.stringify({ access_token: OTHER, refresh_token: API_KEY, user: 'ada' });
    const { entry, values } = redact({
      detail: detail({
        responseHeaders: [['content-type', 'application/json']],
        responseBody: { size: json.length, stored: json.length },
      }),
      requestBody: null,
      responseBody: body(json),
    });
    expect(JSON.parse(entry.response.content.text)).toEqual({
      access_token: '[redacted]',
      refresh_token: '[redacted]',
      user: 'ada',
    });
    expect(values).toBe(2);
    const records = entry._wirescryRedactions as Json[];
    expect(records.every((r) => r.in === 'response.content')).toBe(true);
    expect(JSON.stringify(records)).not.toContain(OTHER);
  });

  it('redacts a body cut short, to its end under a secret name', () => {
    const json = `{"user":"ada","password":"${PASSWORD}`;
    const { entry } = redact({
      detail: detail({
        responseHeaders: [['content-type', 'application/json']],
        responseBody: { size: 1000, stored: json.length },
      }),
      requestBody: null,
      responseBody: body(json, { size: 1000, truncated: true }),
    });
    expect(entry.response.content.text).toBe('{"user":"ada","password":"[redacted]');
    expect(entry.comment).toMatch(/only part of the response body/);
  });

  it('a cut body read as whole would keep its secret: the cut flag is what finds it', () => {
    const json = `{"user":"ada","password":"${PASSWORD}`;
    const item: HarExportItem = {
      detail: detail({
        responseHeaders: [['content-type', 'application/json']],
        responseBody: { size: 1000, stored: json.length },
      }),
      requestBody: null,
      responseBody: body(json, { size: 1000, truncated: true }),
    };
    const entry = harEntry(item);
    // Read as a whole body, it isn't JSON, and the unclosed value isn't found: so harEntry's
    // meta must say it was cut.
    const notCut = redactHarEntry(entry, NO_META, new KnownValues()).entry as Json;
    expect(JSON.stringify(notCut)).toContain(PASSWORD);
  });

  describe('bodies written as base64', () => {
    it('redacts a text body that isn’t UTF-8, byte for byte (Latin-1)', () => {
      // "café" in Latin-1, which isn't valid UTF-8, so harEntry writes base64.
      const bytes = Buffer.concat([
        Buffer.from('{"name":"caf'),
        Buffer.from([0xe9]),
        Buffer.from(`","token":"${OTHER}"}`),
      ]);
      const { entry, values } = redact({
        detail: detail({
          responseHeaders: [['content-type', 'application/json; charset=iso-8859-1']],
          responseBody: { size: bytes.length, stored: bytes.length },
        }),
        requestBody: null,
        responseBody: body(bytes),
      });
      expect(entry.response.content.encoding).toBe('base64');
      const out = Buffer.from(entry.response.content.text, 'base64');
      expect(out.toString('latin1')).toBe('{"name":"café","token":"[redacted]"}');
      expect(values).toBe(1);
    });

    it('redacts UTF-16 text, by its BOM, its charset, or its NULs, and writes it back the same way', () => {
      const text = `{"token":"${OTHER}"}`;
      const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
      const be = Buffer.from(text, 'utf16le').swap16();
      const noBom = Buffer.from(text, 'utf16le');
      const cases: Array<[Buffer, string, string]> = [
        [le, 'application/json', 'utf16le'],
        [be, 'application/json; charset=utf-16be', 'utf16be'],
        [noBom, 'text/plain', 'utf16le'],
      ];
      for (const [bytes, type, order] of cases) {
        const { entry } = redact({
          detail: detail({
            responseHeaders: [['content-type', type]],
            responseBody: { size: bytes.length, stored: bytes.length },
          }),
          requestBody: null,
          responseBody: body(bytes),
        });
        const out = Buffer.from(entry.response.content.text, 'base64');
        const decoded = (order === 'utf16be' ? Buffer.from(out).swap16() : out).toString('utf16le');
        expect(decoded.replace(/^\uFEFF/, ''), type).toBe('{"token":"[redacted]"}');
        // The BOM stays where it was.
        expect(out[0] === 0xff && out[1] === 0xfe, type).toBe(order === 'utf16le' && bytes === le);
      }
    });

    it('doesn’t check a body that isn’t text, and leaves it out when it holds a value found elsewhere', () => {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff]);
      const clean = redact({
        detail: detail({
          responseHeaders: [['content-type', 'image/png']],
          responseBody: { size: png.length, stored: png.length },
        }),
        requestBody: null,
        responseBody: body(png),
      });
      expect(Buffer.from(clean.entry.response.content.text, 'base64').equals(png)).toBe(true);
      expect([clean.notScanned, clean.leftOut]).toEqual([1, 0]);
      expect(clean.entry._wirescryRedactions).toEqual([
        { in: 'response.content', notScanned: 'binary', count: 1 },
      ]);

      const holding = Buffer.concat([png, Buffer.from(BEARER), png]);
      const leaked = redact({
        detail: detail({
          requestHeaders: [['authorization', `Bearer ${BEARER}`]],
          responseHeaders: [['content-type', 'application/octet-stream']],
          responseBody: { size: holding.length, stored: holding.length },
        }),
        requestBody: null,
        responseBody: body(holding),
      });
      expect(leaked.entry.response.content.text).toBeUndefined();
      expect(leaked.entry.response.content.size).toBe(holding.length);
      expect(leaked.leftOut).toBe(1);
      expect(leaked.entry.comment).toMatch(/response body was left out: it couldn't be redacted/);
    });

    it('takes the byte order of BOM-less UTF-16 from its NULs, and doesn’t guess when they don’t show it', () => {
      const text = `{"token":"${OTHER}"}`;
      const be = Buffer.from(text, 'utf16le').swap16();
      const read = (bytes: Buffer, type: string) =>
        redact({
          detail: detail({
            responseHeaders: [['content-type', type]],
            responseBody: { size: bytes.length, stored: bytes.length },
          }),
          requestBody: null,
          responseBody: body(bytes),
        });
      // charset=utf-16 alone, big-endian bytes.
      const bare = read(be, 'application/json; charset=utf-16');
      const out = Buffer.from(bare.entry.response.content.text, 'base64');
      expect(Buffer.from(out).swap16().toString('utf16le')).toBe('{"token":"[redacted]"}');
      // Said to be UTF-16, but the bytes don't show an order: not checked.
      // Few NULs (two in twenty bytes), so not caught as NUL-heavy either.
      const mixed = Buffer.from('\u4e2d\u6587\u4e2d\u6587\u4e2d\u6587\u4e2d\u6587ab', 'utf16le');
      const unsure = read(mixed, 'text/plain; charset=utf-16');
      expect(unsure.notScanned).toBe(1);
      expect(Buffer.from(unsure.entry.response.content.text, 'base64').equals(mixed)).toBe(true);
    });

    it('doesn’t read text full of NULs, in no UTF-16 pattern, as Latin-1', () => {
      // A secret in UTF-16 among text that hides the pattern: as Latin-1 it would match nothing.
      const bytes = Buffer.concat([
        Buffer.from('\u4e2d\u6587\u4e2d\u6587\u4e2d', 'utf16le'),
        Buffer.from(`token=${OTHER}`, 'utf16le'),
      ]);
      const { notScanned, entry } = redact({
        detail: detail({
          responseHeaders: [['content-type', 'text/plain']],
          responseBody: { size: bytes.length, stored: bytes.length },
        }),
        requestBody: null,
        responseBody: body(bytes),
      });
      expect(notScanned).toBe(1);
      expect(entry._wirescryRedactions).toEqual([{ in: 'response.content', notScanned: 'binary', count: 1 }]);
    });

    it('doesn’t take odd-length UTF-16 for text', () => {
      const bytes = Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42]);
      const { entry, notScanned } = redact({
        detail: detail({
          responseHeaders: [['content-type', 'text/plain']],
          responseBody: { size: bytes.length, stored: bytes.length },
        }),
        requestBody: null,
        responseBody: body(bytes),
      });
      expect(notScanned).toBe(1);
      expect(Buffer.from(entry.response.content.text, 'base64').equals(bytes)).toBe(true);
    });

    it('leaves out a body still encoded: it can’t be checked, and anyone can decode it', () => {
      const raw = Buffer.from('not really gzip');
      const { entry, notScanned, leftOut } = redact({
        detail: detail({
          responseHeaders: [
            ['content-type', 'application/json'],
            ['content-encoding', 'gzip'],
          ],
          responseBody: { size: raw.length, stored: raw.length },
        }),
        requestBody: null,
        responseBody: body(raw, { encoding: 'gzip', decodeError: 'bad gzip' }),
      });
      expect(entry.response.content.text).toBeUndefined();
      expect(entry.response.content.size).toBe(raw.length);
      // Nothing says it's written as received: it isn't written.
      expect(entry._wirescryUndecoded).toBeUndefined();
      expect([notScanned, leftOut]).toEqual([0, 1]);
      expect(entry.comment).toMatch(/response body was left out/);
      expect(entry.comment).not.toMatch(/written as received/);
    });

    it('redacts text with a stray NUL, or a binary part, as Latin-1, whatever its length', () => {
      for (const extra of ['', 'x']) {
        const json = Buffer.concat([
          Buffer.from(`{"password":"${PASSWORD}","a":"`),
          Buffer.from([0]),
          Buffer.from(`${extra}"}`),
        ]);
        const fromJson = redact({
          detail: detail({
            responseHeaders: [['content-type', 'application/json']],
            responseBody: { size: json.length, stored: json.length },
          }),
          requestBody: null,
          responseBody: body(json),
        });
        expect(fromJson.entry.response.content.encoding).toBe('base64');
        const out = Buffer.from(fromJson.entry.response.content.text, 'base64');
        expect(out.toString('latin1'), `extra ${extra}`).toBe(
          `{"password":"[redacted]","a":"\u0000${extra}"}`,
        );

        const boundary = 'XyZ';
        const binary = Buffer.from([0, 0, 1, 0xff, 0, 2, 0, 0x89]);
        const upload = Buffer.concat([
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="password"\r\n\r\n${PASSWORD}\r\n`,
          ),
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
          ),
          binary,
          Buffer.from(`${extra}\r\n--${boundary}--\r\n`),
        ]);
        const fromForm = redact({
          detail: detail({
            summary: { ...detail().summary, method: 'POST' },
            requestHeaders: [['content-type', `multipart/form-data; boundary=${boundary}`]],
            requestBody: { size: upload.length, stored: upload.length },
          }),
          requestBody: body(upload),
          responseBody: null,
        });
        const sent = Buffer.from(fromForm.entry.request.postData.text, 'base64');
        expect(sent.toString('latin1'), `extra ${extra}`).not.toContain(PASSWORD);
        expect(sent.includes(binary)).toBe(true);
        expect(fromForm.values).toBe(1);
      }
    });
  });

  describe('WebSocket messages', () => {
    const socket = (
      messages: Array<{ data: Buffer; isBinary: boolean; fromClient?: boolean; size?: number }>,
      known = new KnownValues(),
    ) =>
      redact(
        {
          detail: detail({
            summary: { ...detail().summary, websocket: true, status: 101 },
            requestHeaders: [['authorization', `Bearer ${BEARER}`]],
          }),
          requestBody: null,
          responseBody: null,
          messages: {
            messages: messages.map((m, index) => ({
              index,
              fromClient: m.fromClient ?? true,
              isBinary: m.isBinary,
              time: index,
              size: m.size ?? m.data.length,
              base64: m.data.toString('base64'),
            })),
            dropped: 0,
            total: messages.length,
          },
        },
        known,
      );

    it('redacts text messages, including ones written as base64, and leaves binary ones unchecked', () => {
      const { entry, notScanned, leftOut } = socket([
        { data: Buffer.from(JSON.stringify({ type: 'auth', token: OTHER })), isBinary: false },
        // Not valid UTF-8: written as base64.
        { data: Buffer.concat([Buffer.from(`password=${PASSWORD} `), Buffer.from([0xff])]), isBinary: false },
        { data: Buffer.from([1, 2, 3]), isBinary: true, fromClient: false },
        { data: Buffer.from(`echo ${BEARER}`), isBinary: false, fromClient: false },
      ]);
      const [first, second, third, fourth] = entry._webSocketMessages as Json[];
      expect(JSON.parse(first!.data)).toEqual({ type: 'auth', token: '[redacted]' });
      expect(first).toMatchObject({ type: 'send', opcode: 1, time: 0 });
      expect(Buffer.from(second!.data, 'base64').toString('latin1')).toBe('password=[redacted] \xff');
      expect(third).toMatchObject({
        type: 'receive',
        opcode: 2,
        data: Buffer.from([1, 2, 3]).toString('base64'),
      });
      expect(fourth!.data).toBe('echo [redacted]');
      expect([notScanned, leftOut]).toEqual([1, 0]);
      expect(entry._resourceType).toBe('websocket');
      expect(entry._wirescryRedactions).toContainEqual({
        in: 'webSocketMessages',
        notScanned: 'binary',
        count: 1,
      });
    });

    it('redacts a message cut short, to its end under a secret name', () => {
      const cut = Buffer.from(`{"type":"auth","password":"${PASSWORD}`);
      const { entry } = socket([{ data: cut, isBinary: false, size: 100_000 }]);
      expect((entry._webSocketMessages as Json[])[0]!.data).toBe('{"type":"auth","password":"[redacted]');
    });

    it('counts a text message it can’t read as text as not checked', () => {
      // Not UTF-8 (so base64), and with NULs like UTF-16 but an odd length.
      const odd = Buffer.from([0x41, 0, 0xff, 0, 0x43]);
      const { entry, notScanned } = socket([{ data: odd, isBinary: false }]);
      expect(notScanned).toBe(1);
      expect(Buffer.from((entry._webSocketMessages as Json[])[0]!.data, 'base64').equals(odd)).toBe(true);
    });

    it('empties a binary message holding a value found elsewhere, and says so', () => {
      const { entry, leftOut } = socket([{ data: Buffer.from(`\x00${BEARER}\x00`), isBinary: true }]);
      expect((entry._webSocketMessages as Json[])[0]!.data).toBe('');
      expect(leftOut).toBe(1);
      expect(entry.comment).toMatch(/1 WebSocket message was left out: it couldn't be redacted/);
      const two = socket([
        { data: Buffer.from(`\x00${BEARER}`), isBinary: true },
        { data: Buffer.from(`${BEARER}\x00`), isBinary: true },
      ]);
      expect(two.entry.comment).toMatch(/2 WebSocket messages were left out: they couldn't be redacted/);
    });
  });

  it('sweeps Wirescry’s own messages, the status text and the rule’s name', () => {
    const url = `https://example.com/x?token=${OTHER}`;
    const { entry } = redact({
      detail: detail({
        summary: {
          ...detail().summary,
          url,
          status: undefined,
          statusMessage: `Bad token ${OTHER}`,
          handledBy: { kind: 'rule', label: `Mock with api_key=${API_KEY}` } as never,
          failure: {
            kind: 'upstream',
            code: `E ${OTHER}`,
            message: `Couldn't reach ${url}`,
            detail: `Request to ${url} failed`,
          } as never,
        },
        requestHeaders: [['authorization', `Bearer ${OTHER}`]],
      }),
      requestBody: null,
      responseBody: null,
      notes: [`Something about ${OTHER}.`],
    });
    const text = JSON.stringify(entry);
    expect(text).not.toContain(OTHER);
    expect(text).not.toContain(API_KEY);
    expect(entry._error).toBe("Couldn't reach https://example.com/x?token=[redacted]");
    expect(entry._wirescryFailure.kind).toBe('upstream');
    expect(entry._wirescryRule).toMatch(/api_key=\[redacted\]/);
  });

  it('keeps the device a request came from', () => {
    const source = { kind: 'android' as const, id: 'serial-123', label: 'Pixel 8' };
    const { entry } = redact({
      detail: detail({ summary: { ...detail().summary, source } }),
      requestBody: null,
      responseBody: null,
    });
    expect(entry._wirescrySource).toEqual(source);
  });

  it('leaves out a body it can’t redact, and its params, with a note; the rest of the entry stays', () => {
    const entry = harEntry({
      detail: detail({
        requestHeaders: [['content-type', 'application/x-www-form-urlencoded']],
        requestBody: { size: 20, stored: 20 },
        responseHeaders: [['content-type', 'text/plain']],
        responseBody: { size: 2, stored: 2 },
      }),
      requestBody: body(`password=${PASSWORD}`),
      responseBody: body('ok'),
    }) as Json;
    for (const holder of [entry.request.postData, entry.response.content]) {
      Object.defineProperty(holder, 'text', {
        get() {
          throw new Error('unreadable');
        },
        enumerable: true,
      });
    }
    const result = redactHarEntry(entry, NO_META, new KnownValues());
    const out = result.entry as Json;
    expect(out.request.postData).toEqual({ mimeType: 'application/x-www-form-urlencoded', text: '' });
    expect(out.response.content.text).toBeUndefined();
    expect(result.leftOut).toBe(2);
    expect(out.comment).toMatch(/request body was left out.*response body was left out/);
    expect(out.response.status).toBe(200);
  });

  it('throws when the URL or headers can’t be redacted, so the entry isn’t written', () => {
    const entry = harEntry({ detail: detail(), requestBody: null, responseBody: null }) as Json;
    Object.defineProperty(entry.request, 'headers', {
      get() {
        throw new Error('unreadable');
      },
    });
    expect(() => redactHarEntry(entry, NO_META, new KnownValues())).toThrow('unreadable');
  });

  it('doesn’t change the entry it’s given', () => {
    const item: HarExportItem = {
      detail: detail({ requestHeaders: [['authorization', `Bearer ${BEARER}`]] }),
      requestBody: null,
      responseBody: null,
    };
    const entry = harEntry(item);
    const before = JSON.stringify(entry);
    redactHarEntry(entry, NO_META, new KnownValues());
    expect(JSON.stringify(entry)).toBe(before);
  });

  it('writes only the fields it knows: a value planted everywhere survives nowhere', () => {
    const MARK = 'zqMARK7' + 'vX2pL9wR4';
    const url = `https://example.com/p?token=${MARK}`;
    const json = JSON.stringify({ password: MARK });
    const item: HarExportItem = {
      detail: detail({
        summary: {
          ...detail().summary,
          method: 'POST',
          url,
          websocket: true,
          statusMessage: `x ${MARK}`,
          handledBy: { kind: 'rule', label: `rule ${MARK}` } as never,
          source: { kind: 'android', id: `id-${MARK}`, label: `label-${MARK}` },
          failure: {
            kind: 'upstream',
            code: `c ${MARK}`,
            message: `m ${MARK}`,
            detail: `d ${MARK}`,
            partial: true,
          } as never,
        },
        requestHeaders: [
          ['authorization', `Bearer ${MARK}`],
          ['content-type', 'application/json'],
        ],
        responseHeaders: [
          ['content-type', 'application/json'],
          ['location', url],
          ['set-cookie', `sid=${MARK}`],
        ],
        requestTrailers: [['x-api-key', MARK]],
        responseTrailers: [['x-auth-token', MARK]],
        requestBody: { size: json.length, stored: json.length, incomplete: true },
        responseBody: { size: json.length, stored: json.length },
      }),
      requestBody: body(json),
      responseBody: body(json),
      messages: {
        messages: [
          {
            index: 0,
            fromClient: true,
            isBinary: false,
            time: 0,
            size: 30,
            base64: Buffer.from(json).toString('base64'),
          },
          { index: 1, fromClient: false, isBinary: true, time: 1, size: 3, base64: 'AQID' },
        ],
        dropped: 2,
        total: 4,
      },
      notes: [`note ${MARK}`],
    };
    const meta: HarEntryMeta = { cut: { request: false, response: false }, base64Frames: [], cutFrames: [] };
    const entry = harEntry(item, meta) as Json;
    // A field a later harEntry might add, at every level: not known here, so never written.
    const plant = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(plant);
      else if (typeof node === 'object' && node !== null) {
        for (const value of Object.values(node)) plant(value);
        (node as Json)._later = `later ${MARK}`;
      }
    };
    plant(entry);
    const known = new KnownValues();
    collectKnown(knownPart(entry), known);
    const out = redactHarEntry(entry, meta, known).entry;
    const survivors = leaves(out)
      .filter(([, value]) => value.includes(MARK))
      .map(([at]) => at);
    expect(survivors).toEqual([]);
    expect(JSON.stringify(out)).not.toContain('_later');
    // And everything harEntry wrote is still there.
    expect(Object.keys(out).sort()).toEqual(
      Object.keys(entry)
        .filter((k) => k !== '_later')
        .concat('_wirescryRedactions')
        .sort(),
    );
  });
});

describe('a body cut short inside a UTF-8 character (security review 2, F8)', () => {
  const HALF = Buffer.from([0xc3]);
  const content = (entry: Json) =>
    (entry.response as { content: { text?: string; encoding?: string } }).content;
  /** A response body of `type`, kept as `how`, with the bearer token known from its request. */
  function cutBody(bytes: Buffer, type: string, how: 'kept' | 'early' | 'whole') {
    return redact({
      detail: detail({
        requestHeaders: [['authorization', `Bearer ${BEARER}`]],
        responseHeaders: [['content-type', type]],
        responseBody: {
          size: how === 'kept' ? bytes.length + 10 : bytes.length,
          stored: bytes.length,
          ...(how === 'early' ? { incomplete: true } : {}),
        },
      }),
      requestBody: null,
      responseBody: body(bytes),
    });
  }
  const written = (entry: Json) => Buffer.from(content(entry).text!, 'base64');

  it.each(['kept', 'early'] as const)(
    'reads one %s as UTF-8 without its half character, of any type',
    (how) => {
      const bytes = Buffer.concat([Buffer.from(`{"password":"${PASSWORD}","n":"`), HALF]);
      for (const type of ['application/x-custom', 'application/octet-stream', '']) {
        const { entry, input } = cutBody(bytes, type, how);
        // Said where it was redacted.
        expect(entry._wirescryRedactions).toEqual(
          expect.arrayContaining([expect.objectContaining({ in: 'response.content' })]),
        );
        expect(content(input).encoding).toBe('base64');
        expect(content(entry).encoding).toBe('base64');
        // The half character is written back after it.
        expect(written(entry)).toEqual(Buffer.concat([Buffer.from('{"password":"[redacted]","n":"'), HALF]));
      }
    },
  );

  it('reads a text type as UTF-8, not Latin-1, so a value past ASCII is hidden whole', () => {
    const value = 'Mx4Tp' + String.fromCodePoint(0xe4) + '7Hc2Wn9Ld';
    const bytes = Buffer.concat([Buffer.from(`{"password":"${value}","n":"`), HALF]);
    const { entry } = cutBody(bytes, 'application/json', 'kept');
    expect(written(entry).toString('latin1')).toBe(
      '{"password":"[redacted]","n":"' + HALF.toString('latin1'),
    );
  });

  it('hides a known value’s start just before the half character, and leaves the half off', () => {
    const bytes = Buffer.concat([Buffer.from(`note ${BEARER.slice(0, 12)}`), HALF]);
    const { entry } = cutBody(bytes, 'text/plain', 'early');
    // Hidden to the cut: the half character after it is part of what's hidden.
    expect(written(entry)).toEqual(Buffer.from('note [redacted]'));
  });

  it.each([
    ['two of three bytes', Buffer.from('€').subarray(0, 2)],
    ['one of four bytes', Buffer.from('\u{1F600}').subarray(0, 1)],
    ['three of four bytes', Buffer.from('\u{1F600}').subarray(0, 3)],
  ])('leaves off a half character of %s', (_name, half) => {
    const bytes = Buffer.concat([Buffer.from(`{"password":"${PASSWORD}","n":"`), half]);
    const { entry } = cutBody(bytes, 'application/x-custom', 'kept');
    expect(written(entry)).toEqual(Buffer.concat([Buffer.from('{"password":"[redacted]","n":"'), half]));
  });

  it.each(['application/grpc', 'application/grpc+proto', 'application/grpc-web-text'])(
    'reads one typed %s by the rules for text, as the window does',
    (type) => {
      const bytes = Buffer.concat([Buffer.from(`{"password":"${PASSWORD}","n":"token ${BEARER} and `), HALF]);
      const { entry } = cutBody(bytes, type, 'kept');
      const out = written(entry).toString('latin1');
      expect(out.includes(PASSWORD)).toBe(false);
      expect(out.includes(BEARER)).toBe(false);
      expect(out.startsWith('{"password":"[redacted]"')).toBe(true);
    },
  );

  it('reads a request body the same way', () => {
    const bytes = Buffer.concat([Buffer.from(`{"password":"${PASSWORD}","n":"`), HALF]);
    const { entry } = redact({
      detail: detail({
        requestHeaders: [['content-type', 'application/x-custom']],
        requestBody: { size: bytes.length, stored: bytes.length, incomplete: true },
      }),
      requestBody: body(bytes),
      responseBody: null,
    });
    const post = (entry.request as { postData: { text: string; _encoding?: string } }).postData;
    expect(post._encoding).toBe('base64');
    expect(Buffer.from(post.text, 'base64')).toEqual(
      Buffer.concat([Buffer.from('{"password":"[redacted]","n":"'), HALF]),
    );
    expect(entry._wirescryRedactions).toEqual(
      expect.arrayContaining([expect.objectContaining({ in: 'request.postData' })]),
    );
  });

  it('keeps a byte-order mark where it was', () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const bytes = Buffer.concat([bom, Buffer.from(`{"password":"${PASSWORD}","n":"`), HALF]);
    const { entry } = cutBody(bytes, 'application/x-custom', 'kept');
    expect(written(entry)).toEqual(Buffer.concat([bom, Buffer.from('{"password":"[redacted]","n":"'), HALF]));
  });

  it('keeps a cut body with nothing to hide exactly as it was', () => {
    const bytes = Buffer.concat([Buffer.from('{"note":"nothing here","n":"'), HALF]);
    const { entry, input, notScanned } = cutBody(bytes, 'application/x-custom', 'kept');
    expect(content(entry).text).toBe(content(input).text);
    expect(notScanned).toBe(0);
  });

  it('leaves a whole body, one with a NUL, and one broken before its end to the binary checks', () => {
    const cases: Array<[Buffer, 'kept' | 'whole']> = [
      // Whole: its broken end isn't left off.
      [Buffer.concat([Buffer.from(`{"password":"${PASSWORD}"}`), HALF]), 'whole'],
      // A NUL: binary in disguise.
      [Buffer.concat([Buffer.from(`{"password":"${PASSWORD}","n":"\u0000`), HALF]), 'kept'],
      // Broken before its end: not UTF-8 however it's cut.
      [Buffer.concat([Buffer.from(`{"password":"${PASSWORD}","n":"`), HALF, Buffer.from('xy')]), 'kept'],
    ];
    for (const [bytes, how] of cases) {
      // Not read as text: the password its bytes show leaves the whole body out.
      const { entry, notScanned, leftOut } = cutBody(bytes, 'application/x-custom', how);
      expect(content(entry).text, bytes.toString('latin1')).toBeUndefined();
      expect([notScanned, leftOut]).toEqual([1, 1]);
      // With nothing in them, they're kept as they were, unchecked.
      const plain = Buffer.from(
        bytes.toString('latin1').replace(`"password":"${PASSWORD}"`, '"note":"nothing"'),
        'latin1',
      );
      const kept = cutBody(plain, 'application/x-custom', how);
      expect(content(kept.entry).text).toBe(content(kept.input).text);
      expect([kept.notScanned, kept.leftOut]).toEqual([1, 0]);
    }
  });
});

describe('a body written as base64, read as the window and agents read it', () => {
  const content = (entry: Json) =>
    (entry.response as { content: { text?: string; encoding?: string } }).content;
  const post = (entry: Json) =>
    (entry.request as { postData?: { text: string; _encoding?: string } }).postData!;
  const utf16le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  /** A POST of `sent` (cut as `how`) answered with `reply`, both of their types. */
  function exchange(
    sent: Buffer,
    sentType: string,
    reply: string,
    how: 'kept' | 'early' | 'whole' = 'whole',
  ) {
    return redact({
      detail: detail({
        summary: { ...detail().summary, method: 'POST' },
        requestHeaders: [['content-type', sentType]],
        responseHeaders: [['content-type', 'text/plain']],
        requestBody: {
          size: how === 'kept' ? sent.length + 10 : sent.length,
          stored: sent.length,
          ...(how === 'early' ? { incomplete: true } : {}),
        },
        responseBody: { size: reply.length, stored: reply.length },
      }),
      requestBody: body(sent),
      responseBody: body(reply),
    });
  }
  const echo = `you sent ${PASSWORD}`;

  it.each(['kept', 'early'] as const)(
    'reads a UTF-16 body %s after half a character, so its values are learned and hidden',
    (how) => {
      const whole = utf16le(`{"password":"${PASSWORD}","n":"x`);
      const sent = whole.subarray(0, whole.length - 1);
      const { entry } = exchange(sent, 'text/plain; charset=utf-16', echo, how);
      expect(content(entry).text).toBe('you sent [redacted]');
      const written = Buffer.from(post(entry).text, 'base64');
      // The half character is written back after the text.
      expect(written).toEqual(
        Buffer.concat([
          utf16le('{"password":"[redacted]","n":"'),
          whole.subarray(whole.length - 2, whole.length - 1),
        ]),
      );
    },
  );

  it('leaves the half off when a value hidden runs to the cut', () => {
    const whole = utf16le(`{"password":"${PASSWORD}x`);
    const sent = whole.subarray(0, whole.length - 1);
    const { entry } = exchange(sent, 'text/plain; charset=utf-16', echo, 'kept');
    expect(Buffer.from(post(entry).text, 'base64')).toEqual(utf16le('{"password":"[redacted]'));
  });

  it('learns from UTF-16 of a type that isn’t text, and still checks it as binary', () => {
    // Its password is hidden where the response repeats it; the body itself is left out, as before.
    const learned = exchange(utf16le(`{"password":"${PASSWORD}"}`), 'application/octet-stream', echo);
    expect(content(learned.entry).text).toBe('you sent [redacted]');
    expect(post(learned.entry).text).toBe('');
    // With nothing in it, it's written as captured, unchecked.
    const plain = exchange(utf16le('{"note":"nothing"}'), 'application/octet-stream', 'ok');
    expect(post(plain.entry).text).toBe(post(plain.input).text);
    expect([plain.notScanned, plain.leftOut]).toEqual([1, 0]);
  });

  it.each(['application/octet-stream', 'application/json'])(
    'learns from a request body typed %s cut after half a UTF-16 character',
    (type) => {
      const whole = utf16le(`{"password":"${PASSWORD}","n":"x`);
      const { entry } = exchange(whole.subarray(0, whole.length - 1), type, echo, 'kept');
      expect(content(entry).text).toBe('you sent [redacted]');
      // A text type's body is written redacted; another type's, which shows the password, is left out.
      const written = Buffer.from(post(entry).text, 'base64');
      expect(written.length > 0).toBe(type === 'application/json');
      expect(written.includes(Buffer.from(PASSWORD, 'utf16le'))).toBe(false);
    },
  );

  it.each(['utf-16', 'utf-16le', 'utf-16be'])(
    'reads a UTF-8 body typed charset=%s as UTF-8 when it is, cut inside a character',
    (charset) => {
      for (const pad of ['', 'x']) {
        const sent = Buffer.concat([
          Buffer.from(`{"password":"${PASSWORD}","n":"${pad}`),
          Buffer.from([0xc3]),
        ]);
        const { entry } = exchange(sent, `text/plain; charset=${charset}`, echo, 'kept');
        expect(content(entry).text, `${charset} ${sent.length}`).toBe('you sent [redacted]');
        expect(Buffer.from(post(entry).text, 'base64')).toEqual(
          Buffer.concat([Buffer.from(`{"password":"[redacted]","n":"${pad}`), Buffer.from([0xc3])]),
        );
      }
    },
  );

  it('reads big-endian UTF-16 cut after half a character', () => {
    const whole = Buffer.concat([
      Buffer.from([0xfe, 0xff]),
      Buffer.from(`{"password":"${PASSWORD}","n":"x`, 'utf16le').swap16(),
    ]);
    const { entry } = exchange(
      whole.subarray(0, whole.length - 1),
      'text/plain; charset=utf-16',
      echo,
      'early',
    );
    expect(content(entry).text).toBe('you sent [redacted]');
    const written = Buffer.from(post(entry).text, 'base64');
    expect(written.includes(Buffer.from(PASSWORD, 'utf16le').swap16())).toBe(false);
    expect(written.subarray(written.length - 1)).toEqual(whole.subarray(whole.length - 2, whole.length - 1));
  });

  it('reads whole UTF-8 with a NUL as Latin-1 for a text type, and as binary for another', () => {
    const sent = Buffer.from(`{"password":"${PASSWORD}","n":"\u0000"}`);
    const textType = exchange(sent, 'text/plain', echo);
    expect(Buffer.from(post(textType.entry).text, 'base64').toString('latin1')).toBe(
      '{"password":"[redacted]","n":"\u0000"}',
    );
    const other = exchange(sent, 'application/octet-stream', 'ok');
    expect(post(other.entry).text).toBe('');
    expect([other.notScanned, other.leftOut]).toEqual([1, 1]);
  });

  it('says nothing was checked in an encoded gRPC body written as text', () => {
    const { entry } = exchange(Buffer.from('AAAAAAYKBGhpIQ=='), 'application/grpc-web-text', 'ok');
    expect(entry._wirescryRedactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ in: 'request.postData', notScanned: 'an encoded body' }),
      ]),
    );
  });

  it.each(['application/grpc', 'application/grpc+proto', 'application/grpc-web-text'])(
    'reads a whole text body typed %s by the rules for text',
    (type) => {
      const { entry } = exchange(Buffer.from(`{"password":"${PASSWORD}"}`), type, echo);
      expect(post(entry).text).toBe('{"password":"[redacted]"}');
      expect(content(entry).text).toBe('you sent [redacted]');
    },
  );

  it('keeps a UTF-16 body with nothing to hide, cut or whole, byte for byte', () => {
    const whole = utf16le('{"note":"nothing","n":"x');
    for (const [sent, how] of [
      [whole, 'whole'],
      [whole.subarray(0, whole.length - 1), 'kept'],
    ] as const) {
      const { entry, input, notScanned } = exchange(sent, 'text/plain; charset=utf-16', 'ok', how);
      expect(post(entry).text).toBe(post(input).text);
      expect(notScanned).toBe(0);
    }
  });

  it('doesn’t read half a UTF-16 character off a body that isn’t cut', () => {
    // Whole but odd: not UTF-16 it can write back, so left to the binary checks.
    const whole = utf16le(`{"password":"${PASSWORD}"}`);
    const sent = whole.subarray(0, whole.length - 1);
    const { entry, notScanned, leftOut } = exchange(sent, 'text/plain; charset=utf-16', 'ok');
    // Left out: its bytes show the password.
    expect(post(entry).text).toBe('');
    expect([notScanned, leftOut]).toEqual([1, 1]);
  });

  it('leaves out UTF-16 whose bytes still show a known value in plain ASCII', () => {
    // Read as UTF-16, the token's ASCII bytes are other characters, so only the bytes show it.
    const bytes = Buffer.concat([utf16le('note '), Buffer.from(BEARER), Buffer.from(' end', 'utf16le')]);
    const { entry, leftOut } = redact({
      detail: detail({
        requestHeaders: [['authorization', `Bearer ${BEARER}`]],
        responseHeaders: [['content-type', 'text/plain; charset=utf-16']],
        responseBody: { size: bytes.length, stored: bytes.length },
      }),
      requestBody: null,
      responseBody: body(bytes),
    });
    expect(content(entry).text).toBeUndefined();
    expect(leftOut).toBe(1);
  });

  it('still leaves binary of a type that isn’t text to the binary checks', () => {
    // NULs in no UTF-16 pattern: not text.
    const binary = Buffer.from([0x00, 0x00, 0x05, 0x0a, 0x03, 0x00, 0x00, 0x00, 0x01, 0x02, 0x00, 0x00]);
    const { entry, input, notScanned, leftOut } = exchange(binary, 'application/grpc', 'ok');
    expect(post(entry).text).toBe(post(input).text);
    expect([notScanned, leftOut]).toEqual([1, 0]);
  });
});

describe('which bodies were cut, in a redacted file', () => {
  it('keeps the mark, true or nothing, and nothing else from it', () => {
    const marked = (mark: unknown) => {
      const meta: HarEntryMeta = {
        cut: { request: false, response: false },
        base64Frames: [],
        cutFrames: [],
      };
      const entry = {
        ...harEntry({ detail: detail(), requestBody: null, responseBody: null }, meta),
        _wirescryCut: mark,
      };
      return (redactHarEntry(entry as Json, meta, new KnownValues()).entry as Json)._wirescryCut;
    };
    expect(marked({ request: true, response: true })).toEqual({ request: true, response: true });
    expect(marked({ request: true, response: 'yes', note: PASSWORD })).toEqual({ request: true });
    expect(marked({ request: false })).toBeUndefined();
    expect(marked(PASSWORD)).toBeUndefined();
  });
});
