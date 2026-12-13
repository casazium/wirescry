/**
 * Redacting a HAR entry for export: secrets in its URL, headers, trailers, bodies, WebSocket
 * messages and messages of its own, found by src/shared/redact.ts and src/shared/redact-body.ts.
 *
 * The redacted entry is built afresh from the fields named here, never by editing a copy: a
 * field this file doesn't know (one a later export adds) is left out, not written in clear.
 *
 * Runs in a worker thread (redact-worker.mts), so its imports carry `.ts` and are pure: Node
 * loads them from source in tests.
 */
import { formFields } from '../shared/form-fields.ts';
import { isFormEncoded, queryString } from '../shared/har-fields.ts';
import {
  applySpans,
  mergeSpans,
  recordsOf,
  redactHeaders,
  redactUrl,
  type Redaction,
} from '../shared/redact.ts';
import {
  bodyKind,
  isTextual,
  KnownValues,
  looksCompressed,
  OWN_URL_SHARE,
  redactBody,
  REQUEST_BODY_SHARE,
  secretInBytes,
  SHARED_URL_SHARE,
} from '../shared/redact-body.ts';

type Json = Record<string, unknown>;
type Header = [string, string];

/** What `harEntry` knows that the entry's JSON doesn't say (src/backend/har.ts, HarEntryMeta). */
export interface EntryMeta {
  cut: { request: boolean; response: boolean };
  base64Frames: number[];
  /** WebSocket messages, text or binary, of which only the start is written. */
  cutFrames?: number[];
}

/** A redaction made in one part of an entry: never the value. */
export interface EntryRecord extends Redaction {
  in: string;
}

/** Something left unchecked in one part of an entry. */
export interface NotScannedRecord {
  in: string;
  notScanned: string;
  count: number;
}

export interface RedactedEntry {
  entry: Json;
  /** Places redacted, in all. */
  values: number;
  /** Bodies or messages not checked: not text. */
  notScanned: number;
  /** Bodies or messages left out: they couldn't be redacted, or held a known value in binary. */
  leftOut: number;
}

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);

/** A HAR header list as name/value pairs; anything else as none. */
function headersOf(value: unknown): Header[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((h): h is Json => isObject(h) && typeof h.name === 'string' && typeof h.value === 'string')
    .map((h) => [h.name as string, h.value as string]);
}

const toHar = (headers: Header[]): Array<{ name: string; value: string }> =>
  headers.map(([name, value]) => ({ name, value }));

const headerValue = (headers: Header[], name: string): string | undefined =>
  headers.find(([n]) => n.toLowerCase() === name)?.[1];

/** Learns the values an entry's headers and trailers hold. */
export function collectHeaders(entry: Json, known: KnownValues): void {
  const request = isObject(entry.request) ? entry.request : {};
  const response = isObject(entry.response) ? entry.response : {};
  for (const value of [request.headers, request._trailers, response.headers, response._trailers]) {
    redactHeaders(headersOf(value), known);
  }
}

/** Learns the values an entry's URL holds, at most `share` new to the set. */
export function collectUrl(entry: Json, known: KnownValues, share: number): void {
  const request = isObject(entry.request) ? entry.request : {};
  const url = str(request.url);
  if (url) known.share('url', share, () => redactUrl(url, known));
}

/**
 * Collects the values an entry's URL, headers and trailers hold, before any entry is redacted:
 * headers and trailers first, then the URL, at most `urlShare` new values from it.
 */
export function collectKnown(entry: Json, known: KnownValues, urlShare = SHARED_URL_SHARE): void {
  collectHeaders(entry, known);
  collectUrl(entry, known, urlShare);
}

/** The lightweight part of an entry `collectKnown` reads, to send to a worker cheaply. */
export function knownPart(entry: Json): Json {
  const request = isObject(entry.request) ? entry.request : {};
  const response = isObject(entry.response) ? entry.response : {};
  return {
    request: { url: request.url, headers: request.headers, _trailers: request._trailers },
    response: { headers: response.headers, _trailers: response._trailers },
  };
}

