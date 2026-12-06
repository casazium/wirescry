#!/usr/bin/env node
// Patches Mockttp after install, until the fix is in a Mockttp release.
//
// The bug: when a server ends an HTTP/2 response with its headers alone, Mockttp passes it on as
// headers, then a separate end of stream. That means the same thing in HTTP, but gRPC sends most
// errors exactly this way ("Trailers-Only"), and gRPC clients (Go, Node, Java) then ignore the
// status and report INTERNAL instead. The patch sends the headers and the end together.
// A reply made by a rule's callback (plugins' rules, a breakpoint's reply) with no body and no
// trailers is split the same way, and is sent the same way too, as Mockttp's fix for it does
// (httptoolkit/mockttp#232): set the status and headers, then end(). That fix also records the
// headers of such a reply correctly, which the parts for dist/util/request-utils.js do here.
//
// A second bug: Node marks a request with an Upgrade header and "upgrade" in Connection as an
// upgrade, and Mockttp handles all of those as WebSockets. A plain-http request may offer another protocol, though:
// Apache HttpClient 5.6 sends "Upgrade: TLS/1.2" on every one, curl --http2 "Upgrade: h2c". A
// server that ignores the offer answers as usual, and Mockttp passed that answer on with its
// "Transfer-Encoding: chunked" header but the body no longer in chunks, which clients can't read
// ("Bad chunk header"). The patch sends only WebSocket upgrades that way (Node's
// shouldUpgradeCallback, from Node 24.9), so the rest are ordinary requests, recorded as sent;
// and it doesn't pass their offer on, as a proxy shouldn't (it's for one connection only).
//
// A third bug: over HTTP/2 a rule's reply (a mock, a file, a plugin's or a breakpoint's reply) with
// a header that applies to one connection only, such as Transfer-Encoding or Keep-Alive, never
// finished. HTTP/2 forbids those (RFC 9113, section 8.2.2). Node takes them as they're set but
// refuses them as it sends the head, and keeps them, so Mockttp's own error reply failed the same
// way; in trailers, Node's refusal was an uncaught error, which stopped Wirescry's backend. The
// patch leaves them out of HTTP/2 heads and trailers.
//
// A fourth: Node 24.23 and 26.14 refuse a TLS host name with "[" or "]" unless it's an IP address,
// and Mockttp gave its upstream TLS options an IPv6 host as written in a URL, "[::1]". So HTTPS to
// an IPv6 address through the proxy failed ("Host contains a forbidden host code point"). The
// patch takes the brackets off for TLS only, so Node checks the certificate against the address.
// Over HTTP/2 to the server, Mockttp's HTTP/2 client then builds "https://::1:443", which isn't a
// URL, so a request to an IPv6 address goes to the server over HTTP/1.1. And a Host header of
// "[::1]" with no port was split at the address's own last colon; the patch splits only after "]".
//
// A fifth: Mockttp makes a certificate for the host a client names in TLS (SNI), and clients name
// none for an IP address, so HTTPS to https://127.0.0.1 or https://[::1] got Mockttp's default
// certificate, for "localhost", and strict clients (curl, Node, Python, Java) refused it. The patch
// makes one for the host the client asked the proxy for (CONNECT or SOCKS) when the client names
// none, with an IP address as an IP address, not a DNS name.
//
// A sixth: Mockttp refuses a request as a loop when it comes from the same address and port as one
// of its own connections to a server. On Linux one local port can serve connections to different
// places at once, so a client's connection to the proxy and Mockttp's own to a server on the same
// computer can share one, and the client's call failed ("Passthrough loop detected"). The patch
// counts a loop only when the other ends match too: the client's connection reaches the address
// and port Mockttp's own connection went to. When a socket doesn't say, the check is as before.
// One loop it no longer catches: a firewall rule (iptables REDIRECT, pf rdr) that sends Mockttp's
// own connection to a server back to the proxy changes where it arrives, so the ends differ.
// Wirescry sets up no such rule.
//
// A seventh: Mockttp checks for a loop only in its HTTP pass-through, not its WebSocket one, so a
// WebSocket sent to the proxy's own port was passed to itself without end (thousands a second,
// until local ports ran out). The patch keeps Mockttp's own WebSocket connections to servers in one
// set, and refuses an incoming WebSocket that is one of them coming back, with the same error as
// HTTP (the both-ends check above). One set for the whole file, shared by every Mockttp server in
// this process: Mockttp makes WebSocket steps without running their constructor, so a field set
// there would never exist, and a loop can come back through a different rule (the Docker host
// one). So a WebSocket one of Wirescry's proxies passes straight to another's port (the main proxy
// to a device listener) is refused there too, with the loop error.
//
// Run by `postinstall`. Safe to run again. Fails the install if Mockttp's code has changed so the
// patch no longer fits: check whether the new Mockttp already has the fix, and remove this script
// (and the postinstall entry) if so; otherwise update the patch.
//
// Usage: node scripts/patch-mockttp.mjs [path to Mockttp's package folder]

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MARKER = 'Wirescry patch: headers-only HTTP/2 responses';
/** Marks the part for callback replies, added later: an install patched before has MARKER only. */
export const CALLBACK_MARKER = 'Wirescry patch: headers-only HTTP/2 callback replies';
/** Marks the parts for requests offering an upgrade other than WebSocket, in both files. */
export const UPGRADE_MARKER = 'Wirescry patch: non-WebSocket upgrade offers';
/** Marks the parts that record a response's headers as Node sends them (UTILS_TARGET). */
export const TRACK_MARKER = 'Wirescry patch: recorded response headers';
/** Marks the parts that leave out per-connection headers over HTTP/2, in TARGET and UTILS_TARGET. */
export const CONNECTION_MARKER = 'Wirescry patch: HTTP/2 per-connection headers';
/** Marks the part that lets Wirescry choose the proxy's listening address (LISTEN_TARGET). */
export const LISTEN_MARKER = 'Wirescry patch: listening address';
/** Marks the part that takes an IPv6 host's brackets off for upstream TLS (PASSTHROUGH_TARGET). */
export const IPV6_TLS_MARKER = 'Wirescry patch: IPv6 upstream TLS host';
/** Marks the parts for certificates for a tunnel's host when the client names none (SERVER_TARGET, CERT_TARGET). */
export const TUNNEL_CERT_MARKER = 'Wirescry patch: certificates for unnamed tunnels';
/** Marks the part that reads "[::1]" with no port as an address (URL_TARGET). */
export const IPV6_HOST_MARKER = 'Wirescry patch: IPv6 host with no port';
/** Marks the part that checks both ends of a connection for a loop (SOCKET_TARGET). */
export const SOCKET_LOOP_MARKER = 'Wirescry patch: loops by both ends';
/** Marks the parts that check a WebSocket for a loop (WS_TARGET). */
export const WS_LOOP_MARKER = 'Wirescry patch: WebSocket loops';

