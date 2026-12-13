// Checks before packaging that Mockttp has Wirescry's patch (scripts/patch-mockttp.mjs, run by
// npm install's postinstall): an install with --ignore-scripts would skip it silently.

const fs = require('node:fs');
const path = require('node:path');

/** Each patched file, relative to Mockttp's package folder, and the markers it must hold. */
const MOCKTTP_PATCHED_FILES = {
  // MARKERS in scripts/patch-mockttp.mjs.
  'dist/rules/requests/request-step-impls.js': [
    'Wirescry patch: headers-only HTTP/2 callback replies',
    'Wirescry patch: headers-only HTTP/2 replies after beforeResponse',
    'Wirescry patch: trailers after an empty body',
    'Wirescry patch: non-WebSocket upgrade offers',
    'Wirescry patch: early heads as latin1',
    'Wirescry patch: bounded callback bodies',
  ],
  // SERVER_MARKERS.
  'dist/server/http-combo-server.js': [
    'Wirescry patch: non-WebSocket upgrade offers',
    'Wirescry patch: certificates for unnamed tunnels',
    'Wirescry patch: whole heads for client errors',
  ],
  // UTILS_MARKERS.
  'dist/util/request-utils.js': [
    'Wirescry patch: HTTP/2 per-connection headers',
    'Wirescry patch: request line as latin1',
    'Wirescry patch: header values as latin1',
    'Wirescry patch: URL despite a bad Host port',
    'Wirescry patch: Host as sent in UTF-8',
    'Wirescry patch: target as sent',
    'Wirescry patch: early heads as latin1',
    'Wirescry patch: bounded callback bodies',
  ],
  // LISTEN_MARKERS.
  'dist/server/mockttp-server.js': [
    'Wirescry patch: listening address',
    'Wirescry patch: HTTP/2 requests it cannot read',
    'Wirescry patch: client error reasons',
    'Wirescry patch: WebSocket messages not passed on',
  ],
  // URL_MARKERS.
  'dist/util/url.js': [
    'Wirescry patch: IPv6 authority with a port',
    'Wirescry patch: ports are digits',
    'Wirescry patch: ports in range',
    'Wirescry patch: URL ports in range',
  ],
  // CERT_MARKERS.
  'dist/util/certificates.js': ['Wirescry patch: certificates for unnamed tunnels'],
  // PASSTHROUGH_MARKERS.
  'dist/rules/passthrough-handling.js': [
    'Wirescry patch: IPv6 upstream TLS host',
    'Wirescry patch: Host as sent in UTF-8',
  ],
  // SOCKET_MARKERS.
  'dist/util/socket-util.js': ['Wirescry patch: loops by both ends'],
  // WS_MARKERS.
  'dist/rules/websockets/websocket-step-impls.js': [
    'Wirescry patch: WebSocket loops',
    'Wirescry patch: WebSocket backpressure',
    'Wirescry patch: WebSocket close timeout',
    'Wirescry patch: WebSocket messages not passed on',
    'Wirescry patch: early heads as latin1',
  ],
  // EXCHANGE_MARKERS.
  'dist/rules/upstream/h1-exchange.js': [
    'Wirescry patch: upstream proxy refusals',
    'Wirescry patch: early heads as latin1',
  ],
};

/** Throws unless every patched file in Mockttp's package folder holds all its markers. */
function checkMockttpPatched(packageDir) {
  for (const [file, markers] of Object.entries(MOCKTTP_PATCHED_FILES)) {
    const text = fs.readFileSync(path.join(packageDir, file), 'utf8');
    if (!markers.every((marker) => text.includes(marker))) {
      throw new Error('Mockttp is not patched. Run `node scripts/patch-mockttp.mjs` (npm install runs it).');
    }
  }
}

module.exports = { MOCKTTP_PATCHED_FILES, checkMockttpPatched };
