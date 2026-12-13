/**
 * Requests the proxy couldn't read: Node's HTTP parser or Mockttp refused them, answered them
 * itself (400 or 431) and reported a `client-error` event instead of the usual request events.
 * This turns that event into a Traffic entry, or says it isn't worth one.
 *
 * Everything in the event is a guess from bytes that weren't valid HTTP: any field may be missing,
 * very long, or not text at all (a port probe, an SSH banner). So nothing here trusts it.
 */
import type * as mockttp from 'mockttp';
import { describeInvalidRequest, targetWithoutUserInfo, type ExchangeFailure } from '../shared/failure';
import type { ExchangeDetail, ExchangeSource, Header } from '../shared/api';
import { isLoopbackHost } from './upstream-target';
import { domainToASCII, domainToUnicode } from 'node:url';
import { INVISIBLE } from '../shared/visible';

/** Mockttp's event, with the reason Wirescry's patch adds ("client error reasons"). */
export type ClientErrorEvent = mockttp.ClientError & { errorMessage?: string };

/** An HTTP method: a token, as RFC 9110 defines one, of a sensible length. */
const METHOD = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,32}$/;

/** The most of a path kept. A real one is far shorter; Node allows 16 KB for the whole head. */
export const MAX_PATH = 2000;

/** The most header bytes kept (names and values together), as Node accepts for a whole head. */
export const MAX_HEADER_BYTES = 16 * 1024;

/** The longest host kept: a DNS name is at most 253 characters, plus a port. */
const MAX_HOST = 260;

// Control characters (C0, DEL and C1), which a guess at a binary packet is full of, and the other
// characters a person doesn't see (INVISIBLE: bidi controls, zero-width characters, soft hyphens,
// tag characters, separators), which could make a row show something other than what was sent.
// A request Node parsed (refused later by Mockttp) and an HTTP/2 request carry their bytes one to
// a character, so bytes 0x80 to 0x9F arrive as C1 controls; Mockttp's own guess reads headers as
// UTF-8, so any character can arrive.
const HIDDEN_SOURCE = `[\\u0000-\\u001f\\u007f-\\u009f]|${INVISIBLE.source}`;
// Not global: test() on a global regex keeps where it stopped, and the next test starts there.
const HIDDEN = new RegExp(HIDDEN_SOURCE, 'u');
const HIDDEN_ALL = new RegExp(HIDDEN_SOURCE, 'gu');

const clean = (text: string): string => text.replace(HIDDEN_ALL, '\uFFFD');