// ---------------------------------------------------------------- text from bytes

/** How a body's bytes were turned into text, to turn them back. */
export type Encoding = 'latin1' | 'utf16le' | 'utf16be';

/**
 * Whether bytes look like UTF-16 without a BOM: NULs in most of one byte position (the high byte
 * of each character) and few in the other. A stray NUL in UTF-8 or Latin-1 text, or a binary part
 * in a multipart upload, isn't that.
 */
function looksUtf16(bytes: Buffer): 'utf16le' | 'utf16be' | undefined {
  const pairs = Math.floor(bytes.length / 2);
  if (pairs < 2) return undefined;
  let even = 0;
  let odd = 0;
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    if (bytes[i] === 0) even++;
    if (bytes[i + 1] === 0) odd++;
  }
  if (odd >= pairs * 0.9 && even <= pairs * 0.1) return 'utf16le';
  if (even >= pairs * 0.9 && odd <= pairs * 0.1) return 'utf16be';
  return undefined;
}

/**
 * Text of a body written as base64, if it can be had byte for byte: UTF-16 by its BOM, its
 * charset, or how its NULs fall; otherwise Latin-1, which maps every byte to one character and
 * back (NULs and all).
 */
export function textOfBytes(
  bytes: Buffer,
  mediaType: string,
): { text: string; encoding: Encoding } | undefined {
  const charset = /charset\s*=\s*"?([\w-]+)/i.exec(mediaType)?.[1]?.toLowerCase();
  const bomLE = bytes[0] === 0xff && bytes[1] === 0xfe;
  const bomBE = bytes[0] === 0xfe && bytes[1] === 0xff;
  const order: Encoding | undefined = bomLE
    ? 'utf16le'
    : bomBE
      ? 'utf16be'
      : charset === 'utf-16be'
        ? 'utf16be'
        : charset === 'utf-16le'
          ? 'utf16le'
          : looksUtf16(bytes);
  // Said to be UTF-16, in an order the bytes don't show: not text Wirescry can read surely.
  if (!order && charset?.startsWith('utf-16')) return undefined;
  if (!order) {
    // Many NULs, but not in a pattern UTF-16 shows: not checked, rather than read as Latin-1, where
    // an ASCII secret in UTF-16 would be `p\0a\0s\0s` and match nothing.
    let nuls = 0;
    for (const byte of bytes) if (byte === 0) nuls++;
    if (nuls > bytes.length * 0.2) return undefined;
    return { text: bytes.toString('latin1'), encoding: 'latin1' };
  }
  // Said to be UTF-16 but isn't, whole: not text Wirescry can put back byte for byte.
  if (bytes.length % 2 !== 0) return undefined;
  const le = order === 'utf16le' ? bytes : Buffer.from(bytes).swap16();
  try {
    // The BOM kept as a character, so it's written back.
    const text = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(le);
    return { text, encoding: order };
  } catch {
    return undefined;
  }
}

/**
 * How many bytes at the end of `bytes` are the start of a UTF-8 character that was cut off: 0 to
 * 3. A body kept to its first few MB can end partway through one.
 */
export function cutUtf8Tail(bytes: Uint8Array): number {
  const n = bytes.length;
  for (let back = 1; back <= Math.min(3, n); back++) {
    const byte = bytes[n - back]!;
    if ((byte & 0xc0) === 0x80) continue; // A continuation byte: look further back.
    const needs = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return needs > back ? back : 0;
  }
  return 0;
}

/** The media type the rules read: gRPC's isn't read as text, but a body that decodes as text is. */
export function rulesType(mediaType: string): string {
  return bodyKind(mediaType) === 'opaque' ? 'text/plain' : mediaType;
}

export interface Decoded {
  text: string;
  encoding: 'utf8' | Encoding;
  /** Bytes the text covers: all but a cut-off character at the end. */
  length: number;
}