export const UPGRADE_HELPER = `
// ${UPGRADE_MARKER} (scripts/patch-mockttp.mjs in Wirescry).
// The headers to pass on for a request that offered an upgrade (its Connection names "upgrade"):
// without Upgrade, and HTTP2-Settings if Connection names it too, and without those names in
// Connection. They're for one connection only. Anything else is passed on as it was.
function wirescryDropUpgradeOffer(rawHeaders) {
    const named = rawHeaders
        .filter(([name]) => String(name).toLowerCase() === 'connection')
        .flatMap(([, value]) => String(value).split(','))
        .map((token) => token.trim().toLowerCase());
    if (!named.includes('upgrade'))
        return rawHeaders;
    const offer = named.includes('http2-settings') ? ['upgrade', 'http2-settings'] : ['upgrade'];
    return rawHeaders.flatMap(([name, value]) => {
        const key = String(name).toLowerCase();
        if (offer.includes(key))
            return [];
        if (key !== 'connection')
            return [[name, value]];
        const kept = String(value).split(',').map((token) => token.trim())
            .filter((token) => token && !offer.includes(token.toLowerCase()));
        return kept.length > 0 ? [[name, kept.join(', ')]] : [];
    });
}
`;

const HELPER = `
// ${MARKER} (scripts/patch-mockttp.mjs in Wirescry).
// Holds back Mockttp's usual writeHead until Node first needs the headers: on end() (an empty body),
// Node then sends them marked as the end of the stream, as the server did; on a first write, as
// usual. The held call is exactly the usual one, so headers are recorded and sent the same way.
function wirescryHeadOnly(response, status, statusMessage, headers) {
    const nodeWriteHead = response.writeHead;
    response.writeHead = function () {
        response.writeHead = nodeWriteHead;
        return (0, request_utils_1.writeHead)(response, status, statusMessage, headers);
    };
}
`;

const CALLBACK_CHECK = `// ${CALLBACK_MARKER}: sends a reply with no body as its head
// alone, marked as the end of the stream, like writeHeadAndEnd in Mockttp's fix
// (httptoolkit/mockttp#232). Returns false, having sent nothing, if a header other than Set-Cookie
// is repeated: Node checks those only as it sends them, inside end(), too late to report a problem.
// The reply then goes the usual way (ending with end(""), where #232 has end(); the same to clients).
// A bad status or header name throws as it's set, so Mockttp reports it as before (1xx with Node's
// own message); a bad value or a per-connection header is dropped by Node, as from writeHead.
function wirescryHeadAndEnd(response, status, headers) {
    const objectHeaders = headers === undefined
        ? {}
        : Array.isArray(headers)
            ? (0, header_utils_1.rawHeadersToObject)(headers)
            : headers;
    const hasRepeatedHeaders = Object.entries(objectHeaders).some(([name, value]) => Array.isArray(value) && value.length > 1 && name.toLowerCase() !== 'set-cookie');
    if (hasRepeatedHeaders)
        return false;
    // HTTP/2 has no status message, so it's dropped here as in writeHead.
    response.statusCode = status;
    for (const [name, value] of Object.entries(objectHeaders)) {
        if (value !== undefined)
            response.setHeader(name, value);
    }
    response.end();
    return true;
}
`;

