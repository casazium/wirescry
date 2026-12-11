import type { UrlUserInfo } from './api';
import { INVISIBLE } from './visible';

/** Why an exchange didn't get a response from the real server. */
export type FailureKind =
  | 'dns'
  | 'refused'
  | 'tls'
  | 'timeout'
  | 'reset'
  | 'unreachable'
  | 'client-closed'
  | 'rule'
  | 'blocked'
  | 'invalid'
  | 'other';

export interface ExchangeFailure {
  kind: FailureKind;
  /** The underlying error code, e.g. `ENOTFOUND`. */
  code: string;
  /** A plain-language explanation. */
  message: string;
  /** The original error message, if there was one. */
  detail?: string;
  /** True if the server had started responding before the connection broke. */
  partial?: boolean;
}

export const FAILURE_LABELS: Record<FailureKind, string> = {
  dns: 'DNS',
  refused: 'Refused',
  tls: 'TLS',
  timeout: 'Timeout',
  reset: 'Reset',
  unreachable: 'No route',
  'client-closed': 'Closed',
  rule: 'Rule',
  blocked: 'Blocked',
  invalid: 'Invalid',
  other: 'Failed',
};

const TLS_EXPLANATIONS: Record<string, string> = {
  CERT_HAS_EXPIRED: "the server's certificate has expired",
  CERT_NOT_YET_VALID: "the server's certificate isn't valid yet",
  DEPTH_ZERO_SELF_SIGNED_CERT: 'the server uses a self-signed certificate',
  SELF_SIGNED_CERT_IN_CHAIN: "the server's certificate chain includes an untrusted self-signed certificate",
  UNABLE_TO_GET_ISSUER_CERT: "the server's certificate was issued by an unknown authority",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "the server's certificate was issued by an unknown authority",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "the server's certificate can't be verified",
  ERR_TLS_CERT_ALTNAME_INVALID: "the server's certificate is for a different hostname",
  CERT_REVOKED: "the server's certificate has been revoked",
};

/**
 * Turns an upstream error code into a kind and an explanation.
 * `target` is the host (and port) the proxy tried to reach.
 */
export function describeFailure(code: string, target: string, detail?: string): ExchangeFailure {
  const make = (kind: FailureKind, message: string): ExchangeFailure => ({
    kind,
    code,
    message,
    detail: usefulDetail(detail, code),
  });
  switch (code) {
    case 'ENOTFOUND':
      return make('dns', `Couldn't find ${target}: the DNS lookup found no such host.`);
    case 'EAI_AGAIN':
      return make('dns', `Couldn't look up ${target}: DNS didn't answer. The network may be offline.`);
    case 'ECONNREFUSED':
      return make('refused', `${target} refused the connection. Nothing is listening on that port.`);
    case 'ETIMEDOUT':
    case 'ESOCKETTIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return make('timeout', `Timed out connecting to ${target}.`);
    case 'ECONNRESET':
    case 'EPIPE':
    case 'ERR_STREAM_PREMATURE_CLOSE':
      return make('reset', `${target} closed the connection unexpectedly.`);
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
    case 'EADDRNOTAVAIL':
      return make('unreachable', `Can't reach ${target}: there's no network route to it.`);
    case 'CLIENT_CLOSED':
      return make('client-closed', 'The client closed the connection before the response arrived.');
  }
  const tls = TLS_EXPLANATIONS[code];
  if (tls) return make('tls', `TLS failed with ${target}: ${tls}.`);
  if (code.startsWith('ERR_SSL_') || code.startsWith('ERR_TLS_') || code === 'EPROTO') {
    return make('tls', `TLS failed with ${target}.`);
  }
  return make('other', `The request to ${target} failed (${code}).`);
}

/**
 * Drops error text that says nothing more than the code, e.g. a bare "AggregateError"
 * (Node's error when every address of a host failed) or the code itself.
 */
function usefulDetail(detail: string | undefined, code: string): string | undefined {
  const text = detail?.trim();
  if (!text || text === code || /^[A-Za-z]*Error$/.test(text)) return undefined;
  return text;
}

/**
 * For a response that started arriving and then broke off: the server's connection
 * broke, or (`CLIENT_CLOSED`) the client closed its own.
 */
export function describePartialFailure(code: string, target: string, detail?: string): ExchangeFailure {
  return {
    ...describeFailure(code, target, detail),
    message:
      code === 'CLIENT_CLOSED'
        ? 'The client closed the connection part way through the response.'
        : `The connection to ${target} broke part way through the response (${code}).`,
    partial: true,
  };
}

/**
 * A request still waiting for its response on an HTTP/1 connection that Wirescry closed, because
 * what the client sent after it on that connection couldn't be read (Node answers that with 400 or
 * 431 and closes the connection). Not the client closing it. `partial`: the response had started.
 */