/** Whether bytes say they're UTF-16: a byte-order mark, or a charset. */
export function saysUtf16(bytes: Uint8Array, mediaType: string): boolean {
  const bom = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
  return bom || /charset\s*=\s*"?utf-16/i.test(mediaType);
}

/** UTF-16 or Latin-1 text, as HAR export reads it, allowing for a cut after half a character. */
function otherText(bytes: Uint8Array, mediaType: string, cut: boolean): Decoded | undefined {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  const whole = textOfBytes(buffer, mediaType);
  if (whole) return { ...whole, length: bytes.length };
  if (cut && bytes.length % 2 === 1) {
    const even = textOfBytes(buffer.subarray(0, bytes.length - 1), mediaType);
    if (even && even.encoding !== 'latin1') return { ...even, length: bytes.length - 1 };
  }
  return undefined;
}

/**
 * A body's text, as the window, agents and HAR export read it: UTF-8 when it has no NUL or BOM and
 * reads as UTF-8 (a UTF-16 charset alone is often wrong); else UTF-16 if its BOM, charset or NULs
 * say so; else UTF-8; else, for a text type, Latin-1. At a cut end, half a character is left off.
 * A BOM is kept as a character, so offsets match the bytes. Undefined if it isn't text, or can't
 * be read surely.
 *
 * NULs send it to UTF-16 first: ASCII written in UTF-16 is valid UTF-8 too, with a NUL in every
 * other byte, and read as UTF-8 nothing in it would be found.
 */
export function decodeForMask(bytes: Uint8Array, mediaType: string, cut: boolean): Decoded | undefined {
  let nuls = 0;
  for (const byte of bytes) if (byte === 0) nuls++;
  const utf8 = (): Decoded | undefined => {
    const tail = cut ? cutUtf8Tail(bytes) : 0;
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, bytes.length - tail),
      );
      return { text, encoding: 'utf8', length: bytes.length - tail };
    } catch {
      // Not UTF-8: maybe text in another encoding.
      return undefined;
    }
  };
  if (nuls === 0) {
    // No NUL: a BOM can never begin UTF-8, so this is only the charset saying UTF-16, or nothing.
    const asUtf8 = utf8();
    if (asUtf8) return asUtf8;
  }
  if (nuls > 0 || saysUtf16(bytes, mediaType)) {
    const other = otherText(bytes, mediaType, cut);
    if (other && other.encoding !== 'latin1') return other;
    // NULs in no pattern UTF-16 shows, or a BOM it can't be read by: not text.
    if (!other) return undefined;
  }
  const asUtf8 = nuls > 0 ? utf8() : undefined;
  if (asUtf8) return asUtf8;
  if (!isTextual(mediaType)) return undefined;
  return otherText(bytes, mediaType, cut);
}

function bytesOfText(text: string, encoding: Encoding): Buffer {
  if (encoding === 'latin1') return Buffer.from(text, 'latin1');
  const le = Buffer.from(text, 'utf16le');
  return encoding === 'utf16le' ? le : le.swap16();
}

// ---------------------------------------------------------------- the entry

interface Body {
  /** The new text, or undefined to leave it out. */
  text: string | undefined;
  records: EntryRecord[];
  notScanned?: NotScannedRecord;
  leftOut: boolean;
}

/**
 * A body's text redacted. `base64` says it's written as base64; `undecoded`, that it's still
 * encoded (compressed) and can't be read; `cut`, that only its start was kept; `binary`, that it's
 * a binary WebSocket message, never written as text, cut or whole.
 */