/**
 * Each edit: text to find (exactly once), what replaces it, and a tag: text only that part has,
 * so a part from another version of this script is noticed instead of patched over.
 */
export const EDITS = [
  {
    name: 'helper',
    tag: `// ${MARKER} (scripts/patch-mockttp.mjs in Wirescry).`,
    find: 'const request_utils_1 = require("../../util/request-utils");\n',
    replace: 'const request_utils_1 = require("../../util/request-utils");\n' + HELPER,
  },
  {
    name: 'detect',
    tag: `                // ${MARKER}: if the server`,
    find: '                (0, request_utils_1.writeHead)(clientRes, serverStatusCode, serverStatusMessage, serverRawHeaders\n',
    replace:
      '                // ' +
      MARKER +
      ': if the server has already ended the stream,\n' +
      "                // don't send the headers yet. Ending the response (when the empty body has been piped) then\n" +
      '                // sends them marked as the end, as the server did; if there is a body after all, its first\n' +
      '                // write sends them as usual. Node marks a client stream ended as soon as END_STREAM\n' +
      '                // arrives, before anyone reads it. (Over a native socket, never before the next frame is\n' +
      "                // read, so trailers that follow headers can't be lost this way.)\n" +
      '                const wirescryHeadersOnly = isH2Downstream && !resBodyOverride && !originalBody &&\n' +
      '                    serverRes.req?._request?._readableState?.ended === true;\n' +
      '                (wirescryHeadersOnly ? wirescryHeadOnly : request_utils_1.writeHead)(clientRes, serverStatusCode, serverStatusMessage, serverRawHeaders\n',
  },
  {
    name: 'callback-check',
    tag: `// ${CALLBACK_MARKER}: sends a reply`,
    find: 'async function writeResponseFromCallback(result, response) {\n',
    replace: CALLBACK_CHECK + 'async function writeResponseFromCallback(result, response) {\n',
  },
  {
    name: 'callback',
    tag: `    // ${CALLBACK_MARKER}: with no body`,
    find:
      '    (0, request_utils_1.writeHead)(response, result.statusCode || 200, result.statusMessage, result.headers);\n' +
      '    if (result.trailers)\n' +
      '        response.addTrailers(result.trailers);\n' +
      '    response.end(result.rawBody || "");\n',
    replace:
      '    // ' +
      CALLBACK_MARKER +
      ': with no body and no trailers, send the headers\n' +
      '    // marked as the end of the stream. end("") would send them first, then a separate end.\n' +
      '    if ((0, request_utils_1.isHttp2)(response) && !result.trailers && !(result.rawBody?.length > 0) &&\n' +
      '        wirescryHeadAndEnd(response, result.statusCode || 200, result.headers)) {\n' +
      '        return;\n' +
      '    }\n' +
      '    (0, request_utils_1.writeHead)(response, result.statusCode || 200, result.statusMessage, result.headers);\n' +
      '    if (result.trailers)\n' +
      '        response.addTrailers(result.trailers);\n' +
      '    response.end(result.rawBody || "");\n',
  },
  {
    name: 'connection-callback',
    tag: `        // ${CONNECTION_MARKER}: left out`,
    find: '        validateCustomHeaders({}, result.headers);\n',
    replace:
      '        validateCustomHeaders({}, result.headers);\n' +
      '        // ' +
      CONNECTION_MARKER +
      ': left out over HTTP/2, here so that a reply\n' +
      "        // with no body (wirescryHeadAndEnd) doesn't have them either. Raw headers become an object,\n" +
      '        // as writeHead makes them over HTTP/2.\n' +
      '        if ((0, request_utils_1.isHttp2)(response))\n' +
      '            result.headers = (0, request_utils_1.wirescryDropConnectionHeaders)(Array.isArray(result.headers)\n' +
      '                ? (0, header_utils_1.rawHeadersToObject)(result.headers)\n' +
      '                : result.headers);\n',
  },
  {
    name: 'upgrade-helper',
    tag: `// ${UPGRADE_MARKER} (scripts/patch-mockttp.mjs in Wirescry).`,
    find: 'function isSerializedBuffer(obj) {\n',
    replace: UPGRADE_HELPER + 'function isSerializedBuffer(obj) {\n',
  },
  {
    name: 'upgrade-forward',
    tag: `        // ${UPGRADE_MARKER}: a request`,
    find: '        let serverReq;\n',
    replace:
      '        // ' +
      UPGRADE_MARKER +
      ': a request that offered an upgrade other than\n' +
      "        // WebSocket comes here as an ordinary request. Its offer isn't passed on: a server that took\n" +
      "        // it would switch protocols on a request that can't. That includes an offer a rule or a\n" +
      '        // breakpoint added.\n' +
      '        rawHeaders = wirescryDropUpgradeOffer(rawHeaders);\n' +
      '        let serverReq;\n',
  },
  {
    name: 'ipv6-no-h2-upstream',
    tag: `        // ${IPV6_TLS_MARKER}: HTTP/1.1`,
    find: "        let shouldTryH2Upstream = isH2Downstream && protocol === 'https:';\n",
    replace:
      `        // ${IPV6_TLS_MARKER}: HTTP/1.1 to an IPv6 address. Mockttp's HTTP/2 client makes its URL\n` +
      '        // from the TLS name or the host, which for an address is "https://::1:443", not a URL.\n' +
      "        let shouldTryH2Upstream = isH2Downstream && protocol === 'https:' && !require('net').isIPv6(hostAddress);\n",
  },
];