export function describeClosedAfterInvalid(partial: boolean): ExchangeFailure {
  const why = "what the client sent after this request, on the same connection, couldn't be read";
  return {
    kind: 'other',
    code: 'CLOSED_AFTER_INVALID',
    message: partial
      ? `Wirescry closed the connection part way through the response: ${why}.`
      : `Wirescry closed the connection before the response arrived: ${why}.`,
    ...(partial ? { partial: true } : {}),
  };
}

/** Reads the error code from Mockttp's `passthrough-error:CODE` tag, if present. */
export function upstreamErrorCode(tags: readonly string[]): string | undefined {
  return tags.find((t) => t.startsWith('passthrough-error:'))?.slice('passthrough-error:'.length);
}

/** The switch that lets a device reach this computer and its local networks, as the UI names it. */
export const LOCAL_ACCESS_SWITCH = 'Let this device reach this computer and its local networks';

/**
 * A device's request that Wirescry didn't send, because `address` (what `target` resolved to)
 * is this computer or on its local networks (`description`, e.g. "a private network address").
 */
export function describeBlocked(target: string, address: string, description: string): ExchangeFailure {
  return {
    kind: 'blocked',
    code: 'BLOCKED',
    message:
      `Wirescry didn't send this request: ${target} is ${address}, ${description}. Devices can't reach ` +
      `this computer or its local networks unless you turn on "${LOCAL_ACCESS_SWITCH}".`,
  };
}

/** A request that a rule ended without a response, e.g. a "close connection" mock rule. */
export function describeRuleEnded(label: string): ExchangeFailure {
  return {
    kind: 'rule',
    code: 'RULE',
    message: `The rule "${label}" ended this request without a response.`,
  };
}

/** Why Wirescry couldn't read a request, by the error code Node or Mockttp gave. */
const INVALID_REASONS: Record<string, string> = {
  HPE_INVALID_METHOD: "its method isn't valid HTTP",
  HPE_INVALID_URL: "its URL isn't valid",
  HPE_INVALID_VERSION: "its HTTP version isn't valid",
  HPE_INVALID_HEADER_TOKEN: "a header has a character HTTP doesn't allow",
  HPE_INVALID_CONSTANT: "it isn't valid HTTP",
  HPE_LF_EXPECTED: "its line endings aren't valid HTTP",
  HPE_CR_EXPECTED: "its line endings aren't valid HTTP",
  HPE_HEADER_OVERFLOW: 'its headers are larger than 16 KB, the most Wirescry accepts',
  HPE_INVALID_CONTENT_LENGTH: "its Content-Length isn't valid",
  HPE_UNEXPECTED_CONTENT_LENGTH: 'it has both Content-Length and Transfer-Encoding',
  HPE_INVALID_TRANSFER_ENCODING: "its Transfer-Encoding isn't valid",
  HPE_INVALID_CHUNK_SIZE: "its body's chunk sizes aren't valid",
  HPE_CHUNK_EXTENSIONS_OVERFLOW: "its body's chunk extensions are too long",
  ERR_HTTP2_ERROR: "the client agreed to use HTTP/2, then didn't",
};

/** Codes for a request whose destination couldn't be worked out (its host, port or scheme). */
const UNROUTABLE = new Set(['PREPROCESSING_FAILED', 'ERR_INVALID_URL']);

/**
 * The most of an error's own text that is quoted in a reason or shown as its detail. Mockttp's
 * message can quote what the client sent (a whole URL, or a Host header's value), which may be as
 * long as the request's head.
 */
export const MAX_QUOTED = 200;

// Control characters (C0, DEL and C1) and the other characters a person doesn't see (INVISIBLE),
// as Traffic replaces them in an Invalid row's path and headers.
const HIDDEN = new RegExp(`[\\u0000-\\u001f\\u007f-\\u009f]|${INVISIBLE.source}`, 'gu');
// The same, but for text that may have lines: tabs and line breaks (CR, LF) are kept. INVISIBLE is
// every other control character already.
const HIDDEN_KEEPING_LINES = new RegExp(`(?!\\r)(?:${INVISIBLE.source})`, 'gu');

/**
 * `text` with each character a person doesn't see replaced with U+FFFD, for text shown in
 * Wirescry's own words, such as a failure's message, so none can hide part of it or reorder it.
 * With `keepLines`, tabs and line breaks stay.
 */
export function withoutHidden(text: string, keepLines = false): string {
  return text.replace(keepLines ? HIDDEN_KEEPING_LINES : HIDDEN, '\uFFFD');
}

/** Mockttp's messages that quote the request target as sent. */
const QUOTES_TARGET = /^(Invalid request path|Ambiguous request URL): /;
/**
 * A scheme and the slashes after it, as a URL starts: any number of `/` or `\`, so an empty
 * authority (`ftp:///user:pw@host`) doesn't hide the one after it.
 */
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]{0,31}:[/\\]+/;

