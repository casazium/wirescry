/** Marks the part for callback replies, added later. */
export const CALLBACK_MARKER: string;
/** Marks the part for replies passed on through a rule with beforeResponse (TARGET). */
export const BEFORE_RESPONSE_MARKER: string;
/** Marks that the beforeResponse part keeps trailers that follow an empty body. */
export const TRAILERS_MARKER: string;
/** Marks the parts for requests offering an upgrade other than WebSocket, in both files. */
export const UPGRADE_MARKER: string;
/** Marks the parts that leave out per-connection headers over HTTP/2, in TARGET and UTILS_TARGET. */
export const CONNECTION_MARKER: string;
/** Marks the part that lets Wirescry choose the proxy's listening address (LISTEN_TARGET). */
export const LISTEN_MARKER: string;
/** Marks the part that resets an HTTP/2 request Mockttp can't read (LISTEN_TARGET). */
export const H2_RESET_MARKER: string;
/** Marks the parts that pass on why a request couldn't be read (LISTEN_TARGET). */
export const CLIENT_ERROR_REASON_MARKER: string;
/** Marks the part that reads an IPv6 authority without brackets, with a port (URL_TARGET). */
export const IPV6_AUTHORITY_MARKER: string;
/** Marks the part that takes an IPv6 host's brackets off for upstream TLS (PASSTHROUGH_TARGET). */
export const IPV6_TLS_MARKER: string;
/** Marks the parts for certificates for a tunnel's host when the client names none (SERVER_TARGET, CERT_TARGET). */
export const TUNNEL_CERT_MARKER: string;
/** Marks the part that checks both ends of a connection for a loop (SOCKET_TARGET). */
export const SOCKET_LOOP_MARKER: string;
/** Marks the parts that check a WebSocket for a loop (WS_TARGET). */
export const WS_LOOP_MARKER: string;
export const WS_BACKPRESSURE_MARKER: string;
export const WS_BACKPRESSURE_HELPER: string;
/** Marks the part that gives what a client sent last time to reach the server (WS_TARGET). */
export const WS_CLOSE_MARKER: string;
export const WS_NOT_PASSED_ON_MARKER: string;
export const HEADERS_LATIN1_MARKER: string;
export const HOST_AS_SENT_MARKER: string;
export const WS_NOT_PASSED_ON_KEY: string;
/** How long that may take, in ms. */
export const WS_CLOSE_TIMEOUT: number;
export const WS_HIGH: number;
export const WS_LOW: number;
export const WS_OVERHEAD: number;
/** Marks the part that passes on an upstream proxy's refusal (EXCHANGE_TARGET). */
export const PROXY_REFUSAL_MARKER: string;
/** Marks the parts that keep a request head's chunks for a client error (SERVER_TARGET). */
export const WHOLE_HEAD_MARKER: string;
/** Marks the part that reads a refused request's first line one byte to a character (UTILS_TARGET). */
export const REQUEST_LINE_MARKER: string;
/** Marks the part that keeps a refused request's URL when its Host has no valid port (UTILS_TARGET). */
export const HOST_PORT_MARKER: string;
/** Marks the part that gives a refused request's target as sent for its path (UTILS_TARGET). */
export const TARGET_PATH_MARKER: string;
/** Marks the part that takes a port only when it is ASCII digits (URL_TARGET). */
export const STRICT_PORT_MARKER: string;
/** Marks the part of the patch that takes a port only from 1 to 65535. */
export const PORT_RANGE_MARKER: string;
/** Marks the part that refuses a port outside 1 to 65535 in a URL a rule gives. */
export const EFFECTIVE_PORT_MARKER: string;
/** Marks the parts that send a head early one byte to a character (UTILS_TARGET, TARGET, EXCHANGE_TARGET, WS_TARGET). */
export const FLUSH_AS_SENT_MARKER: string;
/** The helper UTILS_EDITS adds, which sends a head early one byte to a character. */
export const FLUSH_AS_SENT_HELPER: string;
/** Marks the parts that read a callback's body only up to its own limit (TARGET, UTILS_TARGET). */
export const BOUNDED_BODY_MARKER: string;
/** The helper UTILS_EDITS adds, which reads a response body for beforeResponse up to a limit. */
export const BOUNDED_BODY_HELPER: string;
/** The code SERVER_EDITS inserts to keep request heads' chunks. */
export const WHOLE_HEAD_HELPER: string;
/** Every part's marker in TARGET: the packaging check needs them all. */
export const MARKERS: readonly string[];
/** The same for SERVER_TARGET. */
export const SERVER_MARKERS: readonly string[];
/** The same for UTILS_TARGET. */
export const UTILS_MARKERS: readonly string[];
/** The same for LISTEN_TARGET. */
export const LISTEN_MARKERS: readonly string[];
/** The same for CERT_TARGET. */
export const CERT_MARKERS: readonly string[];
/** The same for PASSTHROUGH_TARGET. */
export const PASSTHROUGH_MARKERS: readonly string[];
/** The same for SOCKET_TARGET. */
export const SOCKET_MARKERS: readonly string[];
/** The same for WS_TARGET. */
export const WS_MARKERS: readonly string[];
/** The same for EXCHANGE_TARGET. */
export const EXCHANGE_MARKERS: readonly string[];
/** One part of the patch: text found exactly once in Mockttp's file, what replaces it, and text only that part has. */
export interface Edit {
  name: string;
  tag: string;
  find: string;
  replace: string;
}
/** The parts for TARGET. */
export const EDITS: ReadonlyArray<Edit>;
/** The parts for SERVER_TARGET. */
export const SERVER_EDITS: ReadonlyArray<Edit>;
/** The parts for UTILS_TARGET. */
export const UTILS_EDITS: ReadonlyArray<Edit>;
/** The parts for LISTEN_TARGET. */
export const LISTEN_EDITS: ReadonlyArray<Edit>;
/** The parts for CERT_TARGET. */
export const CERT_EDITS: ReadonlyArray<Edit>;
/** The parts for PASSTHROUGH_TARGET. */
export const PASSTHROUGH_EDITS: ReadonlyArray<Edit>;
/** The parts for SOCKET_TARGET. */
export const SOCKET_EDITS: ReadonlyArray<Edit>;
/** The parts for WS_TARGET. */
export const WS_EDITS: ReadonlyArray<Edit>;
/** The parts for EXCHANGE_TARGET. */
export const EXCHANGE_EDITS: ReadonlyArray<Edit>;
/** The patched files, relative to Mockttp's package folder. */
export const TARGET: string;
export const SERVER_TARGET: string;
export const UTILS_TARGET: string;
export const LISTEN_TARGET: string;
export const CERT_TARGET: string;
export const PASSTHROUGH_TARGET: string;
export const SOCKET_TARGET: string;
export const WS_TARGET: string;
export const EXCHANGE_TARGET: string;
/** The code of wirescryDropConnectionHeaders, as added to UTILS_TARGET. */
export const CONNECTION_HELPER: string;
/** The code of wirescryDropUpgradeOffer, as added to TARGET. */
export const UPGRADE_HELPER: string;
/**
 * Applies the parts not yet there to the file's text (TARGET's parts unless others are given), or
 * throws naming the part that no longer fits.
 */
export function patchText(text: string, edits?: ReadonlyArray<Edit>, target?: string): string;
/** Patches Mockttp in the given package folder: all its files, or none. */
export function patchMockttp(packageDir: string): 'patched' | 'already patched';
/** The same for URL_TARGET. */
export const URL_MARKERS: readonly string[];
/** The parts for URL_TARGET. */
export const URL_EDITS: ReadonlyArray<Edit>;
export const URL_TARGET: string;
