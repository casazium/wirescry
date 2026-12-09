/**
 * Requests the proxy couldn't read: Node's HTTP parser or Mockttp refused them, answered them
 * itself (400 or 431) and reported a `client-error` event instead of the usual request events.
 * This turns that event into a Traffic entry, or says it isn't worth one.
 *
 * Everything in the event is a guess from bytes that weren't valid HTTP: any field may be missing,
 * very long, or not text at all (a port probe, an SSH banner). So nothing here trusts it.
 */
import type * as mockttp from 'mockttp';
import { describeInvalidRequest, type ExchangeFailure } from '../shared/failure';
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
// After the scheme: URL skips any slashes and backslashes before the host.
const PERCENT_IN_AUTHORITY = /^https?:[/\\]*[^/?#\\]*%/i;

const header = (headers: Header[], name: string): string | undefined =>
  headers.find(([n]) => n.toLowerCase() === name)?.[1];

// Mockttp's form of a host that could be IPv6, which it puts in brackets with a port.
const IPV6_LITERAL_FORM = /^[0-9a-fA-F.]*:[0-9a-fA-F:.]*(%.+)?$/;

/**
 * The host, if Mockttp built `url` from the request's destination and path, as it does for a request
 * sent with a path: its host is the destination written Mockttp's way (in brackets if it could be
 * IPv6, without the scheme's default port), and the rest is the path as sent.
 */
function builtByMockttp(url: string, request: ClientErrorEvent['request']): string | undefined {
  const { destination, protocol, path } = request;
  if (!destination || typeof path !== 'string') return undefined;
  // (Any other port or scheme, or a name already in brackets, can't match: the path is then /.)
  // Inside a tunnel the destination is the tunnel's, and a URL sent naming that host matches too:
  // the row is then the one a request sent with a path gives there.
  const name = IPV6_LITERAL_FORM.test(destination.hostname)
    ? `[${destination.hostname}]`
    : destination.hostname;
  const port = destination.port === (protocol === 'https' ? 443 : 80) ? '' : `:${destination.port}`;
  const host = `${name}${port}`;
  return url === `${protocol}://${host}${path.startsWith('/') ? '' : '/'}${path}` ? host : undefined;
}

/**
 * An absolute URL from the first / after its host, or undefined. (A URL whose host Mockttp ends at a
 * backslash, ? or # can't match the URL Mockttp builds from its host: that always has a / there.)
 */
function pathOfAbsolute(url: string): string | undefined {
  const scheme = /^https?:\/\//i.exec(url);
  const at = scheme ? url.indexOf('/', scheme[0].length) : -1;
  return at === -1 ? undefined : url.slice(at);
}

/** A header's value as sent, before cleaning: the first, if there are more. */
function rawHeader(raw: unknown, name: string): string | undefined {
  if (!Array.isArray(raw)) return undefined;
  const pair: unknown = raw.find(
    (p: unknown) => Array.isArray(p) && typeof p[0] === 'string' && p[0].toLowerCase() === name,
  );
  return Array.isArray(pair) && typeof pair[1] === 'string' ? pair[1] : undefined;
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
function usableHost(host: string | undefined): string | undefined {
  // Spaces, hidden characters (Mockttp puts a Host header's value in the URL it gives, uncleaned,
  // so a bidi control there could make the row show another host), or a URL's other parts: not a
  // host. The Host header's own value, cleaned, is tried next.
  if (!host || host.length > MAX_HOST || /[\s/\\?#@]/.test(host) || HIDDEN.test(host)) return undefined;
  // The name, and the port after its last colon (after the brackets of an IPv6 address).
  const colon = host.startsWith('[') ? host.indexOf(']') + 1 : host.lastIndexOf(':');
  // No name before the port (":80", as Mockttp gives for http:///p): no host.
  if (colon === 0 && host.startsWith(':')) return undefined;
  const name = colon > 0 ? host.slice(0, colon) : host;
  const rawPort = colon > 0 ? host.slice(colon) : '';
  if (rawPort && !rawPort.startsWith(':')) return undefined;
  // A port that isn't a number is often why the request was refused, so it's shown; but
  // characters outside ASCII in it are shown as U+FFFD, so it can't hold a name that reads as
  // another ("x:g\u043e\u043egle.com").
  const port = rawPort.replace(/[\u0080-\u{10ffff}]/gu, '\uFFFD');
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

interface Parsed {
  method: string;
  protocol: 'http' | 'https';
  host: string;
  path: string;
  httpVersion: string;
  headers: Header[];
  headersCut: boolean;
}

/** What can be read of the request, or undefined when that isn't enough to show it. */
export function parseClientError(event: ClientErrorEvent): Parsed | undefined {
  const request = event.request;
  if (!request || typeof request !== 'object') return undefined;
  const { headers, cut } = keptHeaders(request.rawHeaders);
  const method = typeof request.method === 'string' ? request.method : header(headers, ':method');
  if (!method || !METHOD.test(method)) return undefined;

  const rawUrl = typeof request.url === 'string' ? request.url : '';
  let absolute: URL | undefined;
  // An absolute URL that doesn't parse (a port that isn't a number, or is out of range) is
  // often why the request was refused: keep its parts as sent.
  let unparsed: { scheme: string; host: string; path: string } | undefined;
  if (/^https?:\/\//i.test(rawUrl)) {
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
  const destination = request.destination;
  // Mockttp builds the URL of a request sent with a path from its destination (the Host header's
  // host, or a tunnel's), joined in as it is. A host with a character that ends a URL's host
  // ("u@x.test", "[::1]\\evil"), or none, then reads as another host and a path never sent, so
  // such a URL says nothing: no host from it, and the path as sent. Mockttp's own form of the host
  // isn't always the header's ("[::1]\\evil" gains ":80"), so a URL that starts with the Host header
  // as sent counts as built from it too.
  const sentHost = rawHeader(request.rawHeaders, 'host');
  // With no Host header (or an empty one), Mockttp takes its destination from a URL the client sent, which so matches
  // what Mockttp would build. Such a URL's path is the path Mockttp gives; that of a URL built from
  // a tunnel's host with a / in it ("tun.test/evil") isn't.
  const sentAbsolute =
    !sentHost && typeof request.path === 'string' && pathOfAbsolute(rawUrl) === request.path;
  const builtHost = sentAbsolute ? undefined : builtByMockttp(rawUrl, request);
  const joinedHost =
    builtHost ??
    (sentHost && rawUrl.startsWith(`${String(request.protocol)}://${sentHost}`) ? sentHost : undefined);
  const unreadable = joinedHost !== undefined && (joinedHost === '' || /[\\/?#@]/.test(joinedHost));
  const urlHost = unreadable ? undefined : (usableHost(absolute?.host) ?? usableHost(unparsed?.host));
  // A URL whose own host isn't usable (a % escape, a look-alike) gets another host, a guess, and
  // its path would read as a path on that host: the path is /. Unless Mockttp built the URL itself
  // from the Host header, for a request sent with a path: the row's host is then that header's (the
  // destination's, the URL's, is as unusable).
  const pathFromOtherHost =
    urlHost === undefined && (absolute !== undefined || unparsed !== undefined) && builtHost === undefined;
  const host =
    urlHost ??
    usableHost(header(headers, 'host')) ??
    usableHost(header(headers, ':authority')) ??
    (destination && typeof destination.hostname === 'string'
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
  const rawPath = unreadable
    ? typeof request.path === 'string'
      ? request.path
      : '/'
    : absolute
      ? `${absolute.pathname}${absolute.search}`
      : unparsed
        ? unparsed.path.startsWith('?')
          ? `/${unparsed.path}`
          : unparsed.path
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
  const note = headersCut
    ? ' Only the first 16 KB of its headers are shown.'
    : code === 'HPE_HEADER_OVERFLOW'
      ? " Headers after its first 16 KB aren't shown."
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
    ...(destination && typeof destination.hostname === 'string' && typeof destination.port === 'number'
      ? (() => {
          const hostname = usableHost(destination.hostname);
          return hostname ? { destination: { hostname, port: destination.port } } : {};
        })()
      : {}),
    ...(typeof remote === 'string' && isLoopbackHost(remote) ? { fromThisComputer: true as const } : {}),
  };
}
