/** Marks the first parts of the patch (HTTP/2 responses passed on from a server). */
export const MARKER: string;
/** Marks the part for callback replies, added later. */
export const CALLBACK_MARKER: string;
/** Marks the parts for requests offering an upgrade other than WebSocket, in both files. */
export const UPGRADE_MARKER: string;
/** Marks the parts that record a response's headers as Node sends them (UTILS_TARGET). */
export const TRACK_MARKER: string;
/** Marks the parts that leave out per-connection headers over HTTP/2, in TARGET and UTILS_TARGET. */
export const CONNECTION_MARKER: string;
/** Marks the part that lets Wirescry choose the proxy's listening address (LISTEN_TARGET). */
export const LISTEN_MARKER: string;
/** Marks the part that takes an IPv6 host's brackets off for upstream TLS (PASSTHROUGH_TARGET). */
export const IPV6_TLS_MARKER: string;
/** Marks the parts for certificates for a tunnel's host when the client names none (SERVER_TARGET, CERT_TARGET). */
export const TUNNEL_CERT_MARKER: string;
/** Marks the part that reads "[::1]" with no port as an address (URL_TARGET). */
export const IPV6_HOST_MARKER: string;
/** Marks the part that checks both ends of a connection for a loop (SOCKET_TARGET). */
export const SOCKET_LOOP_MARKER: string;
/** Marks the parts that check a WebSocket for a loop (WS_TARGET). */
export const WS_LOOP_MARKER: string;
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
/** The same for URL_TARGET. */
export const URL_MARKERS: readonly string[];
/** The same for SOCKET_TARGET. */
export const SOCKET_MARKERS: readonly string[];
/** The same for WS_TARGET. */
export const WS_MARKERS: readonly string[];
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
/** The parts for URL_TARGET. */
export const URL_EDITS: ReadonlyArray<Edit>;
/** The parts for SOCKET_TARGET. */
export const SOCKET_EDITS: ReadonlyArray<Edit>;
/** The parts for WS_TARGET. */
export const WS_EDITS: ReadonlyArray<Edit>;
/** The patched files, relative to Mockttp's package folder. */
export const TARGET: string;
export const SERVER_TARGET: string;
export const UTILS_TARGET: string;
export const LISTEN_TARGET: string;
export const CERT_TARGET: string;
export const PASSTHROUGH_TARGET: string;
export const URL_TARGET: string;
export const SOCKET_TARGET: string;
export const WS_TARGET: string;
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