function redactBodyText(
  where: string,
  text: string,
  mediaType: string,
  options: { base64: boolean; undecoded: boolean; cut: boolean; binary?: boolean },
  known: KnownValues,
): Body {
  const records: EntryRecord[] = [];
  const add = (redactions: Redaction[]): void => {
    for (const r of redactions) records.push({ in: where, ...r });
  };
  if (options.undecoded) {
    // Still compressed, so it can't be checked, yet anyone can decompress it: left out.
    return { text: undefined, records, leftOut: true };
  }
  if (!options.base64) {
    // By the rules the window reads it with: a gRPC type, say, by the rules for text, though it
    // still says nothing in its encoding was checked.
    const result = redactBody(text, rulesType(mediaType), known, { cut: options.cut });
    if (bodyKind(mediaType) === 'opaque') result.notScanned = result.notScanned ?? 'an encoded body';
    add(result.records);
    const redacted = applySpans(text, result.spans);
    return {
      text: redacted,
      records,
      ...(result.notScanned ? { notScanned: { in: where, notScanned: result.notScanned, count: 1 } } : {}),
      leftOut: false,
    };
  }
  const bytes = Buffer.from(text, 'base64');
  const notChecked = { in: where, notScanned: 'binary', count: 1 };
  // Compressed without saying so: anyone can decompress it, and nothing in it can be checked.
  if (looksCompressed(bytes)) return { text: undefined, records, notScanned: notChecked, leftOut: true };
  const asText = harTextOf(bytes, mediaType, options.cut);
  // Written as text: a text type, or a body of UTF-8 cut short (left as base64 by its half
  // character). Any other type that reads as text only teaches its values, so a response that
  // repeats them hides them; it's still checked as binary, as before. A binary message, cut or
  // not, is checked as binary: left out if it shows a secret.
  const asWritten =
    asText && (isTextual(mediaType) || (options.cut && !options.binary && asText.encoding === 'utf8'))
      ? asText
      : undefined;
  if (!asWritten) {
    if (asText) redactBody(asText.text, rulesType(mediaType), known, { cut: options.cut });
    // Not text, or text it can't read: not checked by its type's rules, but left out if its bytes
    // show a secret.
    if (secretInBytes(bytes, known, { cut: options.cut })) {
      return { text: undefined, records, notScanned: notChecked, leftOut: true };
    }
    return { text, records, notScanned: notChecked, leftOut: false };
  }
  const type = rulesType(mediaType);
  const result = redactBody(asWritten.text, type, known, { cut: options.cut });
  // A value hidden to the cut takes the half character after it too: it's left off.
  const toCut = result.spans.some((s) => s.end >= asWritten.text.length);
  if (asWritten.encoding !== 'utf8') {
    // Read as UTF-16 or Latin-1, what's left is checked again byte for byte: as anyone decoding the
    // file differently would see it (ASCII after a BOM, UTF-32, ASCII among other text).
    const unit = asWritten.encoding === 'latin1' ? 1 : 2;
    const skip = result.spans.map((s): [number, number] => [s.start * unit, s.end * unit]);
    if (toCut) skip[skip.length - 1]![1] = bytes.length;
    if (secretInBytes(bytes, known, { skip, cut: options.cut, type }))
      return { text: undefined, records, leftOut: true };
  }
  add(result.records);
  // Written back as base64 in its own encoding, with the half character after it, unless a hidden
  // value runs to the cut. With nothing hidden, these are the same bytes.
  const end = toCut ? Buffer.alloc(0) : bytes.subarray(asWritten.length);
  const redacted = applySpans(asWritten.text, result.spans);
  const written =
    asWritten.encoding === 'utf8' ? Buffer.from(redacted) : bytesOfText(redacted, asWritten.encoding);
  return {
    text: Buffer.concat([written, end]).toString('base64'),
    records,
    ...(result.notScanned ? { notScanned: { in: where, notScanned: result.notScanned, count: 1 } } : {}),
    leftOut: false,
  };
}

/**
 * A body written as base64 read as text, as the window and agents read it (decodeForMask): UTF-8,
 * UTF-16 or, for a text type, Latin-1, with a half character at the end of a cut body left off.
 * UTF-8 with a NUL is binary in disguise (the export writes it as base64 for that reason), so a
 * text type reads it as Latin-1 and any other type not at all.
 */