// Not global, as HIDDEN.
const NOT_ASCII = /[\u0080-\u{10ffff}]/u;
/** Every character outside ASCII, to replace. */
const ALL_NOT_ASCII = new RegExp(NOT_ASCII.source, 'gu');
// After the scheme: URL skips any slashes and backslashes before the host.
const PERCENT_IN_AUTHORITY = /^https?:[/\\]*[^/?#\\]*%/i;

const header = (headers: Header[], name: string): string | undefined =>
  headers.find(([n]) => n.toLowerCase() === name)?.[1];

/** A header's value as it came, uncleaned: Mockttp's raw pairs. */
function rawHeader(raw: unknown, name: string): string | undefined {
  if (!Array.isArray(raw)) return undefined;
  for (const pair of raw) {
    if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[0].toLowerCase() === name) {
      return typeof pair[1] === 'string' ? pair[1] : undefined;
    }
  }
  return undefined;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Text from the request line or a header comes one byte to a character (latin1). Bytes outside
 * ASCII that are valid UTF-8 are read back as UTF-8, as they were sent: "café" in UTF-8 arrives as
 * "cafÃ©", which isn't the name the client meant (and punycode of it is another name). Bytes that
 * aren't valid UTF-8 (a lone latin1 é) are left as they came.
 */
function asSent(text: string): string {
  if (!NOT_ASCII.test(text) || /[\u0100-\u{10ffff}]/u.test(text)) return text;
  try {
    return UTF8.decode(Buffer.from(text, 'latin1'));
  } catch {
    return text;
  }
}

const ABSOLUTE = /^https?:\/\//i;

/**
 * Whether URL parsers disagree on a URL's host, so that it can't be shown. A browser's parser ends
 * the authority at a backslash too, and one that follows the URL standard (RFC 3986) doesn't: in
 * `http://user:pw\@a.test/x` one reads the host "user" (and the port "pw"), the other a.test with
 * the user details "user:pw\". Only an "@" after the backslash, before the next `/`, `?` or `#`,
 * makes them disagree; without one, both read the host that ends at the backslash.
 */
function hostInDoubt(url: string): boolean {
  // A browser skips every slash and backslash after the scheme, so its host can follow three
  // slashes, or two and a backslash. The other parser puts backslashes before the host in the user
  // details (`http://\\user:pw@a.test`): with none after the host's start, both read the host after
  // the "@".
  const authority = /^https?:[/\\]*([^/?#]*)/i.exec(url)?.[1] ?? '';
  const backslash = authority.indexOf('\\');
  return backslash >= 0 && authority.indexOf('@', backslash) >= 0;
}

/**
 * Whether `hostname`, Mockttp's destination, is the one it read from a URL whose host is in doubt.
 * Mockttp reads a URL's host only when there is no tunnel and no Host header, as what follows the
 * "//" up to the first `/`, `\`, `?` or `#` ("user" in `http://user\@a.test/x`, user details and
 * port included), and gives its name without the port.
 */
function fromDoubtfulUrl(url: string, hostname: string): boolean {
  if (!hostInDoubt(url)) return false;
  const read = (/^https?:[/\\]*([^/\\?#]*)/i.exec(url)?.[1] ?? '').toLowerCase();
  const name = hostname.toLowerCase();
  return [name, `[${name}]`].some((form) => read === form || read.startsWith(`${form}:`));
}

/** The host Mockttp joined into `url`, built from it and `target`: what is between them. */
function hostJoinedTo(url: string, target: string): string | undefined {
  const rest = url.replace(ABSOLUTE, '');
  const path = target.startsWith('/') ? target : `/${target}`;
  return rest.endsWith(path) ? rest.slice(0, rest.length - path.length) : undefined;
}

/** The raw headers as text pairs, cleaned, keeping at most MAX_HEADER_BYTES. */
function keptHeaders(raw: unknown): { headers: Header[]; cut: boolean } {
  const headers: Header[] = [];
  let bytes = 0;
  if (!Array.isArray(raw)) return { headers, cut: false };
  for (const pair of raw) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue;
    const name = clean(pair[0]);
    const value = clean(typeof pair[1] === 'string' ? pair[1] : '');
    bytes += Buffer.byteLength(name) + Buffer.byteLength(value);
    if (bytes > MAX_HEADER_BYTES) return { headers, cut: true };
    headers.push([name, value]);
  }
  return { headers, cut: false };
}

/**
 * A host as a row may show it: without spaces or hidden characters, of a sensible length, and in a
 * form that can't read as another host. Undefined when it isn't one.
 */
function usableHost(sent: string | undefined): string | undefined {
  const host = sent === undefined ? undefined : asSent(sent);
  // Spaces, hidden characters (Mockttp puts a Host header's value in the URL it gives, uncleaned,
  // so a bidi control there could make the row show another host), or a URL's other parts, in the
  // name or in the port's ASCII: not a host. The Host header's own value, cleaned, is tried next.
  if (!host || host.length > MAX_HOST) return undefined;
  // The name, and the port after its last colon (after the brackets of an IPv6 address).
  const colon = host.startsWith('[') ? host.indexOf(']') + 1 : host.lastIndexOf(':');
  // Characters outside ASCII in the port are shown as U+FFFD (below), so only its ASCII is checked
  // here: a header's bytes come as latin1, and a UTF-8 digit's can read as a no-break space
  // (\u0660, D9 A0) or a control, which left a refused request with no row.
  const checked = colon > 0 ? host.slice(0, colon) + host.slice(colon).replace(ALL_NOT_ASCII, '') : host;
  if (/[\s/\\?#@]/.test(checked) || HIDDEN.test(checked)) return undefined;
  // No name before the port (":80", as Mockttp gives for http:///p): no host.
  if (colon === 0 && host.startsWith(':')) return undefined;
  const name = colon > 0 ? host.slice(0, colon) : host;
  const rawPort = colon > 0 ? host.slice(colon) : '';
  if (rawPort && !rawPort.startsWith(':')) return undefined;
  // Brackets with nothing in them: no name.
  if (name === '[]') return undefined;
  // A port that isn't a number is often why the request was refused, so it's shown; but
  // characters outside ASCII in it are shown as U+FFFD, so it can't hold a name that reads as
  // another ("x:g\u043e\u043egle.com").
  const port = rawPort.replace(ALL_NOT_ASCII, '\uFFFD');
  // A % escape is no part of a name, and URL reads "%67oogle.com" as google.com.
  if (name.includes('%')) return undefined;
  // ASCII, or ASCII and U+FFFD where a hidden character was: as it is.
  if (!NOT_ASCII.test(name.replaceAll('\uFFFD', ''))) return name + port;
  // A name outside ASCII as punycode, which no other name has: Cyrillic "g\u043e\u043egle.com"
  // looks like google.com, and shows as xn--ggle-55da.com. Only a name that comes back from
  // punycode as it was sent: IDNA maps some characters a person sees to others ("gººgle.com", full-width
  // "ｇｏｏｇｌｅ.com" and "google。com" are all google.com), and such a name is no host to show.
  // IDNA refuses U+FFFD, so a name with one as well as other characters outside ASCII is none.
  const ascii = domainToASCII(name);
  // Compared composed (NFC), as IDNA composes: a Mac may send "café" as e and a combining accent.
  const composed = name.normalize('NFC').toLowerCase();
  return ascii && domainToUnicode(ascii) === composed ? ascii + port : undefined;
}

/**
 * A Host or :authority header's host. Its value as it came when that is UTF-8 outside ASCII (cleaning
 * would have broken its bytes), or else cleaned, as the row shows other headers.
 */
function headerHost(raw: unknown, headers: Header[], name: string): string | undefined {
  const value = rawHeader(raw, name);
  return value !== undefined && asSent(value) !== value
    ? usableHost(value)
    : usableHost(header(headers, name));
}

interface Parsed {
  method: string;
  protocol: 'http' | 'https';
  host: string;
  path: string;
  httpVersion: string;
  headers: Header[];
  headersCut: boolean;
}

/**
 * An absolute http(s) URL read as Wirescry reads one: parsed (`absolute`), or its parts as sent
 * (`unparsed`) when it doesn't parse, or would read as another one parsed.
 */
function readUrl(rawUrl: string): {
  absolute?: URL;
  unparsed?: { scheme: string; host: string; path: string };
} {
  let absolute: URL | undefined;
  // An absolute URL that doesn't parse (a port that isn't a number, or is out of range) is
  // often why the request was refused: keep its parts as sent.
  let unparsed: { scheme: string; host: string; path: string } | undefined;
  if (/^https?:\/\//i.test(rawUrl) && hostInDoubt(rawUrl)) {
    // Parsers don't agree on its host: its parts as sent, with no host to show.
    const scheme = rawUrl.slice(0, rawUrl.indexOf(':')).toLowerCase();
    unparsed = { scheme, host: '', path: '/' };
  } else if (/^https?:\/\//i.test(rawUrl)) {
    try {
      // URL drops some hidden characters from a host (a soft hyphen, a zero-width space), tabs and
      // newlines anywhere, and extra slashes before the host, so a URL sent with one would show as
      // another without it. It also maps characters a person sees to others in a host: "gººgle.com"
      // and full-width "ｇｏｏｇｌｅ.com" both become google.com, and it reads % escapes in a host
      // ("%67oogle.com"). So a URL with a hidden or non-ASCII character, or a % before its path, is
      // kept as sent, as one that doesn't parse is, and cleaned; usableHost decides on its host.
      if (HIDDEN.test(rawUrl) || NOT_ASCII.test(rawUrl) || PERCENT_IN_AUTHORITY.test(rawUrl)) {
        throw new Error('not as sent');
      }
      absolute = new URL(rawUrl);
    } catch {
      // As URL parsers do, a backslash also ends the authority and stands for a slash in the
      // path (not the query), and user details before an @ aren't part of the host.
      const parts = /^(https?):\/\/([^/\\?#]*)([^?#]*)([^#]*)/i.exec(rawUrl);
      if (parts) {
        const authority = parts[2]!;
        unparsed = {
          scheme: parts[1]!.toLowerCase(),
          host: authority.slice(authority.lastIndexOf('@') + 1),
          path: parts[3]!.replace(/\\/g, '/') + parts[4]!,
        };
      }
    }
  }
  return { absolute, unparsed };
}

/** What can be read of the request, or undefined when that isn't enough to show it. */
export function parseClientError(event: ClientErrorEvent): Parsed | undefined {
  const request = event.request;
  if (!request || typeof request !== 'object') return undefined;
  const { headers, cut } = keptHeaders(request.rawHeaders);
  const method = typeof request.method === 'string' ? request.method : header(headers, ':method');
  if (!method || !METHOD.test(method)) return undefined;

  // Mockttp gives the request target as sent for its path (Wirescry's patch "target as sent").
  const target = typeof request.path === 'string' ? request.path : undefined;
  const rawUrl = typeof request.url === 'string' ? request.url : '';
  const { absolute, unparsed } = readUrl(rawUrl);
  const destination = request.destination;
  // For a target that is a path, Mockttp builds the URL from the host it found (the Host header's,
  // or a tunnel's), joined in as it is: one that is empty, or has a character that ends a URL's
  // host ("u@x.test", "x.test\\evil", "[::1]/evil"), then reads as another host and a path never
  // sent. Such a URL says nothing: no host from it, and the path as sent.
  const built = target !== undefined && !ABSOLUTE.test(target) && ABSOLUTE.test(rawUrl);
  const joinedHost = built ? hostJoinedTo(rawUrl, target) : undefined;
  const unreadable = built && (!joinedHost || /[\\/?#@]/.test(joinedHost));
  const urlHost = unreadable ? undefined : (usableHost(absolute?.host) ?? usableHost(unparsed?.host));
  // A URL whose own host isn't usable (a % escape, a look-alike) gets another host, a guess, and
  // its path would read as a path on that host: the path is /. Unless Mockttp built the URL itself
  // from the Host header, for a request sent with a path: the row's host is then that header's (the
  // destination's, the URL's, is as unusable).
  const pathFromOtherHost =
    urlHost === undefined && (absolute !== undefined || unparsed !== undefined) && !built;
  const host =
    urlHost ??
    headerHost(request.rawHeaders, headers, 'host') ??
    headerHost(request.rawHeaders, headers, ':authority') ??
    (destination && typeof destination.hostname === 'string' && !fromDoubtfulUrl(rawUrl, destination.hostname)
      ? usableHost(
          typeof destination.port === 'number'
            ? `${destination.hostname}:${destination.port}`
            : destination.hostname,
        )
      : undefined);
  if (!host) return undefined;

  const scheme =
    absolute?.protocol.slice(0, -1) ?? unparsed?.scheme ?? request.protocol ?? header(headers, ':scheme');
  const protocol = scheme === 'https' ? 'https' : 'http';
  // A target that is neither a path nor an http(s) URL, which Node refused (`http:/user:pw@a.test/x`,
  // `user:pw@a.test/x`), shows as a path: without its user name and password, as in the reason (see
  // targetWithoutUserInfo). Only the path shown: the host is decided from it as sent, as
  // taking them out can make it read as another URL (`x@http://evil.test/`).
  const shownTarget = target !== undefined && built ? targetWithoutUserInfo(target) : target;
  const shown =
    // (Built from a host that can be read, Mockttp's URL ends with the target.)
    built && !unreadable
      ? readUrl(rawUrl.slice(0, rawUrl.length - target!.length) + shownTarget)
      : { absolute, unparsed };
  const rawPath = unreadable
    ? `${shownTarget!.startsWith('/') ? '' : '/'}${shownTarget!}`
    : shown.absolute
      ? `${shown.absolute.pathname}${shown.absolute.search}`
      : shown.unparsed
        ? shown.unparsed.path.startsWith('?')
          ? `/${shown.unparsed.path}`
          : shown.unparsed.path
        : rawUrl.startsWith('/')
          ? rawUrl
          : (header(headers, ':path') ?? '/');
  const path = pathFromOtherHost ? '/' : clean(rawPath.startsWith('/') ? rawPath : '/').slice(0, MAX_PATH);
  // Mockttp gives whatever follows "HTTP/" in the request line, which may be anything: a tab and
  // text after it would show as part of the protocol.
  const version =
    typeof request.httpVersion === 'string' && /^\d(\.\d)?$/.test(request.httpVersion)
      ? request.httpVersion
      : '1.1';
  return {
    method,
    protocol,
    host,
    path,
    httpVersion: version === '2' ? '2.0' : version,
    headers,
    headersCut: cut,
  };
}

/** Errors Node's parser finds in a request's body, after its head was read. */
const BODY_ERRORS = new Set([
  'HPE_INVALID_CHUNK_SIZE',
  'HPE_CHUNK_EXTENSIONS_OVERFLOW',
  'HPE_INVALID_EOF_STATE',
  'HPE_LF_EXPECTED',
  'HPE_CR_EXPECTED',
  'HPE_STRICT',
]);

/** True for an error in a request's body: part of a request already under way, not a new one. */
export function isBodyError(code: unknown): boolean {
  return typeof code === 'string' && BODY_ERRORS.has(code);
}

/** What the client got back, as Traffic shows it. */
export interface InvalidAnswer {
  failure: ExchangeFailure;
  /** The status Mockttp (or Wirescry's patch) answered with; unset when it couldn't answer. */
  status?: number;
  statusMessage?: string;
  responseHeaders?: Header[];
}

/**
 * The failure and the answer for an event, for a new entry or (`partway`) for the rest of one
 * already in Traffic.
 */
export function invalidAnswer(event: ClientErrorEvent, headersCut = false, partway = false): InvalidAnswer {
  const code = typeof event.errorCode === 'string' ? event.errorCode : undefined;
  const message = typeof event.errorMessage === 'string' ? event.errorMessage : undefined;
  const described = describeInvalidRequest(code, message, partway);
  // Said after the reason, not in the detail: that's Node's own text, shown as code.
  // A head too large that Wirescry's cap didn't cut may still be missing headers: Node stops at
  // 16 KB of request line and headers together, and a head that came in more than one read ends
  // part way through (at a whole line, by Wirescry's patch). A long URL can leave them all there.
  // For a head too large, the same note whether or not Wirescry's cap cut what was kept: where
  // Node's reads ended decides that, and a header too large to keep is left out whole, so "only
  // the first 16 KB" could be said with a few bytes shown.
  const note =
    code === 'HPE_HEADER_OVERFLOW'
      ? " Headers after its first 16 KB aren't shown."
      : headersCut
        ? ' Only the first 16 KB of its headers are shown.'
        : '';
  const failure: ExchangeFailure = note ? { ...described, message: described.message + note } : described;
  const response = event.response;
  if (response && response !== 'aborted' && typeof response.statusCode === 'number') {
    return {
      failure,
      status: response.statusCode,
      statusMessage: response.statusMessage,
      responseHeaders: keptHeaders(response.rawHeaders).headers,
    };
  }
  // Wirescry's patch ("HTTP/2 requests it cannot read") answers these 400 after Mockttp reports
  // them as aborted.
  const httpVersion = event.request?.httpVersion;
  if ((httpVersion === '2' || httpVersion === '2.0') && code === 'PREPROCESSING_FAILED') {
    return { failure, status: 400, statusMessage: '' };
  }
  return { failure };
}

/** A new Traffic entry for the event, or undefined when there's too little to show. */
export function invalidExchange(
  event: ClientErrorEvent,
  options: { now: number; startTimestamp: number; source?: ExchangeSource },
): ExchangeDetail | undefined {
  const parsed = parseClientError(event);
  if (!parsed) return undefined;
  const answer = invalidAnswer(event, parsed.headersCut);
  const id = typeof event.request.id === 'string' ? event.request.id : undefined;
  if (!id) return undefined;
  const destination = event.request.destination;
  const remote = event.request.remoteIpAddress;
  return {
    summary: {
      ...(options.source ? { source: { ...options.source } } : {}),
      id,
      method: parsed.method,
      protocol: parsed.protocol,
      httpVersion: parsed.httpVersion,
      host: parsed.host,
      path: parsed.path,
      url: `${parsed.protocol}://${parsed.host}${parsed.path}`,
      // When the event came. Mockttp's start is the connection's (or the last request's on it),
      // which can be minutes earlier; so there's no duration either.
      startedAt: options.now,
      failure: answer.failure,
      ...(answer.status !== undefined
        ? { status: answer.status, statusMessage: answer.statusMessage, responseSize: 0 }
        : {}),
    },
    requestHeaders: parsed.headers,
    ...(answer.responseHeaders ? { responseHeaders: answer.responseHeaders } : {}),
    timing: { startTimestamp: options.startTimestamp },
    // Mockttp takes the hostname from the Host header as sent, uncleaned: kept only when usable,
    // in the form a row shows (punycode for a name outside ASCII).
    // Not one Mockttp read from a URL whose host parsers disagree on: that's no host either.
    ...(destination &&
    typeof destination.hostname === 'string' &&
    typeof destination.port === 'number' &&
    !fromDoubtfulUrl(typeof event.request.url === 'string' ? event.request.url : '', destination.hostname)
      ? (() => {
          const hostname = usableHost(destination.hostname);
          return hostname ? { destination: { hostname, port: destination.port } } : {};
        })()
      : {}),
    ...(typeof remote === 'string' && isLoopbackHost(remote) ? { fromThisComputer: true as const } : {}),
  };
}