/** Mockttp's server setup, where Node's HTTP/1.1 server is made. */
export const SERVER_TARGET = 'dist/server/http-combo-server.js';

/** The edits to SERVER_TARGET. */
export const SERVER_EDITS = [
  {
    name: 'upgrade-websocket-only',
    tag: `            // ${UPGRADE_MARKER}: only`,
    find: '            requireHostHeader: false\n',
    replace:
      '            requireHostHeader: false,\n' +
      '            // ' +
      UPGRADE_MARKER +
      ": only WebSocket upgrades go to Mockttp's\n" +
      '            // upgrade handling, which is for WebSockets alone: an Upgrade of "websocket", in any case,\n' +
      '            // as its WebSocket server requires. Other offers (h2c, TLS/1.2) are ordinary requests, as\n' +
      "            // for any server that doesn't take them. Node still drops a request pipelined after one\n" +
      '            // (clients rarely pipeline), as it did before.\n' +
      "            shouldUpgradeCallback: (req) => String(req.headers.upgrade ?? '').trim().toLowerCase() === 'websocket'\n",
  },
  {
    name: 'tunnel-cert-pass',
    tag: `${TUNNEL_CERT_MARKER}: pass getSecureContext`,
    find: '        analyzeAndMaybePassThroughTls(tlsServer, options.https.tlsPassthrough, options.https.tlsInterceptOnly, options.tlsPassthroughListener);\n',
    replace:
      `        // ${TUNNEL_CERT_MARKER}: pass getSecureContext, for a tunnel whose client names no host.\n` +
      '        analyzeAndMaybePassThroughTls(tlsServer, options.https.tlsPassthrough, options.https.tlsInterceptOnly, options.tlsPassthroughListener, getSecureContext);\n',
  },
  {
    name: 'tunnel-cert-param',
    tag: `// ${TUNNEL_CERT_MARKER}: wirescryContextFor`,
    find: 'function analyzeAndMaybePassThroughTls(server, passthroughList, interceptOnlyList, passthroughListener) {\n',
    replace:
      `// ${TUNNEL_CERT_MARKER}: wirescryContextFor makes the secure context for a host (getSecureContext).\n` +
      'function analyzeAndMaybePassThroughTls(server, passthroughList, interceptOnlyList, passthroughListener, wirescryContextFor) {\n',
  },
  {
    name: 'tunnel-cert-let',
    tag: `        // ${TUNNEL_CERT_MARKER}: set below`,
    find: "    server.on('connection', async (socket) => {\n        try {\n            const helloData",
    replace:
      "    server.on('connection', async (socket) => {\n" +
      `        // ${TUNNEL_CERT_MARKER}: set below when the client names no host.\n` +
      '        let wirescryTunnelHost;\n' +
      '        try {\n' +
      '            const helloData',
  },
  {
    name: 'tunnel-cert-host',
    tag: `            // ${TUNNEL_CERT_MARKER}: the tunnel's host`,
    find: '            socket[socket_extensions_1.TlsClientHello] = helloData;\n',
    replace:
      '            socket[socket_extensions_1.TlsClientHello] = helloData;\n' +
      `            // ${TUNNEL_CERT_MARKER}: the tunnel's host (getDestination gives an IPv6\n` +
      '            // address without brackets), if the client names none, as for an IP address. One it\n' +
      "            // names picks the certificate in SNICallback, so none is made for the tunnel's host.\n" +
      '            if (!sniHostname && upstreamDestination?.hostname) {\n' +
      '                wirescryTunnelHost = upstreamDestination.hostname;\n' +
      '            }\n',
  },
  {
    name: 'tunnel-cert-use',
    tag: `        // ${TUNNEL_CERT_MARKER}: a certificate`,
    find: "        // Didn't match a passthrough hostname - continue with TLS setup\n        tlsConnectionListener.call(server, socket);\n",
    replace:
      "        // Didn't match a passthrough hostname - continue with TLS setup\n" +
      `        // ${TUNNEL_CERT_MARKER}: a certificate for the tunnel's host, not the default one, when\n` +
      "        // the client names no host. Node's TLS server gives each new socket its _sharedCreds, as it\n" +
      '        // makes it, synchronously, so swapping them around that one call reaches that socket only.\n' +
      "        // If the certificate can't be made, or Node has no _sharedCreds, it's the default one as\n" +
      '        // before (if Node kept the field but stopped reading it there, the default one silently;\n' +
      "        // Wirescry's tests would show it). The swapped context has the certificate alone, no\n" +
      '        // tlsServerOptions (Wirescry sets none); a requestCert would need a sessionIdContext.\n' +
      '        let wirescryContext;\n' +
      "        if (wirescryTunnelHost && wirescryContextFor && '_sharedCreds' in server) {\n" +
      '            try {\n' +
      '                wirescryContext = await wirescryContextFor(wirescryTunnelHost);\n' +
      '            }\n' +
      '            catch (e) {\n' +
      "                console.warn(`Couldn't make a certificate for ${wirescryTunnelHost}: ${e?.message ?? e}`);\n" +
      '            }\n' +
      '        }\n' +
      '        if (wirescryContext) {\n' +
      '            const shared = server._sharedCreds;\n' +
      '            server._sharedCreds = wirescryContext;\n' +
      '            try {\n' +
      '                tlsConnectionListener.call(server, socket);\n' +
      '            }\n' +
      '            finally {\n' +
      '                server._sharedCreds = shared;\n' +
      '            }\n' +
      '            return;\n' +
      '        }\n' +
      '        tlsConnectionListener.call(server, socket);\n',
  },
];