/**
 * A request target with the user name and password (`user:password@`) taken out. An Invalid row
 * shows a target the proxy couldn't read as text, in its path or its reason, where they would read
 * as part of it; Wirescry didn't send it on. (An ordinary row's URL has them taken out too: see
 * `urlUserInfo`.)
 *
 * The target's authority, after a scheme and the slashes after it (or from its start, with none),
 * ends at the next `/`, `?` or `#`; everything up to its last `@` goes. Where a parser would end it
 * sooner (a `\`), more is taken out, never less.
 */
export function targetWithoutUserInfo(target: string): string {
  const from = SCHEME.exec(target)?.[0].length ?? 0;
  const rest = target.slice(from);
  const end = rest.search(/[/?#]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  const at = authority.lastIndexOf('@');
  return at < 0 ? target : `${target.slice(0, from)}${rest.slice(at + 1)}`;
}

/**
 * A captured URL with its user name and password (`user:password@`) taken out, and which of them it
 * had. Wirescry sends a server only the URL's path (as a client does without a proxy), so a row
 * shows the URL without them, and says the client put them there. Some clients do (Java's,
 * Python's urllib); curl and Go send them as an Authorization header instead. (Python's also puts
 * them in Host, which is sent as it came, and masked.)
 *
 * The authority ends at `/`, `?`, `#` or `\`, as a URL parser reads http, https, ws and wss URLs:
 * after a `\` an @ is the path's, so the host shown is the one the request went to.
 */
export function urlUserInfo(url: string): { url: string; userInfo?: UrlUserInfo } {
  const from = SCHEME.exec(url)?.[0].length ?? 0;
  const rest = url.slice(from);
  const end = rest.search(/[/?#\\]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  const at = authority.lastIndexOf('@');
  if (at < 0) return { url };
  const info = authority.slice(0, at);
  const colon = info.indexOf(':');
  const user = colon < 0 ? info : info.slice(0, colon);
  const password = colon < 0 ? '' : info.slice(colon + 1);
  const userInfo: UrlUserInfo | undefined =
    user && password ? 'both' : user ? 'user' : password ? 'password' : undefined;
  return { url: url.slice(0, from) + rest.slice(at + 1), ...(userInfo ? { userInfo } : {}) };
}

/** Mockttp's message, with the user name and password taken out of the target it quotes. */
function withoutUserInfo(text: string): string {
  const quote = QUOTES_TARGET.exec(text);
  return quote ? `${quote[0]}${targetWithoutUserInfo(text.slice(quote[0].length))}` : text;
}

/** An error's text as it may be shown: hidden characters replaced, cut (with "…") if too long. */
function quotable(text: string): string {
  const chars = Array.from(withoutHidden(text));
  return chars.length > MAX_QUOTED ? `${chars.slice(0, MAX_QUOTED).join('')}…` : chars.join('');
}

/**
 * A request Wirescry couldn't read, so it wasn't sent on: Node's parser or Mockttp refused it.
 * `detail` is the error's own message, when Mockttp gave it. `partway`: only the rest of the
 * request couldn't be read (its body), so some of it may have been sent.
 */
export function describeInvalidRequest(
  code: string | undefined,
  detail?: string,
  partway = false,
): ExchangeFailure {
  let text = detail?.trim() || undefined;
  const known = code ? INVALID_REASONS[code] : undefined;
  // Node 26's legacy URL check names the URL, then the problem: "The argument 'url' <url>.
  // Received 'Invalid port in url'". Only the problem is shown: it must read like one, so the
  // client's URL is never quoted, should Node ever swap the two. (Node 24 doesn't throw there,
  // and the request fails later as ERR_INVALID_URL.)
  const badUrl =
    code === 'ERR_INVALID_ARG_VALUE' && text
      ? /^The argument 'url'[^]*Received '(Invalid [^':/@?#]+)'$/.exec(text)
      : null;
  if (badUrl) text = badUrl[1];
  // Before it's cut, so no part of a user name or password is left.
  if (text) text = withoutUserInfo(text);
  // Only now: the check above reads Node's whole message, which names the URL first.
  if (text) text = quotable(text);
  const unroutable = !known && !!code && (UNROUTABLE.has(code) || !!badUrl);
  const reason =
    known ??
    (unroutable
      ? `its destination isn't valid${text ? ` (${text})` : ''}`
      : `it isn't valid HTTP${code ? ` (${code})` : ''}`);
  // Where the message already quotes the error's text, it isn't repeated as the detail.
  const shownDetail = unroutable ? undefined : usefulDetail(text, code ?? '');
  return {
    kind: 'invalid',
    code: code || 'UNKNOWN',
    message: partway
      ? `Wirescry couldn't read the rest of this request, so it stopped there: ${reason}.`
      : `Wirescry couldn't read this request, so it didn't send it on: ${reason}.`,
    ...(shownDetail ? { detail: shownDetail } : {}),
  };
}