function harTextOf(bytes: Buffer, mediaType: string, cut: boolean): Decoded | undefined {
  const decoded = decodeForMask(bytes, mediaType, cut);
  if (decoded && !(decoded.encoding === 'utf8' && decoded.text.includes('\u0000'))) return decoded;
  if (!isTextual(mediaType)) return undefined;
  const latin = textOfBytes(bytes, mediaType);
  return latin && { ...latin, length: bytes.length };
}

/** At most this many values an entry's bodies taught are kept for the entries after it. */
export const HAND_BACK_SHARE = 1_000;

/**
 * An entry redacted, built afresh from the fields named here. Throws if its URL or headers can't
 * be redacted (the caller leaves the entry out); a body or message that can't be is left out.
 *
 * `shared`: the export's values. The entry's own go in a set over it, so the export's can't crowd
 * them out; afterwards, up to HAND_BACK_SHARE values new to the export's set are kept in it for the
 * entries after this one.
 */
export function redactHarEntry(
  entry: Json,
  meta: EntryMeta,
  shared: KnownValues,
  /**
   * Whether what the entry's bodies teach is handed back to the export's set. An export that
   * learned every entry first redacts without it, so an entry's output doesn't depend on what came
   * before it, and the share isn't given twice.
   */
  giveBack = true,
): RedactedEntry {
  const known = new KnownValues(shared);
  // Where the entry's own set starts holding what its bodies taught (after its URL and headers).
  const bodies = { from: Infinity };
  try {
    return redactWith(entry, meta, known, bodies);
  } finally {
    if (giveBack) handBack(known, bodies.from, shared);
    // A value the entry's own set turned away, or a search that gave up, is the export's to report.
    if (known.full) shared.markFull();
  }
}

/**
 * Up to HAND_BACK_SHARE of the values `from` learned from position `at` on (what an entry's bodies
 * taught) that are new to `to`, added to it; past that, `to` is marked full.
 */
function handBack(from: KnownValues, at: number, to: KnownValues): void {
  let added = 0;
  for (const value of from.list(at, Infinity)) {
    if (to.has(value)) continue;
    if (added >= HAND_BACK_SHARE) {
      to.markFull();
      return;
    }
    if (to.add(value)) added += 1;
  }
}