/** Mockttp's certificate authority, where it makes a host's certificate. */
export const CERT_TARGET = 'dist/util/certificates.js';

/** The edits to CERT_TARGET: an IP address goes in the certificate as an IP address. */
export const CERT_EDITS = [
  {
    name: 'ip-alt-name',
    tag: `        // ${TUNNEL_CERT_MARKER}: an IP address`,
    find: '        extensions.push(new x509.SubjectAlternativeNameExtension([{ type: "dns", value: domain }], false));\n',
    replace:
      `        // ${TUNNEL_CERT_MARKER}: an IP address as an IP address, which clients check an\n` +
      "        // address against; a DNS name of digits isn't one.\n" +
      "        // An IPv6 address written with a dotted IPv4 tail (::ffff:127.0.0.1) isn't encoded right,\n" +
      '        // so it stays a DNS name, as before.\n' +
      '        extensions.push(new x509.SubjectAlternativeNameExtension([{ type: require("net").isIPv4(domain) || (require("net").isIPv6(domain) && !domain.includes(".")) ? "ip" : "dns", value: domain }], false));\n',
  },
];

/** Mockttp's URL helpers, where a Host header is split into host and port. */
export const URL_TARGET = 'dist/util/url.js';

/** The edits to URL_TARGET. */
export const URL_EDITS = [
  {
    name: 'ipv6-host-no-port',
    tag: `    // ${IPV6_HOST_MARKER}:`,
    find: '    if (lastColonIndex !== -1) {\n',
    replace:
      `    // ${IPV6_HOST_MARKER}: "[::1]" has colons, but no port; one comes after "]".\n` +
      "    if (lastColonIndex !== -1 && lastColonIndex > host.lastIndexOf(']')) {\n",
  },
];

/** Mockttp's socket helpers, where a request is checked for a loop back to Mockttp. */
export const SOCKET_TARGET = 'dist/util/socket-util.js';

/** The edits to SOCKET_TARGET. */
export const SOCKET_EDITS = [
  {
    name: 'loop-both-ends',
    tag: `        // ${SOCKET_LOOP_MARKER}:`,
    find:
      '        return (0, ip_utils_1.normalizeIP)(outgoingSocket.localAddress) === (0, ip_utils_1.normalizeIP)(incomingSocket.remoteAddress) &&\n' +
      '            outgoingSocket.localPort === incomingSocket.remotePort;\n',
    replace:
      `        // ${SOCKET_LOOP_MARKER}: a loop's two ends are both Mockttp's, so the incoming\n` +
      "        // socket's own end is also where the outgoing one went. On Linux a local port can serve\n" +
      "        // connections to different places at once, so a client's port alone can match one of\n" +
      "        // Mockttp's own. A socket that doesn't say where it goes or arrives is checked as before.\n" +
      '        return (0, ip_utils_1.normalizeIP)(outgoingSocket.localAddress) === (0, ip_utils_1.normalizeIP)(incomingSocket.remoteAddress) &&\n' +
      '            outgoingSocket.localPort === incomingSocket.remotePort &&\n' +
      '            (!outgoingSocket.remoteAddress || !outgoingSocket.remotePort || !incomingSocket.localAddress || !incomingSocket.localPort ||\n' +
      '                ((0, ip_utils_1.normalizeIP)(outgoingSocket.remoteAddress) === (0, ip_utils_1.normalizeIP)(incomingSocket.localAddress) &&\n' +
      '                    outgoingSocket.remotePort === incomingSocket.localPort));\n',
  },
];

/** Mockttp's WebSocket steps, where a WebSocket is passed through to its server. */
export const WS_TARGET = 'dist/rules/websockets/websocket-step-impls.js';

/** The edits to WS_TARGET. */
export const WS_EDITS = [
  {
    name: 'ws-loop-set',
    tag: `// ${WS_LOOP_MARKER}: Mockttp's own`,
    find: 'class PassThroughWebSocketStepImpl extends websocket_step_definitions_1.PassThroughWebSocketStep {\n',
    replace:
      `// ${WS_LOOP_MARKER}: Mockttp's own WebSocket connections to servers, to catch one coming\n` +
      '// back. One set for the file, so for every Mockttp server in this process: WebSocket steps are\n' +
      '// made without running their constructor, and a loop may come back through another rule.\n' +
      'const wirescryWebSocketOutgoingSockets = new Set();\n' +
      'class PassThroughWebSocketStepImpl extends websocket_step_definitions_1.PassThroughWebSocketStep {\n',
  },
  {
    name: 'ws-loop-check',
    tag: `        // ${WS_LOOP_MARKER}: refuse`,
    find: '        this.initializeWsServer();\n        let reqUrl = req.url;\n',
    replace:
      '        this.initializeWsServer();\n' +
      `        // ${WS_LOOP_MARKER}: refuse one of Mockttp's own WebSockets coming back, as HTTP does.\n` +
      '        if ((0, socket_util_1.isSocketLoop)(wirescryWebSocketOutgoingSockets, socket)) {\n' +
      '            throw new Error("Passthrough loop detected. This probably means you\'re sending a request directly " +\n' +
      '                "to a passthrough endpoint, which is forwarding it to the target URL, which is a " +\n' +
      '                "passthrough endpoint, which is forwarding it to the target URL, which is a " +\n' +
      '                "passthrough endpoint...\\n\\nYou should either explicitly mock a response for this URL (" +\n' +
      '                req.url + "), or use the server as a proxy, instead of making requests to it directly.");\n' +
      '        }\n' +
      '        let reqUrl = req.url;\n',
  },
  {
    name: 'ws-loop-track',
    tag: `        // ${WS_LOOP_MARKER}: keep`,
    find: '        const upstreamReq = httpModule.request(upstreamReqOptions);\n',
    replace:
      '        const upstreamReq = httpModule.request(upstreamReqOptions);\n' +
      `        // ${WS_LOOP_MARKER}: keep this connection, once it has its ports, until it closes.\n` +
      "        upstreamReq.once('socket', (socket) => {\n" +
      '            if (wirescryWebSocketOutgoingSockets.has(socket))\n' +
      '                return;\n' +
      '            if (socket.connecting)\n' +
      "                socket.once('connect', () => wirescryWebSocketOutgoingSockets.add(socket));\n" +
      '            else if (socket.localPort !== undefined)\n' +
      '                wirescryWebSocketOutgoingSockets.add(socket);\n' +
      "            socket.once('close', () => wirescryWebSocketOutgoingSockets.delete(socket));\n" +
      '        });\n',
  },
];

/** Mockttp's passthrough helpers, where the upstream TLS options are made. */
export const PASSTHROUGH_TARGET = 'dist/rules/passthrough-handling.js';

/** The edits to PASSTHROUGH_TARGET. */
export const PASSTHROUGH_EDITS = [
  {
    name: 'ipv6-tls-host',
    tag: `        // ${IPV6_TLS_MARKER}:`,
    find:
      '        servername: hostname && !(0, ip_utils_1.isIP)(hostname)\n' +
      '            ? hostname\n' +
      "            : undefined, // Can't send IPs in SNI\n",
    replace:
      `        // ${IPV6_TLS_MARKER}: "[::1]" as written in a URL is the IP address ::1, with no name\n` +
      '        // to send. Node 24.23+ refuses the bracketed form as a name; without one, it checks the\n' +
      "        // certificate against the address it connected to. Node's isIP, not Mockttp's, which\n" +
      '        // misses ::ffff:127.0.0.1 and zone ids (fe80::1%en0), and Node refuses as names.\n' +
      "        servername: hostname && !require('net').isIP(hostname.replace(/^\\[(.*)\\]$/, '$1'))\n" +
      '            ? hostname\n' +
      "            : undefined, // Can't send IPs in SNI\n",
  },
];