function redactWith(
  entry: Json,
  meta: EntryMeta,
  known: KnownValues,
  bodies: { from: number },
): RedactedEntry {
  const records: EntryRecord[] = [];
  const notScanned: NotScannedRecord[] = [];
  const notes: string[] = [];
  let leftOut = 0;
  const add = (where: string, redactions: Redaction[]): void => {
    for (const r of redactions) records.push({ in: where, ...r });
  };
  const sweep = (where: string, value: unknown): string | undefined => {
    const text = str(value);
    if (text === undefined || text === '') return text;
    try {
      const result = redactBody(text, 'text/plain', known);
      add(where, result.records);
      const swept = applySpans(text, result.spans);
      return applySpans(swept, [...known.scan(swept, true), ...known.anywhere(swept)]);
    } catch {
      return undefined;
    }
  };

  /** Known values in a short field, on their own or joined to other text (`id-<token>`). */
  const knownIn = (text: string) => [...known.scan(text, true), ...known.anywhere(text)];
  const hide = (text: string): string => applySpans(text, knownIn(text));
  const hideOptional = (text: string | undefined): string | undefined =>
    text === undefined ? undefined : hide(text);
  /** A value found anywhere in the export, hidden here too: the rules alone miss a repeat. */
  const scan = (where: string, text: string): string => {
    const spans = knownIn(text);
    if (spans.length > 0) add(where, recordsOf(mergeSpans(spans)));
    return applySpans(text, spans);
  };

  const request = isObject(entry.request) ? entry.request : {};
  const response = isObject(entry.response) ? entry.response : {};
  const undecoded = Array.isArray(entry._wirescryUndecoded) ? (entry._wirescryUndecoded as unknown[]) : [];

  // The URL and headers first: they must be redacted, or the entry isn't written at all. Headers
  // before the URL, so a URL of junk can't take the room their values need.
  const scanHeaders = (where: string, headers: Header[]): Header[] =>
    headers.map(([name, value]) => [scan(where, name), scan(where, value)]);
  const side = (from: Json, name: string) => {
    const headers = redactHeaders(headersOf(from.headers), known);
    add(`${name}.headers`, headers.records);
    const trailers =
      from._trailers === undefined ? undefined : redactHeaders(headersOf(from._trailers), known);
    if (trailers) add(`${name}.trailers`, trailers.records);
    return { headers: headers.headers, trailers: trailers?.headers };
  };
  const requestHeaders = side(request, 'request');
  const responseHeaders = side(response, 'response');
  let url!: ReturnType<typeof redactUrl>;
  known.share('url', OWN_URL_SHARE, () => (url = redactUrl(str(request.url) ?? '', known)));
  // The URL's records before the headers', though it was learned after them.
  records.unshift(...url.records.map((r) => ({ in: 'request.url', ...r })));
  bodies.from = known.size;

  // A body's media type, from the redacted Content-Type (the raw one could hold anything).
  const mediaType = (headers: Header[], given: unknown): string =>
    headerValue(headers, 'content-type') ?? sweep('mimeType', given) ?? '';

  // The request body.
  let postData: Json | undefined;
  if (isObject(request.postData)) {
    const given = request.postData;
    const type = mediaType(requestHeaders.headers, given.mimeType);
    const base64 = given._encoding === 'base64';
    let body: Body;
    // Redacted with room of its own, so it hides its own repeats; then only a share of what it
    // taught is kept for the response.
    const requestKnown = new KnownValues(known);
    try {
      body = redactBodyText(
        'request.postData',
        str(given.text) ?? '',
        type,
        { base64, undecoded: undecoded.includes('request body'), cut: meta.cut.request },
        requestKnown,
      );
    } catch {
      body = { text: undefined, records: [], leftOut: true };
    }
    known.share('request body', REQUEST_BODY_SHARE, () => {
      for (const value of requestKnown.list(0, Infinity)) known.add(value);
    });
    if (requestKnown.full) known.markFull();
    records.push(...body.records);
    if (body.notScanned) notScanned.push(body.notScanned);
    if (body.text === undefined) {
      leftOut += 1;
      notes.push("The request body was left out: it couldn't be redacted.");
      postData = { mimeType: type, text: '' };
    } else {
      postData = {
        mimeType: type,
        text: body.text,
        ...(base64 ? { _encoding: 'base64' } : {}),
        // Rebuilt from the redacted text, never copied.
        ...(isFormEncoded(type) && !base64
          ? { params: formFields(body.text).map(({ name, value }) => ({ name, value })) }
          : {}),
      };
    }
  }

  // The response body.
  const givenContent = isObject(response.content) ? response.content : {};
  const responseType = mediaType(responseHeaders.headers, givenContent.mimeType);
  const content: Json = { size: num(givenContent.size) ?? 0, mimeType: responseType };
  let responseText: string | undefined;
  let unreadable = false;
  try {
    responseText = str(givenContent.text);
  } catch {
    unreadable = true;
  }
  if (responseText !== undefined || unreadable) {
    const base64 = givenContent.encoding === 'base64';
    let body: Body;
    try {
      if (responseText === undefined) throw new Error('unreadable');
      body = redactBodyText(
        'response.content',
        responseText,
        responseType,
        { base64, undecoded: undecoded.includes('response body'), cut: meta.cut.response },
        known,
      );
    } catch {
      body = { text: undefined, records: [], leftOut: true };
    }
    records.push(...body.records);
    if (body.notScanned) notScanned.push(body.notScanned);
    if (body.text === undefined) {
      leftOut += 1;
      notes.push("The response body was left out: it couldn't be redacted.");
    } else {
      content.text = body.text;
      if (base64) content.encoding = 'base64';
    }
  }
  if (typeof givenContent.compression === 'number') content.compression = givenContent.compression;

  // WebSocket messages.
  let messages: Json[] | undefined;
  if (Array.isArray(entry._webSocketMessages)) {
    const base64Frames = new Set(meta.base64Frames);
    const cutFrames = new Set(meta.cutFrames ?? []);
    let framesNotScanned = 0;
    let framesLeftOut = 0;
    messages = [];
    entry._webSocketMessages.forEach((message: unknown, index) => {
      if (!isObject(message)) return;
      const opcode = num(message.opcode);
      const data = str(message.data) ?? '';
      const kept = {
        type: hideOptional(str(message.type)),
        time: num(message.time),
        opcode,
        // Not passed on to the server (harEntry): a fact, kept as true alone.
        ...(message._wirescryNotPassedOn === true ? { _wirescryNotPassedOn: true } : {}),
      };
      // Only its start is written (harEntry): kept as true alone, and not for one left out.
      const cutMark = (body: { leftOut?: boolean }) =>
        message._wirescryCut === true && !body.leftOut ? { _wirescryCut: true } : {};
      try {
        if (opcode === 1) {
          const body = redactBodyText(
            'webSocketMessages',
            data,
            'text/plain',
            // Cut to its first 64 KB: a secret's value may run to the end.
            { base64: base64Frames.has(index), undecoded: false, cut: cutFrames.has(index) },
            known,
          );
          records.push(...body.records);
          if (body.notScanned) framesNotScanned += 1;
          if (body.leftOut) framesLeftOut += 1;
          messages!.push({ ...kept, data: body.text ?? '', ...cutMark(body) });
        } else {
          // Binary: not checked by text's rules, and left out as a binary body is.
          framesNotScanned += 1;
          const body = redactBodyText(
            'webSocketMessages',
            data,
            'application/octet-stream',
            { base64: true, undecoded: false, cut: cutFrames.has(index), binary: true },
            known,
          );
          if (body.leftOut) framesLeftOut += 1;
          messages!.push({ ...kept, data: body.text ?? '', ...cutMark(body) });
        }
      } catch {
        framesLeftOut += 1;
        messages!.push({ ...kept, data: '' });
      }
    });
    if (framesNotScanned > 0)
      notScanned.push({ in: 'webSocketMessages', notScanned: 'binary', count: framesNotScanned });
    if (framesLeftOut > 0) {
      leftOut += framesLeftOut;
      notes.push(
        framesLeftOut === 1
          ? "1 WebSocket message was left out: it couldn't be redacted."
          : `${framesLeftOut} WebSocket messages were left out: they couldn't be redacted.`,
      );
    }
  }

  // Last, so a value this entry's bodies taught is hidden in its URL and headers too.
  const redactedUrl = scan('request.url', url.url);
  const givenMethod = str(request.method);
  const method = givenMethod === undefined ? undefined : scan('request.method', givenMethod);
  const finalHeaders = (name: string, from: ReturnType<typeof side>) => ({
    headers: scanHeaders(`${name}.headers`, from.headers),
    trailers: from.trailers && scanHeaders(`${name}.trailers`, from.trailers),
  });
  const requestFinal = finalHeaders('request', requestHeaders);
  const responseFinal = finalHeaders('response', responseHeaders);
  // Read from the Content-Type before the bodies taught anything.
  if (postData) postData.mimeType = hide(str(postData.mimeType) ?? '');
  content.mimeType = hide(responseType);

  // Wirescry's own messages, which can quote a URL or an error.
  const givenFailure = isObject(entry._wirescryFailure) ? entry._wirescryFailure : undefined;
  const failure = givenFailure
    ? {
        kind: hideOptional(str(givenFailure.kind)),
        code: sweep('failure', givenFailure.code),
        message: sweep('failure', givenFailure.message),
        ...(givenFailure.detail !== undefined ? { detail: sweep('failure', givenFailure.detail) } : {}),
        ...(typeof givenFailure.partial === 'boolean' ? { partial: givenFailure.partial } : {}),
      }
    : undefined;
  const comment = [sweep('comment', entry.comment), ...notes].filter((c) => c).join(' ');

  // Records joined by where and what, and the not-scanned notes.
  const joined: EntryRecord[] = [];
  for (const given of records) {
    // A name can hold the secret itself (`X-Auth-<token>`).
    const record = given.name === undefined ? given : { ...given, name: hide(given.name) };
    const same = joined.find((r) => r.in === record.in && r.name === record.name && r.kind === record.kind);
    if (same) same.count += record.count;
    else joined.push({ ...record });
  }
  const values = joined.reduce((sum, r) => sum + r.count, 0);

  const redactedRequest: Json = {
    method,
    url: redactedUrl,
    httpVersion: hideOptional(str(request.httpVersion)),
    cookies: [],
    headers: toHar(requestFinal.headers),
    ...(requestFinal.trailers ? { _trailers: toHar(requestFinal.trailers) } : {}),
    queryString: queryString(redactedUrl),
    ...(postData ? { postData } : {}),
    headersSize: num(request.headersSize) ?? -1,
    bodySize: num(request.bodySize) ?? -1,
  };
  const redactedResponse: Json = {
    status: num(response.status) ?? 0,
    statusText: sweep('response.statusText', response.statusText) ?? '',
    httpVersion: hideOptional(str(response.httpVersion)),
    cookies: [],
    headers: toHar(responseFinal.headers),
    ...(responseFinal.trailers ? { _trailers: toHar(responseFinal.trailers) } : {}),
    content,
    redirectURL: headerValue(responseFinal.headers, 'location') ?? '',
    headersSize: num(response.headersSize) ?? -1,
    bodySize: num(response.bodySize) ?? -1,
  };
  const timings = isObject(entry.timings) ? entry.timings : {};
  const out: Json = {
    startedDateTime: hideOptional(str(entry.startedDateTime)),
    time: num(entry.time) ?? 0,
    request: redactedRequest,
    response: redactedResponse,
    cache: {},
    timings: Object.fromEntries(
      ['blocked', 'dns', 'connect', 'ssl', 'send', 'wait', 'receive'].map((k) => [k, num(timings[k]) ?? -1]),
    ),
  };
  if (entry._error !== undefined) out._error = sweep('error', entry._error);
  if (failure) out._wirescryFailure = failure;
  if (entry._wirescryRule !== undefined) out._wirescryRule = sweep('rule', entry._wirescryRule);
  // Which bodies end where they were cut: true or nothing, never anything else from the entry.
  if (isObject(entry._wirescryCut)) {
    const sides = {
      ...(entry._wirescryCut.request === true ? { request: true } : {}),
      ...(entry._wirescryCut.response === true ? { response: true } : {}),
    };
    if (Object.keys(sides).length > 0) out._wirescryCut = sides;
  }
  // A device's label and Wirescry's own ID for it: kept, less any known value in them.
  if (isObject(entry._wirescrySource)) {
    const { kind, id, label } = entry._wirescrySource;
    out._wirescrySource = {
      kind: hideOptional(str(kind)),
      id: hideOptional(str(id)),
      label: hideOptional(str(label)),
    };
  }
  // Bodies still encoded are left out (see redactBodyText), so none is written as received.
  if (messages) {
    out._resourceType = 'websocket';
    out._webSocketMessages = messages;
  }
  if (typeof entry._wirescryDroppedMessages === 'number')
    out._wirescryDroppedMessages = entry._wirescryDroppedMessages;
  if (comment) out.comment = comment;
  if (joined.length > 0 || notScanned.length > 0) out._wirescryRedactions = [...joined, ...notScanned];
  return { entry: out, values, notScanned: notScanned.reduce((sum, r) => sum + r.count, 0), leftOut };
}