export const CONNECTION_HELPER = `
// ${CONNECTION_MARKER} (scripts/patch-mockttp.mjs in Wirescry).
// The headers (an object) without those HTTP/2 forbids, as applying to one connection only (RFC 9113,
// section 8.2.2). Node refuses them only as it sends the head (or trailers), too late for Mockttp
// to report it, and keeps them, so Mockttp's own error reply fails too. Names are matched as Node
// stores them, trimmed and in any case. TE is kept only as Node allows it: one TE header, which is
// "trailers". Anything else is passed on as it was; with nothing to leave out, the same object.
function wirescryDropConnectionHeaders(headers) {
    const perConnection = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'http2-settings'];
    const key = (name) => String(name).trim().toLowerCase();
    const te = Object.entries(headers).filter(([name, value]) => key(name) === 'te' && value !== undefined);
    const keepTe = te.length === 0 || (te.length === 1 && [te[0][1]].flat().length === 1 && [te[0][1]].flat()[0] === 'trailers');
    const dropped = (name) => perConnection.includes(key(name)) || (key(name) === 'te' && !keepTe);
    if (!Object.keys(headers).some(dropped))
        return headers;
    return Object.fromEntries(Object.entries(headers).filter(([name]) => !dropped(name)));
}
exports.wirescryDropConnectionHeaders = wirescryDropConnectionHeaders;
`;

/** Mockttp's request utilities: where it writes and records the head of each response. */
export const UTILS_TARGET = 'dist/util/request-utils.js';

/**
 * The edits to UTILS_TARGET. The first three are from Mockttp's fix (httptoolkit/mockttp#232). A
 * reply sent by wirescryHeadAndEnd has its headers set before Node's writeHead, so Mockttp records
 * them from getHeaders(), which needed fixing twice: repeated values were reversed in place (so Node
 * sent them reversed too), and :status came after them. The others leave out per-connection
 * headers and trailers over HTTP/2.
 */
export const UTILS_EDITS = [
  {
    name: 'track-status-later',
    tag: `        // ${TRACK_MARKER}: :status`,
    find:
      '        writtenHeaders = getHeaderPairsFromArgument(headersArg);\n' +
      '        if (isHttp2(trackedResponse)) {\n' +
      "            writtenHeaders.unshift([':status', args[0].toString()]);\n" +
      '        }\n',
    replace:
      '        writtenHeaders = getHeaderPairsFromArgument(headersArg);\n' +
      '        // ' +
      TRACK_MARKER +
      ': :status is added below, after any headers set earlier, so it comes first.\n',
  },
  {
    name: 'track-copy',
    tag: `                    // ${TRACK_MARKER}: copied`,
    find: '                    value.reverse().forEach(v => writtenHeaders?.unshift([key, v]));\n',
    replace:
      '                    // ' +
      TRACK_MARKER +
      ': copied first: reversing in place would change the headers Node sends.\n' +
      '                    [...value].reverse().forEach(v => writtenHeaders?.unshift([key, v]));\n',
  },
  {
    name: 'track-status-first',
    tag: `        // ${TRACK_MARKER}: added last`,
    find: '        return originalWriteHeader.apply(this, args);\n',
    replace:
      '        // ' +
      TRACK_MARKER +
      ': added last, so it comes first, before any headers set earlier.\n' +
      '        if (isHttp2(trackedResponse)) {\n' +
      "            writtenHeaders.unshift([':status', args[0].toString()]);\n" +
      '        }\n' +
      '        return originalWriteHeader.apply(this, args);\n',
  },
  {
    name: 'connection-helper',
    tag: `// ${CONNECTION_MARKER} (scripts/patch-mockttp.mjs in Wirescry).`,
    find: 'exports.writeHead = writeHead;\n',
    replace: 'exports.writeHead = writeHead;\n' + CONNECTION_HELPER,
  },
  {
    name: 'connection-trailers',
    tag: `        // ${CONNECTION_MARKER}: trailers`,
    find: '        const trailersArg = args[0];\n',
    replace:
      '        // ' +
      CONNECTION_MARKER +
      ': trailers too. Node refuses them only as it\n' +
      '        // sends the trailers, as an uncaught error. It takes trailers as an object over HTTP/2.\n' +
      '        if (isHttp2(trackedResponse) && args[0])\n' +
      '            args[0] = wirescryDropConnectionHeaders(Array.isArray(args[0])\n' +
      '                ? (0, header_utils_1.rawHeadersToObject)(args[0])\n' +
      '                : args[0]);\n' +
      '        const trailersArg = args[0];\n',
  },
  {
    name: 'connection-write-head',
    tag: `    // ${CONNECTION_MARKER}: left out`,
    find:
      '    if (statusMessage === undefined) {\n' +
      "        // Cast is required as Node H2 types don't know about raw headers:\n" +
      '        response.writeHead(status, flatHeaders);\n' +
      '    }\n' +
      '    else {\n' +
      '        response.writeHead(status, statusMessage, flatHeaders);\n' +
      '    }\n',
    replace:
      '    // ' +
      CONNECTION_MARKER +
      ': left out over HTTP/2 (flatHeaders is an object there).\n' +
      '    const wirescryHeaders = isHttp2(response) ? wirescryDropConnectionHeaders(flatHeaders) : flatHeaders;\n' +
      '    if (statusMessage === undefined) {\n' +
      "        // Cast is required as Node H2 types don't know about raw headers:\n" +
      '        response.writeHead(status, wirescryHeaders);\n' +
      '    }\n' +
      '    else {\n' +
      '        response.writeHead(status, statusMessage, wirescryHeaders);\n' +
      '    }\n',
  },
];

/** Mockttp's server, where it starts listening. */
export const LISTEN_TARGET = 'dist/server/mockttp-server.js';

/**
 * The edits to LISTEN_TARGET. Mockttp listens on all addresses, with no option for another. On
 * Windows and macOS, Wirescry sets `wirescryListenHost` to 127.0.0.1 on the server before starting
 * it, with a fixed port: nothing listens on the network, so Windows doesn't ask to let Wirescry
 * through its firewall. Unset, the listen is as before.
 */
export const LISTEN_EDITS = [
  {
    name: 'listen-host',
    tag: `            // ${LISTEN_MARKER}:`,
    find: '            this.server.listen(port);\n',
    replace:
      '            // ' +
      LISTEN_MARKER +
      ': the one Wirescry set, or all addresses as before.\n' +
      '            this.server.listen(port, this.wirescryListenHost);\n',
  },
];

/** The text the packaging check looks for in TARGET: every part of the patch is in place. */
export const MARKERS = [MARKER, CALLBACK_MARKER, UPGRADE_MARKER, CONNECTION_MARKER, IPV6_TLS_MARKER];

/** The same for SERVER_TARGET. */
export const SERVER_MARKERS = [UPGRADE_MARKER, TUNNEL_CERT_MARKER];

/** The same for UTILS_TARGET. */
export const UTILS_MARKERS = [TRACK_MARKER, CONNECTION_MARKER];

/** The same for LISTEN_TARGET. */
export const LISTEN_MARKERS = [LISTEN_MARKER];

/** The same for CERT_TARGET. */
export const CERT_MARKERS = [TUNNEL_CERT_MARKER];

/** The same for PASSTHROUGH_TARGET. */
export const PASSTHROUGH_MARKERS = [IPV6_TLS_MARKER];

/** The same for URL_TARGET. */
export const URL_MARKERS = [IPV6_HOST_MARKER];

/** The same for SOCKET_TARGET. */
export const SOCKET_MARKERS = [SOCKET_LOOP_MARKER];

/** The same for WS_TARGET. */
export const WS_MARKERS = [WS_LOOP_MARKER];

export const TARGET = 'dist/rules/requests/request-step-impls.js';

/**
 * Applies the edits to the text, skipping any already there (so an install patched by an older
 * version of this script gets the newer parts). Returns the new text, or throws saying which edit
 * didn't fit, or which is there from another version of the script.
 */
export function patchText(text, edits = EDITS, target = TARGET) {
  let out = text;
  for (const edit of edits) {
    if (out.includes(edit.replace)) continue;
    if (out.includes(edit.tag)) {
      throw new Error(
        `Mockttp's ${target} has the "${edit.name}" part of another version of this patch. ` +
          'Reinstall Mockttp (delete node_modules/mockttp, then npm install).',
      );
    }
    const count = out.split(edit.find).length - 1;
    if (count !== 1) {
      throw new Error(
        `Mockttp's ${target} has changed: the "${edit.name}" part of the patch matches ${count} places, not 1.`,
      );
    }
    out = out.replace(edit.find, () => edit.replace);
  }
  return out;
}

export function patchMockttp(packageDir) {
  // All checked before any is written, so a part that no longer fits leaves Mockttp as it was.
  const files = [
    [TARGET, EDITS],
    [SERVER_TARGET, SERVER_EDITS],
    [UTILS_TARGET, UTILS_EDITS],
    [LISTEN_TARGET, LISTEN_EDITS],
    [CERT_TARGET, CERT_EDITS],
    [PASSTHROUGH_TARGET, PASSTHROUGH_EDITS],
    [URL_TARGET, URL_EDITS],
    [SOCKET_TARGET, SOCKET_EDITS],
    [WS_TARGET, WS_EDITS],
  ].map(([target, edits]) => {
    const file = path.join(packageDir, target);
    const text = readFileSync(file, 'utf8');
    return { file, text, patched: patchText(text, edits, target) };
  });
  const changed = files.filter(({ text, patched }) => patched !== text);
  for (const { file, patched } of changed) writeFileSync(file, patched);
  return changed.length === 0 ? 'already patched' : 'patched';
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const packageDir = process.argv[2] ?? path.join(root, 'node_modules', 'mockttp');
  try {
    const result = patchMockttp(packageDir);
    console.log(
      `Mockttp: ${result} (headers-only HTTP/2 responses and callback replies, recorded response headers, upgrade offers, HTTP/2 per-connection headers, listening address, IPv6 upstream TLS host, certificates for unnamed tunnels, IPv6 host with no port, loops by both ends, WebSocket loops).`,
    );
  } catch (error) {
    console.error(`Mockttp patch failed. ${error instanceof Error ? error.message : error}`);
    console.error('See scripts/patch-mockttp.mjs for what to do.');
    process.exit(1);
  }
}
