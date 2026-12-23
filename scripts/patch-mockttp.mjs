#!/usr/bin/env node
// Patches Mockttp after install, until the fix is in a Mockttp release.
//
// The first bug: Node marks a request with an Upgrade header and "upgrade" in Connection as an
// upgrade, and Mockttp handles all of those as WebSockets. A plain-http request may offer another protocol, though:
// Apache HttpClient 5.6 sends "Upgrade: TLS/1.2" on every one, curl --http2 "Upgrade: h2c". A
// server that ignores the offer answers as usual, and Mockttp passed that answer on with its
// "Transfer-Encoding: chunked" header but the body no longer in chunks, which clients can't read
// ("Bad chunk header"). The patch sends only WebSocket upgrades that way (Node's
// shouldUpgradeCallback, from Node 24.9), so the rest are ordinary requests, recorded as sent;
// and it doesn't pass their offer on, as a proxy shouldn't (it's for one connection only).
//
// A second: Node 24.23 and 26.14 refuse a TLS host name that is an IP address Mockttp doesn't
// count as one (::ffff:127.0.0.1, or one with a zone id, fe80::1%en0), and Mockttp sent those as
// names. So HTTPS to such an address through the proxy failed. The patch sends no name for any IP
// address, so Node checks the certificate against the address.
//
// A third, from Mockttp 4.7.0 on, as are the next two. Node's own HTTP/2 client sends an IPv6
// address's :authority with no brackets, "::1:54561", and Mockttp takes that for one address with
// no port: the request's URL is wrong, or for a port of five digits not a URL, and the request
// refused. The patch reads it as 4.6.5 did, as ::1 and port 54561. (Fixed in Node itself,
// nodejs/node#68147, but clients on older Nodes still send it.) A fourth: a request Mockttp refuses
// over HTTP/2 (a URL it can't make, a bad port, an unknown scheme) gets a bare 400 from 4.8.0: the
// patch says the reason in it. A fifth: when an upstream proxy refuses a CONNECT, Mockttp answers
// the client 502 with its own error, losing the proxy's answer; Wirescry's device egress guard says
// why it blocked a request in that answer (403 "Blocked"). The patch passes it on as the response,
// as 4.6.5 did.
//
// A sixth: clients name no host in TLS (SNI) for an IP address, and some name none at all. Mockttp
// 4.8.0 makes the certificate for the address the client asked the proxy for (CONNECT or SOCKS), but
// for a host name asked for it uses its default one, for "localhost", which strict clients refuse.
// The patch makes one for that host too. And Mockttp encodes an IPv6 address with a dotted tail
// (::ffff:127.0.0.1) wrong in the certificate: the patch gives it in hex.
//
// A seventh: over HTTP/2 a rule's reply can't have a header that applies to one connection only, such
// as Transfer-Encoding or Keep-Alive (RFC 9113, section 8.2.2). Mockttp 4.8.0 leaves them out, but not
// one whose name has a space around it ("Keep-Alive "), as a person may type it. Node trims the name
// and then refuses it: the reply never finishes, and in trailers it's an uncaught error, which
// stops Wirescry's backend. The patch trims the name too.
//
// An eighth: Mockttp refuses a request as a loop when it comes from the same address and port as one
// of its own connections to a server. On Linux one local port can serve connections to different
// places at once, so a client's connection to the proxy and Mockttp's own to a server on the same
// computer can share one, and the client's call failed ("Passthrough loop detected"). The patch
// counts a loop only when the other ends match too: the client's connection reaches the address
// and port Mockttp's own connection went to. When a socket doesn't say, the check is as before.
// One loop it no longer catches: a firewall rule (iptables REDIRECT, pf rdr) that sends Mockttp's
// own connection to a server back to the proxy changes where it arrives, so the ends differ.
// Wirescry sets up no such rule.
//
// A ninth: Mockttp checks for a loop only in its HTTP pass-through, not its WebSocket one, so a
// WebSocket sent to the proxy's own port was passed to itself without end (thousands a second,
// until local ports ran out). The patch keeps Mockttp's own WebSocket connections to servers in one
// set, and refuses an incoming WebSocket that is one of them coming back, with the same error as
// HTTP (the both-ends check above). One set for the whole file, shared by every Mockttp server in
// this process: Mockttp makes WebSocket steps without running their constructor, so a field set
// there would never exist, and a loop can come back through a different rule (the Docker host
// one). So a WebSocket one of Wirescry's proxies passes straight to another's port (the main proxy
// to a device listener) is refused there too, with the loop error.
//
// A tenth: when Node refuses an HTTP/1 request before its head is complete (headers over 16 KB,
// a bad header), Mockttp guesses what the request was from the chunk Node was reading when it gave
// up, not the earlier ones. A head that arrives in more than one read (most 16 KB heads over a real
// network) was reported with no method or host, so Wirescry showed no row for it, or a method made
// of header text. The patch keeps each head's chunks on Node's HTTP/1 server until the head is
// complete, and gives Mockttp all of them when Node refuses it. Bodies are never kept.
//
// An eleventh: Mockttp (from 4.7.0) makes its WebSocket to the server without ws's closeTimeout,
// how long ws waits for a close to finish before it destroys the socket. ws fills in its 30 s only
// for sockets it connects or accepts itself, so this one had none, which a timer takes as 1 ms. A
// client that sent a big message and closed right after lost it: the server's socket was destroyed
// while the message was still being compressed (from about 25 KB) or written, and the server saw a
// broken connection (1006). The patch gives it ws's 30 s, all told, however the client goes. When
// the server closes first it's 1 ms, as before: Mockttp tells the client only once the server's
// socket has closed, so a server slow to drop its connection would hold that up.
//
// Run by `postinstall`. Safe to run again. Fails the install if Mockttp's code has changed so the
// patch no longer fits: check whether the new Mockttp already has the fix, and remove this script
// (and the postinstall entry) if so; otherwise update the patch.
//
// Usage: node scripts/patch-mockttp.mjs [path to Mockttp's package folder]

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Marks the parts for requests offering an upgrade other than WebSocket, in both files. */
export const UPGRADE_MARKER = 'Wirescry patch: non-WebSocket upgrade offers';
/** Marks the part that leaves out per-connection headers over HTTP/2 however they're typed (HEADERS_TARGET). */
export const CONNECTION_MARKER = 'Wirescry patch: HTTP/2 per-connection headers';
/** Marks the part that lets Wirescry choose the proxy's listening address (LISTEN_TARGET). */
export const LISTEN_MARKER = 'Wirescry patch: listening address';
/** Marks the part that gives the reason when an HTTP/2 request can't be read (LISTEN_TARGET). */
export const H2_REASON_MARKER = 'Wirescry patch: HTTP/2 refusal reasons';
/** Marks the parts that pass on why a request couldn't be read, with its client error (LISTEN_TARGET). */
export const CLIENT_ERROR_REASON_MARKER = 'Wirescry patch: client error reasons';
/** Marks the part that reads an IPv6 authority without brackets, with a port, as Node's HTTP/2 client sends it (URL_TARGET). */
export const IPV6_AUTHORITY_MARKER = 'Wirescry patch: IPv6 authority with a port';
/** Marks the part that takes an IPv6 host's brackets off for upstream TLS (PASSTHROUGH_TARGET). */
export const IPV6_TLS_MARKER = 'Wirescry patch: IPv6 upstream TLS host';
/** Marks the parts for certificates for a tunnel's host when the client names none (SERVER_TARGET, CERT_TARGET). */
export const TUNNEL_CERT_MARKER = 'Wirescry patch: certificates for unnamed tunnels';
/** Marks the part that checks both ends of a connection for a loop (SOCKET_TARGET). */
export const SOCKET_LOOP_MARKER = 'Wirescry patch: loops by both ends';
/** Marks the parts that check a WebSocket for a loop (WS_TARGET). */
export const WS_LOOP_MARKER = 'Wirescry patch: WebSocket loops';
/** Marks the parts that stop reading a WebSocket while what it sent on waits to be written (WS_TARGET). */
export const WS_BACKPRESSURE_MARKER = 'Wirescry patch: WebSocket backpressure';
/** Marks the part that gives what a client sent last time to reach the server (WS_TARGET). */
export const WS_CLOSE_MARKER = 'Wirescry patch: WebSocket close timeout';
/**
 * Marks the parts that record a client's WebSocket message Mockttp didn't pass on, because the
 * server's side had already closed (WS_TARGET, LISTEN_TARGET).
 */
export const WS_NOT_PASSED_ON_MARKER = 'Wirescry patch: WebSocket messages not passed on';
/** Where both parts keep the messages not passed on: a WeakSet on globalThis, under this symbol. */
export const WS_NOT_PASSED_ON_KEY = 'wirescry.websocket.notPassedOn';
/** How long that may take, in ms: ws's own default. */
export const WS_CLOSE_TIMEOUT = 30_000;
/** Bytes waiting to be written to one side, past which the other side isn't read (WS_TARGET). */
export const WS_HIGH = 1024 * 1024;
/** Bytes waiting, at or under which the other side is read again. */
export const WS_LOW = 256 * 1024;
/** What each message, ping or pong waiting to be written counts for besides its bytes: ws's record of it. */
export const WS_OVERHEAD = 256;
/** Marks the part that passes on an upstream proxy's refusal (CONNECT_TARGET). */
export const PROXY_REFUSAL_MARKER = 'Wirescry patch: upstream proxy refusals';
/** Marks the parts that keep a request head's chunks for a client error (SERVER_TARGET). */
export const WHOLE_HEAD_MARKER = 'Wirescry patch: whole heads for client errors';
/** Marks the part that reads a refused request's first line one byte to a character (UTILS_TARGET). */
export const REQUEST_LINE_MARKER = 'Wirescry patch: request line as latin1';
/** Marks the part that keeps a refused request's URL when its Host has no valid port (UTILS_TARGET). */
export const HOST_PORT_MARKER = 'Wirescry patch: URL despite a bad Host port';
/** Marks the part that reads a refused request's header values one byte to a character (UTILS_TARGET). */
export const HEADERS_LATIN1_MARKER = 'Wirescry patch: header values as latin1';
/** Marks the parts that read an accepted request's Host sent in UTF-8 as sent (UTILS_TARGET). */
export const HOST_AS_SENT_MARKER = 'Wirescry patch: Host as sent in UTF-8';
/** Marks the part that gives a refused request's target as sent for its path (UTILS_TARGET). */
export const TARGET_PATH_MARKER = 'Wirescry patch: target as sent';
/** Marks the part of the patch that takes a port only when it is digits. */
export const STRICT_PORT_MARKER = 'Wirescry patch: ports are digits';
/** Marks the part of the patch that takes a port only from 1 to 65535. */
export const PORT_RANGE_MARKER = 'Wirescry patch: ports in range';
/** Marks the part of the patch that refuses a port outside 1 to 65535 in a URL a rule gives. */
export const EFFECTIVE_PORT_MARKER = 'Wirescry patch: URL ports in range';
/**
 * Marks the parts that send a head early one byte to a character, as Node sends it otherwise
 * (UTILS_TARGET, TARGET, EXCHANGE_TARGET, WS_TARGET).
 */
export const FLUSH_AS_SENT_MARKER = 'Wirescry patch: early heads as latin1';
/**
 * Marks the parts that keep a callback from holding a body without limit: a response is read for
 * beforeResponse only up to the callback's own limit, and beforeRequest is told when the request
 * body was longer than the proxy holds (TARGET, UTILS_TARGET).
 */
export const BOUNDED_BODY_MARKER = 'Wirescry patch: bounded callback bodies';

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

export const FLUSH_AS_SENT_HELPER = `
// ${FLUSH_AS_SENT_MARKER} (scripts/patch-mockttp.mjs in Wirescry).
// Sends an HTTP/1 head now, as flushHeaders() does, but one byte to a character (latin1), as Node
// sends a head with end() or a body. Node reads each header byte in as one character, and
// flushHeaders() sends the head as UTF-8, so every byte from 0x80 to 0xFF went out as two:
// "café" sent in UTF-8 reached the other side as "cafÃ©". An HTTP/2 head is left to flushHeaders().
// A request with Expect: 100-continue had its head queued, as UTF-8, while it was built: until
// it has a socket, that head is still waiting, and is sent as latin1 too.
function wirescryFlushHeadersAsSent(message) {
    if (!(message instanceof require('http').OutgoingMessage) ||
        typeof message._implicitHeader !== 'function' || typeof message._send !== 'function')
        return message.flushHeaders();
    if (!message._header)
        message._implicitHeader();
    for (const queued of message.outputData ?? []) {
        if (queued.data === message._header && !queued.encoding)
            queued.encoding = 'latin1';
    }
    message._send('', 'latin1');
}
exports.wirescryFlushHeadersAsSent = wirescryFlushHeadersAsSent;
`;

export const BOUNDED_BODY_HELPER = `
// ${BOUNDED_BODY_MARKER} (scripts/patch-mockttp.mjs in Wirescry).
// Reads a response's body for a beforeResponse callback, but no more than \`limit\` bytes (the
// callback's wirescryMaxBody). Without a limit, it reads it all, as Mockttp does. Resolves with
// { body } when the whole body was read, or with { tooLarge: true, prefix } when it's longer than
// the limit: \`prefix\` holds the chunks read so far, and the rest is left in the stream, paused.
// A limit that isn't a number of 0 or more counts as 0, so a mistake never means no limit.
// A Content-Length over the limit is too large at once, as is a body that may stream with no end
// (an event stream, gRPC or gRPC-Web, or multipart/x-mixed-replace), so a broad rule can't hold
// it up. A Content-Length that isn't one plain number ("5, 5") is left to the byte count. A
// response that has no body (to HEAD, or 204 or 304) is read as usual, whatever it says its
// length is.
// With \`budget\` (the callback's wirescryReserve and wirescryRelease), the bytes read are reserved
// first: a Content-Length at once, otherwise each chunk as it comes. When a reservation is refused,
// the body is too large in the same way, with { overBudget: true }. The result's \`reserved\` is what
// is still held, to release when the response is done (see wirescryReleaseWhenDone); a read that
// fails releases its own.
function wirescryReadBounded(serverRes, method, limit, budget) {
    const input = serverRes.body;
    const status = serverRes.statusCode;
    if (limit === undefined || method === 'HEAD' || status === 204 || status === 304 ||
        serverRes.endedWithHead)
        return (0, buffer_utils_1.streamToBuffer)(input).then((body) => ({ body, reserved: 0 }));
    if (typeof limit !== 'number' || !(limit >= 0))
        limit = 0;
    const type = String(serverRes.headers['content-type'] ?? '').trim().toLowerCase();
    if (/^(text\\/event-stream|application\\/grpc(-web(-text)?)?(\\+[a-z0-9.+-]+)?|multipart\\/x-mixed-replace)\\s*(;|$)/.test(type))
        return Promise.resolve({ tooLarge: true, prefix: [], reserved: 0 });
    const length = serverRes.headers['content-length'];
    const known = typeof length === 'string' && /^\\s*\\d+\\s*$/.test(length) ? Number(length) : undefined;
    if (known !== undefined && known > limit)
        return Promise.resolve({ tooLarge: true, prefix: [], reserved: 0 });
    // Both hooks or neither: reserving with nothing to give it back would only fill the budget.
    const hooks = typeof budget?.reserve === 'function' && typeof budget?.release === 'function';
    const reserve = hooks ? budget.reserve : undefined;
    const release = hooks ? budget.release : undefined;
    let reserved = 0;
    // Asks for \`bytes\` more; false if refused. A throwing hook counts as refused.
    const take = (bytes) => {
        if (!reserve || bytes <= 0)
            return true;
        let ok = false;
        try { ok = reserve(bytes) === true; } catch { ok = false; }
        if (ok)
            reserved += bytes;
        return ok;
    };
    const giveBack = () => {
        if (release && reserved > 0) {
            const bytes = reserved;
            reserved = 0;
            try { release(bytes); } catch { }
        }
    };
    if (known !== undefined && known > 0 && !take(known))
        return Promise.resolve({ tooLarge: true, overBudget: true, prefix: [], reserved: 0 });
    return new Promise((resolve, reject) => {
        const fail = (error) => { giveBack(); reject(error); };
        if (input.readableEnded)
            return resolve({ body: buffer_1.Buffer.alloc(0), reserved });
        if (input.readableAborted)
            return setImmediate(() => fail(new Error('Aborted')));
        const chunks = [];
        let size = 0;
        const stop = () => {
            input.off('data', onData);
            input.off('end', onEnd);
            input.off('aborted', onAborted);
            input.off('error', onError);
        };
        const onData = (chunk) => {
            chunks.push(chunk);
            size += chunk.length;
            if (size > limit) {
                // Held until written on, so counted too, refused or not: over the limit is the
                // reason.
                if (size > reserved)
                    take(size - reserved);
                stop();
                input.pause();
                resolve({ tooLarge: true, prefix: chunks, reserved });
            }
            else if (size > reserved && !take(size - reserved)) {
                // Past what's reserved (no Content-Length, or more than it said), and refused. The
                // chunk refused is still held, uncounted, until written on.
                stop();
                input.pause();
                resolve({ tooLarge: true, overBudget: true, prefix: chunks, reserved });
            }
        };
        const onEnd = () => { stop(); resolve({ body: buffer_1.Buffer.concat(chunks), reserved }); };
        const onAborted = () => { stop(); fail(new Error('Aborted')); };
        const onError = (error) => { stop(); fail(error); };
        input.on('data', onData);
        input.once('end', onEnd);
        input.once('aborted', onAborted);
        input.on('error', onError);
    });
}
exports.wirescryReadBounded = wirescryReadBounded;
// Calls \`release(bytes)\` once both the response to the client is done or the client has gone (its
// 'close', or already) and the callback given the body has settled (see wirescryCallHolding): a
// client that gives up, or has gone, while the callback holds the body doesn't free what it holds.
// Returns the state for wirescryCallHolding.
function wirescryReleaseWhenDone(clientRes, release, bytes) {
    const state = { holding: false, closed: false, settle: () => { } };
    if (typeof release !== 'function' || !(bytes > 0))
        return state;
    state.holding = true;
    let done = false;
    state.settle = () => {
        if (done || !state.closed || state.holding)
            return;
        done = true;
        try { release(bytes); } catch { }
    };
    const onClose = () => { state.closed = true; state.settle(); };
    if (clientRes.closed || clientRes.destroyed || clientRes.stream?.closed)
        onClose();
    else
        clientRes.once('close', onClose);
    return state;
}
exports.wirescryReleaseWhenDone = wirescryReleaseWhenDone;
// Runs \`call\` (the callback, its arguments included), then lets the release in \`state\` go ahead,
// however it ends.
async function wirescryCallHolding(state, call) {
    try {
        return await call();
    }
    finally {
        state.holding = false;
        state.settle();
    }
}
exports.wirescryCallHolding = wirescryCallHolding;
`;

/**
 * Each edit: text to find (exactly once), what replaces it, and a tag: text only that part has,
 * so a part from another version of this script is noticed instead of patched over.
 */
export const EDITS = [
  {
    name: 'upgrade-helper',
    tag: `// ${UPGRADE_MARKER} (scripts/patch-mockttp.mjs in Wirescry).`,
    find: 'function isSerializedBuffer(obj) {\n',
    replace: UPGRADE_HELPER + 'function isSerializedBuffer(obj) {\n',
  },
  {
    name: 'upgrade-forward',
    tag: `        // ${UPGRADE_MARKER}: a request`,
    find: '        const clientReqBody = clientReq.body.asStream();\n',
    replace:
      '        // ' +
      UPGRADE_MARKER +
      ': a request that offered an upgrade other than\n' +
      "        // WebSocket comes here as an ordinary request. Its offer isn't passed on: a server that took\n" +
      "        // it would switch protocols on a request that can't. That includes an offer a rule or a\n" +
      '        // breakpoint added.\n' +
      '        rawHeaders = wirescryDropUpgradeOffer(rawHeaders);\n' +
      '        const clientReqBody = clientReq.body.asStream();\n',
  },
  {
    name: 'flush-as-sent-stream',
    tag: `            // ${FLUSH_AS_SENT_MARKER}: before a stream`,
    find: '            response.flushHeaders();\n            if (this.stream.readableEnded || this.stream.destroyed) {\n',
    replace:
      `            // ${FLUSH_AS_SENT_MARKER}: before a stream, as Node sends any other head.\n` +
      '            (0, request_utils_1.wirescryFlushHeadersAsSent)(response);\n            if (this.stream.readableEnded || this.stream.destroyed) {\n',
  },
  {
    name: 'flush-as-sent-passthrough',
    tag: `                    // ${FLUSH_AS_SENT_MARKER}: the server's head as it came`,
    find: '                    clientRes.flushHeaders();\n                    serverRes.body.pipe(clientRes);\n',
    replace:
      `                    // ${FLUSH_AS_SENT_MARKER}: the server's head as it came.\n` +
      '                    (0, request_utils_1.wirescryFlushHeadersAsSent)(clientRes);\n                    serverRes.body.pipe(clientRes);\n',
  },
  {
    name: 'bounded-body-state',
    tag: `                // ${BOUNDED_BODY_MARKER}: set when`,
    find: '                let originalBody;\n',
    replace:
      '                let originalBody;\n' +
      `                // ${BOUNDED_BODY_MARKER}: set when a response was too large to read for\n` +
      '                // beforeResponse, to the chunks read before that. They go ahead of the rest.\n' +
      '                let wirescryTooLarge;\n' +
      '                // And whether that was because its reservation was refused.\n' +
      '                let wirescryOverBudget = false;\n',
  },
  {
    name: 'bounded-body-read',
    tag: `                    // ${BOUNDED_BODY_MARKER}: no more than`,
    find:
      '                    let modifiedRes;\n' +
      '                    originalBody = await (0, buffer_utils_1.streamToBuffer)(serverRes.body);\n',
    replace:
      '                    let modifiedRes;\n' +
      `                    // ${BOUNDED_BODY_MARKER}: no more than the callback's own limit\n` +
      "                    // (wirescryMaxBody, in bytes). A response too large for it isn't held: the callback\n" +
      '                    // gets an empty body and wirescryBodyTooLarge, may change the status and headers,\n' +
      '                    // and the body then streams on as it came.\n' +
      '                    // With wirescryReserve and wirescryRelease, what is read is reserved first, and\n' +
      "                    // released when the client's response is done.\n" +
      '                    const wirescryBudget = { reserve: this.beforeResponse.wirescryReserve, release: this.beforeResponse.wirescryRelease };\n' +
      '                    const wirescryRead = await (0, request_utils_1.wirescryReadBounded)(serverRes, method, this.beforeResponse.wirescryMaxBody, wirescryBudget);\n' +
      '                    const wirescryHold = (0, request_utils_1.wirescryReleaseWhenDone)(clientRes, wirescryBudget.release, wirescryRead.reserved);\n' +
      '                    wirescryOverBudget = wirescryRead.overBudget === true;\n' +
      '                    wirescryTooLarge = wirescryRead.tooLarge ? wirescryRead.prefix : undefined;\n' +
      '                    originalBody = wirescryRead.tooLarge ? buffer_1.Buffer.alloc(0) : wirescryRead.body;\n',
  },
  {
    name: 'bounded-body-hold',
    tag: `                    // ${BOUNDED_BODY_MARKER}: the callback holds`,
    find: '                    modifiedRes = await this.beforeResponse({\n',
    replace:
      `                    // ${BOUNDED_BODY_MARKER}: the callback holds the body, so what's reserved\n` +
      '                    // for it waits for the callback, arguments and all, to settle.\n' +
      '                    modifiedRes = await (0, request_utils_1.wirescryCallHolding)(wirescryHold, async () => this.beforeResponse({\n',
  },
  {
    name: 'bounded-body-hold-end',
    tag: `                    })); // ${BOUNDED_BODY_MARKER}: end of the held call.`,
    find: "                    });\n                    if (modifiedRes === 'close' || modifiedRes === 'reset') {\n",
    replace:
      `                    })); // ${BOUNDED_BODY_MARKER}: end of the held call.\n` +
      "                    if (modifiedRes === 'close' || modifiedRes === 'reset') {\n",
  },
  {
    name: 'bounded-body-flag',
    tag: `                        // ${BOUNDED_BODY_MARKER}: whether the body`,
    find: '                        body: (0, request_utils_1.buildBodyReader)(originalBody, serverHeaders)\n',
    replace:
      '                        body: (0, request_utils_1.buildBodyReader)(originalBody, serverHeaders),\n' +
      `                        // ${BOUNDED_BODY_MARKER}: whether the body was too large to read.\n` +
      '                        wirescryBodyTooLarge: wirescryTooLarge !== undefined,\n' +
      '                        // And whether it was because the reservation for it was refused.\n' +
      '                        wirescryBodyOverBudget: wirescryOverBudget\n',
  },
  {
    name: 'bounded-body-keep',
    tag: `                    // ${BOUNDED_BODY_MARKER}: a body too large`,
    find:
      '                    resBodyOverride = await (0, passthrough_handling_1.buildOverriddenBody)(modifiedRes, serverHeaders);\n' +
      '                    if (resBodyOverride || modifiedRes?.headers || modifiedRes?.statusCode) {\n',
    replace:
      `                    // ${BOUNDED_BODY_MARKER}: a body too large to read isn't replaced, keeps its\n` +
      '                    // own length and framing, and streams on below. With no body known, only a status that\n' +
      '                    // allows no length (204) changes that.\n' +
      '                    resBodyOverride = wirescryTooLarge ? undefined : await (0, passthrough_handling_1.buildOverriddenBody)(modifiedRes, serverHeaders);\n' +
      '                    if (wirescryTooLarge)\n' +
      '                        originalBody = undefined;\n' +
      '                    if (resBodyOverride || modifiedRes?.headers || modifiedRes?.statusCode) {\n',
  },
  {
    name: 'bounded-body-prefix',
    tag: `                    // ${BOUNDED_BODY_MARKER}: what was read`,
    find: '                    // as the upstream did, rather than with the first data:\n',
    replace:
      '                    // as the upstream did, rather than with the first data:\n' +
      `                    // ${BOUNDED_BODY_MARKER}: what was read before a body turned out too large\n` +
      '                    // goes first (writing it sends the head, one byte to a character).\n' +
      '                    for (const chunk of wirescryTooLarge ?? [])\n' +
      '                        clientRes.write(chunk);\n',
  },
  {
    name: 'bounded-body-truncated',
    tag: `                // ${BOUNDED_BODY_MARKER}: whether the request body`,
    find: '                ...completedRequest,\n',
    replace:
      '                ...completedRequest,\n' +
      `                // ${BOUNDED_BODY_MARKER}: whether the request body was longer than the\n` +
      '                // proxy holds, so that it reads as empty here.\n' +
      '                wirescryBodyTruncated: clientReq.body.isTruncated(),\n',
  },
];

/**
 * Keeps each HTTP/1 request head's chunks until the head is complete, so a client error has the
 * whole head to read, not only the chunk Node refused it in. Inserted into SERVER_TARGET.
 */
export const WHOLE_HEAD_HELPER = `
// ${WHOLE_HEAD_MARKER} (scripts/patch-mockttp.mjs in Wirescry). When Node refuses an HTTP/1
// request before its head is complete, error.rawPacket is only the chunk it was reading, so
// Mockttp's guess at the request missed the request line of a head that came in more than one
// read. Each head's chunks are kept (by reference) on Node's HTTP/1 server, from the socket's first
// byte or the end of the requests before it, until Node has the whole head, and given to Mockttp
// as the packet when Node refuses it. Bodies are never kept: a count of requests whose body is
// still arriving stops it. A socket that becomes a tunnel or a WebSocket is let go at once: a
// 'data' listener left on it would take the bytes httpolyglot sniffs next (a TLS handshake).
const wirescryHead = Symbol('wirescry-head');
// Node refuses a head over 16 KB, so it fails within one chunk after that. This bounds what it
// neither counts nor refuses (line breaks before a request line) to this plus one chunk.
const WIRESCRY_HEAD_LIMIT = 80 * 1024;
function wirescryKeepHeads(httpServer) {
    if (!httpServer)
        return;
    httpServer.on('connection', (socket) => {
        let state = socket[wirescryHead];
        if (!state) {
            state = socket[wirescryHead] = { chunks: [], bytes: 0, open: true, inFlight: 0, listening: false, given: undefined };
            state.onData = (data) => {
                if (!state.open)
                    return;
                state.chunks.push(data);
                state.bytes += data.length;
                if (state.bytes > WIRESCRY_HEAD_LIMIT)
                    state.open = false;
            };
            socket.once('close', () => {
                state.chunks = [];
                state.open = false;
            });
        }
        // The same socket comes here again for plain HTTP inside a tunnel it opened: a new head.
        state.chunks = [];
        state.bytes = 0;
        state.open = true;
        state.inFlight = 0;
        state.given = undefined;
        if (!state.listening) {
            // Before Node's own listener, so the chunk Node refuses is already kept.
            socket.prependListener('data', state.onData);
            state.listening = true;
        }
    });
    const headDone = (handedOn) => (req) => {
        const socket = req.socket;
        const state = socket?.[wirescryHead];
        if (!state)
            return;
        state.chunks = [];
        state.bytes = 0;
        state.open = false;
        if (handedOn) {
            socket.removeListener('data', state.onData);
            state.listening = false;
            return;
        }
        state.inFlight++;
        let ended = false;
        const bodyDone = () => {
            if (ended)
                return;
            ended = true;
            state.inFlight--;
            if (state.inFlight === 0 && state.listening) {
                state.chunks = [];
                state.bytes = 0;
                state.open = true;
            }
        };
        req.once('end', bodyDone);
        req.once('close', bodyDone);
    };
    for (const name of ['request', 'checkContinue', 'checkExpectation'])
        httpServer.prependListener(name, headDone(false));
    for (const name of ['connect', 'upgrade'])
        httpServer.prependListener(name, headDone(true));
    httpServer.prependListener('clientError', (error, socket) => {
        const state = socket?.[wirescryHead];
        if (!state)
            return;
        // Node raises an error again for each later chunk read in the same tick (TLS records, a
        // plain head over 64 KB). Mockttp appends a packet that differs from the first one, so those
        // get the head already given, which Mockttp then leaves alone.
        if (state.given) {
            error.rawPacket = state.given;
            return;
        }
        const chunks = state.chunks;
        state.chunks = [];
        state.bytes = 0;
        state.open = false;
        // Only an error Node found in bytes it was reading: a connection closed or reset part way
        // through a head has no packet, and is reported as before (no method, so no row).
        if (error.badRequest || !error.rawPacket?.length || chunks.length === 0)
            return;
        if (chunks[chunks.length - 1] !== error.rawPacket)
            chunks.push(error.rawPacket);
        let packet = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        // Headers too large: the last line may be cut part way, so only whole lines are given.
        if (error.code === 'HPE_HEADER_OVERFLOW') {
            const end = packet.lastIndexOf('\\r\\n');
            if (end >= 0)
                packet = packet.subarray(0, end + 2);
        }
        error.rawPacket = packet;
        state.given = packet;
    });
}
`;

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
    name: 'tunnel-cert-name',
    tag: `            // ${TUNNEL_CERT_MARKER}: a host name`,
    find: '            return net.isIP(hostname) ? hostname : undefined;\n',
    replace:
      `            // ${TUNNEL_CERT_MARKER}: a host name tunneled to as well as an IP address.\n` +
      '            return net.isIP(hostname) || VALID_SNI_HOSTNAME.test(hostname) ? hostname : undefined;\n',
  },
  {
    name: 'tunnel-cert-fallback',
    tag: `            // ${TUNNEL_CERT_MARKER}: the default one`,
    find: '            const tlsServer = await getTlsServer(getCertificateName(socket));\n',
    replace:
      '            const wirescryName = getCertificateName(socket);\n' +
      `            // ${TUNNEL_CERT_MARKER}: the default one if none can be made for a tunnel's host\n` +
      '            // the client did not name (one with an underscore and no dot), rather than no connection.\n' +
      '            const tlsServer = await getTlsServer(wirescryName).catch((e) => {\n' +
      '                if (wirescryName === undefined || socket[socket_extensions_1.TlsMetadata]?.sniHostname)\n' +
      '                    throw e;\n' +
      "                console.warn(`Couldn't make a certificate for ${wirescryName}: ${e?.message ?? e}`);\n" +
      '                return getTlsServer(undefined);\n' +
      '            });\n',
  },
  {
    name: 'whole-head-helper',
    tag: `// ${WHOLE_HEAD_MARKER} (scripts/patch-mockttp.mjs in Wirescry).`,
    find: 'async function createComboServer(options) {\n',
    replace: WHOLE_HEAD_HELPER + 'async function createComboServer(options) {\n',
  },
  {
    name: 'whole-head-use',
    tag: `    // ${WHOLE_HEAD_MARKER}: on Node's`,
    find: "    server.on('connection', (socket) => {\n        socket[socket_extensions_1.SocketTimingInfo] ||=",
    replace:
      `    // ${WHOLE_HEAD_MARKER}: on Node's HTTP/1 server (httpolyglot's), which gets\n` +
      '    // each socket once it is known to be HTTP/1, plain or decrypted.\n' +
      '    wirescryKeepHeads(server._httpServer);\n' +
      "    server.on('connection', (socket) => {\n        socket[socket_extensions_1.SocketTimingInfo] ||=",
  },
];

/** Mockttp's certificate authority, where it makes a host's certificate. */
export const CERT_TARGET = 'dist/util/certificates.js';

/** The edits to CERT_TARGET: an IPv6 address with a dotted tail goes in the certificate right. */
export const CERT_EDITS = [
  {
    name: 'dotted-ipv6-alt-name',
    tag: `        // ${TUNNEL_CERT_MARKER}: an IPv6 address`,
    find: '        extensions.push(new x509.SubjectAlternativeNameExtension([{ type: net.isIP(domain) ? "ip" : "dns", value: domain }], false));\n',
    replace:
      `        // ${TUNNEL_CERT_MARKER}: an IPv6 address written with a dotted IPv4 tail\n` +
      "        // (::ffff:127.0.0.1) isn't encoded right, so it's given in hex, as a URL has it.\n" +
      '        const wirescryDotted = net.isIPv6(domain) && domain.includes(".") && URL.canParse(`http://[${domain}]`);\n' +
      '        const wirescryAltName = wirescryDotted ? new URL(`http://[${domain}]`).hostname.slice(1, -1) : domain;\n' +
      '        extensions.push(new x509.SubjectAlternativeNameExtension([{ type: net.isIP(domain) ? "ip" : "dns", value: wirescryAltName }], false));\n',
  },
];

/** Mockttp's HTTP/1.1 upstream exchange, where a request through an upstream proxy is sent. */
export const EXCHANGE_TARGET = 'dist/rules/upstream/h1-exchange.js';

/** The edits to EXCHANGE_TARGET. */
export const EXCHANGE_EDITS = [
  {
    name: 'flush-as-sent-upstream',
    tag: `    // ${FLUSH_AS_SENT_MARKER}: the client's head as it came`,
    find: '    request.setNoDelay(true);\n    request.flushHeaders();\n',
    replace:
      '    request.setNoDelay(true);\n' +
      `    // ${FLUSH_AS_SENT_MARKER}: the client's head as it came.\n` +
      "    require('../../util/request-utils').wirescryFlushHeadersAsSent(request);\n",
  },
];

/** Mockttp's agent for an upstream HTTP proxy, where a refused CONNECT is turned into an error. */
export const CONNECT_TARGET = 'dist/rules/connect-proxy-agent.js';

/**
 * The edits to CONNECT_TARGET. When an upstream proxy refuses a CONNECT (Wirescry's device egress
 * guard answers 403 to a private address), Mockttp 4.7.0 and later end the request with their own
 * error, so the client gets a 502 and the proxy's answer is lost. 4.6.5 passed that answer on.
 * https-proxy-agent replays the answer, and the request never reaches the proxy (it gets a socket
 * that only reads). With no answer from the proxy at all, Mockttp's error stands.
 */
export const CONNECT_EDITS = [
  {
    name: 'proxy-refusal',
    tag: `            // ${PROXY_REFUSAL_MARKER}:`,
    find: '            if (response?.statusCode !== 200) {\n',
    replace:
      `            // ${PROXY_REFUSAL_MARKER}: the proxy's answer to a refused CONNECT is\n` +
      '            // the response, as in Mockttp 4.6.5. This socket only replays it.\n' +
      '            if (response && response.statusCode !== 200)\n' +
      '                return socket;\n' +
      '            if (response?.statusCode !== 200) {\n',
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
  {
    name: 'ws-backpressure-messages',
    tag: `// ${WS_BACKPRESSURE_MARKER} (`,
    find:
      'function pipeWebSocket(inSocket, outSocket) {\n' +
      '    const onPipeFailed = (op) => (err) => {\n' +
      '        if (!err)\n' +
      '            return;\n' +
      '        inSocket.close();\n' +
      '        console.error(`Websocket ${op} failed`, err);\n' +
      '    };\n' +
      "    inSocket.on('message', (msg, isBinary) => {\n" +
      '        if (isOpen(outSocket)) {\n' +
      "            outSocket.send(msg, { binary: isBinary }, onPipeFailed('message'));\n",
    get replace() {
      return (
        WS_BACKPRESSURE_HELPER +
        'function pipeWebSocket(inSocket, outSocket) {\n' +
        '    const onPipeFailed = (op) => (err) => {\n' +
        '        if (!err)\n' +
        '            return;\n' +
        '        inSocket.close();\n' +
        '        console.error(`Websocket ${op} failed`, err);\n' +
        '    };\n' +
        `    // ${WS_BACKPRESSURE_MARKER}: what's sent on is counted until it's written.\n` +
        '    const wirescryCounted = wirescryWebSocketBackpressure(inSocket, outSocket);\n' +
        "    inSocket.on('message', (msg, isBinary) => {\n" +
        '        if (isOpen(outSocket)) {\n' +
        "            outSocket.send(msg, { binary: isBinary }, wirescryCounted(msg, onPipeFailed('message')));\n"
      );
    },
  },
  {
    name: 'ws-backpressure-ping',
    tag: `wirescryCounted(data, onPipeFailed('ping'))`,
    find: "            outSocket.ping(data, undefined, onPipeFailed('ping'));\n",
    replace: "            outSocket.ping(data, undefined, wirescryCounted(data, onPipeFailed('ping')));\n",
  },
  {
    name: 'ws-backpressure-pong',
    tag: `wirescryCounted(data, onPipeFailed('pong'))`,
    find: "            outSocket.pong(data, undefined, onPipeFailed('pong'));\n",
    replace: "            outSocket.pong(data, undefined, wirescryCounted(data, onPipeFailed('pong')));\n",
  },
  {
    name: 'ws-close-timeout',
    tag: `    // ${WS_CLOSE_MARKER}`,
    find:
      '        skipUTF8Validation: true // Preserve even invalid weird stuff\n' +
      '    });\n' +
      '    return ws;\n',
    replace:
      '        skipUTF8Validation: true // Preserve even invalid weird stuff\n' +
      '    });\n' +
      `    // ${WS_CLOSE_MARKER}: time for what's still being sent to the server to get\n` +
      "    // there after the client has gone. Not set, it's 1 ms, as it is when the server closes first:\n" +
      '    // the client hears of that only when this socket has closed.\n' +
      `    ws._closeTimeout = ${WS_CLOSE_TIMEOUT};\n` +
      "    ws._receiver.prependListener('conclude', () => { ws._closeTimeout = undefined; });\n" +
      '    return ws;\n',
  },
  {
    // Marks a message dropped because the other side's socket wasn't open: the server had closed.
    // A send that was tried and failed isn't marked: its error comes after the message's event has
    // gone out, so "Not passed on" means dropped before sending, not every message that didn't arrive.
    name: 'ws-not-passed-on',
    tag: `        // ${WS_NOT_PASSED_ON_MARKER}:`,
    find:
      "            outSocket.send(msg, { binary: isBinary }, wirescryCounted(msg, onPipeFailed('message')));\n" +
      '        }\n' +
      '    });\n',
    replace:
      "            outSocket.send(msg, { binary: isBinary }, wirescryCounted(msg, onPipeFailed('message')));\n" +
      '        }\n' +
      `        // ${WS_NOT_PASSED_ON_MARKER}: the other side had closed, so this one\n` +
      "        // is dropped. Mockttp's record of it (mockttp-server.js) is told, or it would show as passed on.\n" +
      "        else if (typeof msg === 'object' && msg !== null) {\n" +
      `            (globalThis[Symbol.for('${WS_NOT_PASSED_ON_KEY}')] ??= new WeakSet()).add(msg);\n` +
      '        }\n' +
      '    });\n',
  },
  {
    name: 'flush-as-sent-ws-rejection',
    tag: `            // ${FLUSH_AS_SENT_MARKER}: the server's refusal as it came`,
    find: "            downstreamSocket.write(rawResponse(statusCode || 500, statusMessage || 'Unknown error', (0, header_utils_1.pairFlatRawHeaders)(rawHeaders)));\n",
    replace:
      `            // ${FLUSH_AS_SENT_MARKER}: the server's refusal as it came, one byte to a\n` +
      '            // character, as Node read it: written as UTF-8, its header bytes from 0x80 to 0xFF went out as two.\n' +
      "            downstreamSocket.write(rawResponse(statusCode || 500, statusMessage || 'Unknown error', (0, header_utils_1.pairFlatRawHeaders)(rawHeaders)), 'latin1');\n",
  },
];

/** The part that makes pipeWebSocket stop reading while what it sent on waits (WS_TARGET). */
export const WS_BACKPRESSURE_HELPER =
  `// ${WS_BACKPRESSURE_MARKER} (scripts/patch-mockttp.mjs in Wirescry).\n` +
  '// Bytes of a message, ping or pong: a Buffer, an ArrayBuffer, a string or a list of them.\n' +
  'function wirescryWebSocketSize(data) {\n' +
  '    if (data === undefined || data === null)\n' +
  '        return 0;\n' +
  '    if (Array.isArray(data))\n' +
  '        return data.reduce((total, part) => total + wirescryWebSocketSize(part), 0);\n' +
  "    if (typeof data === 'string')\n" +
  '        return buffer_1.Buffer.byteLength(data);\n' +
  '    return data.byteLength ?? 0;\n' +
  '}\n' +
  '// Stops reading inSocket while what it sent on to outSocket and is still waiting to be written\n' +
  `// counts ${WS_HIGH} or more (each message, ping or pong its bytes and ${WS_OVERHEAD} for ws's record of\n` +
  `// it), and reads it again once that is down to ${WS_LOW}, or outSocket has closed. Returns what wraps\n` +
  "// each send's callback. Its own flag, not inSocket.isPaused: something else may pause or resume it.\n" +
  'function wirescryWebSocketBackpressure(inSocket, outSocket) {\n' +
  '    let waiting = 0;\n' +
  '    let paused = false;\n' +
  '    const readAgain = () => {\n' +
  '        if (!paused)\n' +
  '            return;\n' +
  '        paused = false;\n' +
  '        inSocket.resume();\n' +
  '    };\n' +
  "    outSocket.once('close', () => {\n" +
  '        waiting = 0;\n' +
  '        readAgain();\n' +
  '    });\n' +
  '    return (data, callback) => {\n' +
  `        const size = wirescryWebSocketSize(data) + ${WS_OVERHEAD};\n` +
  '        waiting += size;\n' +
  `        if (!paused && waiting >= ${WS_HIGH}) {\n` +
  '            paused = true;\n' +
  '            inSocket.pause();\n' +
  '        }\n' +
  '        let done = false;\n' +
  '        return (err) => {\n' +
  '            if (!done) {\n' +
  '                done = true;\n' +
  '                waiting = Math.max(0, waiting - size);\n' +
  `                if (waiting <= ${WS_LOW})\n` +
  '                    readAgain();\n' +
  '            }\n' +
  '            callback(err);\n' +
  '        };\n' +
  '    };\n' +
  '}\n';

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
  {
    // The name sent to a server reached by its IP (TLS's server name, and the certificate's check),
    // from the Host as the URL has it (UTILS_TARGET's "host-as-sent"): it was the Host misread one
    // byte to a character, "cafÃ©.test", a name the client never sent.
    name: 'host-as-sent-tls',
    tag: `        // ${HOST_AS_SENT_MARKER}:`,
    find:
      "        (0, header_utils_1.getHeaderValue)(rawHeaders, ':authority') ??\n" +
      "            (0, header_utils_1.getHeaderValue)(rawHeaders, 'host') ??\n" +
      '            socket[socket_extensions_1.TlsMetadata]?.sniHostname ??\n' +
      '            destinationHostname ?? // Use bare IP destination if we have nothing else\n' +
      "            'localhost');\n" +
      '    // Every source above is client-declared, so this tolerates whatever they sent:\n' +
      '    return (0, url_1.splitHostAndPortLeniently)(effectiveHost)[0];\n',
    replace:
      `        // ${HOST_AS_SENT_MARKER}: the Host read back as UTF-8, as in the URL, and the\n` +
      '        // name as punycode, as TLS sends it and as the URL has it.\n' +
      "        (0, request_utils_1.wirescryHostAsSent)((0, header_utils_1.getHeaderValue)(rawHeaders, ':authority')) ??\n" +
      "            (0, request_utils_1.wirescryHostAsSent)((0, header_utils_1.getHeaderValue)(rawHeaders, 'host')) ??\n" +
      '            socket[socket_extensions_1.TlsMetadata]?.sniHostname ??\n' +
      '            destinationHostname ?? // Use bare IP destination if we have nothing else\n' +
      "            'localhost');\n" +
      '    // Every source above is client-declared, so this tolerates whatever they sent:\n' +
      '    const wirescryName = (0, url_1.splitHostAndPortLeniently)(effectiveHost)[0];\n' +
      "    return /[^\\x00-\\x7f]/.test(wirescryName) ? (require('url').domainToASCII(wirescryName) || wirescryName) : wirescryName;\n",
  },
];

/** Mockttp's header helpers, where the headers HTTP/2 forbids are left out. */
export const HEADERS_TARGET = 'dist/util/header-utils.js';

/** The edits to HEADERS_TARGET. */
export const HEADERS_EDITS = [
  {
    name: 'connection-trim',
    tag: `        // ${CONNECTION_MARKER}:`,
    find: "    return rawHeaders.flatMap(([name, value]) => {\n        const lowerName = name.toLowerCase();\n        if (lowerName === 'te') {\n",
    replace:
      '    return rawHeaders.flatMap(([name, value]) => {\n' +
      `        // ${CONNECTION_MARKER}: matched as Node stores them, trimmed.\n` +
      "        const lowerName = name.trim().toLowerCase();\n        if (lowerName === 'te') {\n",
  },
];

/** Mockttp's request utilities: where it writes and records the head of each response. */
export const UTILS_TARGET = 'dist/util/request-utils.js';

/** The edits to UTILS_TARGET. */
export const UTILS_EDITS = [
  {
    // Mockttp's guess at a request Node refused read its first line as 'ascii', which in Node
    // clears each byte's top bit: 0xE7 became "g", so "goo\xE7le.com" was shown as google.com.
    // 'latin1' keeps one byte to a character, as Node reads header values.
    name: 'request-line-latin1',
    tag: `        // ${REQUEST_LINE_MARKER}`,
    find: "        const requestLine = lines[0].subarray(0, lines[0].length).toString('ascii');\n",
    replace:
      `        // ${REQUEST_LINE_MARKER}: 'ascii' clears each byte's top bit, so 0xE7\n` +
      '        // read as "g". One byte to a character instead, as Node reads header values.\n' +
      "        const requestLine = lines[0].subarray(0, lines[0].length).toString('latin1');\n",
  },
  {
    // Header values as UTF-8 here, but one byte to a character (latin1) when Node read the request:
    // Wirescry reads a host's bytes back as UTF-8 (src/backend/invalid-request.ts), and a value
    // already decoded would be decoded twice ("xÃ" and a soft hyphen came out as "xí").
    name: 'headers-latin1',
    tag: `                // ${HEADERS_LATIN1_MARKER}`,
    find: "                .map((headerParts) => headerParts.map(p => p.toString('utf8').trim()));\n",
    replace:
      `                // ${HEADERS_LATIN1_MARKER}: one byte to a character, as Node reads\n` +
      "                // them, so every refused request's values come the same way.\n" +
      "                .map((headerParts) => headerParts.map(p => p.toString('latin1').trim()));\n",
  },
  {
    name: 'host-port-url',
    tag: `                    // ${HOST_PORT_MARKER}`,
    find:
      '                if (hostHeader) {\n' +
      '                    req.destination = (0, url_1.getDestination)(req.protocol, hostHeader);\n' +
      '                }\n',
    replace:
      '                if (hostHeader) {\n' +
      `                    // ${HOST_PORT_MARKER}: a port that isn't a number threw here, and\n` +
      '                    // the request was left with no URL at all. With no destination, the URL\n' +
      '                    // is the request target as sent, below.\n' +
      '                    try {\n' +
      '                        req.destination = (0, url_1.getDestination)(req.protocol, hostHeader);\n' +
      '                    }\n' +
      '                    catch (e) { }\n' +
      '                }\n',
  },
  {
    // Node reads a header one byte to a character, so a Host sent in UTF-8 ("café.test") arrived as
    // "cafÃ©.test", and the URL Mockttp built from it, and so the connection, went to its punycode
    // (xn--caf-1ea30a.test): a host the client never named. Read back as UTF-8 when its bytes are
    // valid UTF-8; otherwise as before, so a lone latin1 byte (Node's own client sends é as E9) still
    // means that character. (Latin1 text whose bytes happen to be UTF-8, "Ã©", is read as é: no way
    // to tell the two apart.) The URL then reads the name as it reads any other: one with a character
    // IDNA drops, a soft hyphen say, goes to the name without it, and the row shows that name, as for
    // a Host sent byte by byte (test/hidden-ordinary.test.ts).
    name: 'host-as-sent-helper',
    tag: `// ${HOST_AS_SENT_MARKER}: helper`,
    find: 'function preprocessRequest(req, options) {\n',
    replace:
      `// ${HOST_AS_SENT_MARKER}: helper. A Host or :authority value, read back as UTF-8\n` +
      '// when its bytes are UTF-8; otherwise as it came.\n' +
      "const wirescryUtf8 = new TextDecoder('utf-8', { fatal: true });\n" +
      'function wirescryHostAsSent(value) {\n' +
      "    if (typeof value !== 'string' || !/[\\x80-\\xff]/.test(value) || /[^\\x00-\\xff]/.test(value))\n" +
      '        return value;\n' +
      "    try { return wirescryUtf8.decode(Buffer.from(value, 'latin1')); }\n" +
      '    catch { return value; }\n' +
      '}\n' +
      'exports.wirescryHostAsSent = wirescryHostAsSent;\n' +
      'function preprocessRequest(req, options) {\n',
  },
  {
    name: 'host-as-sent',
    tag: `        // ${HOST_AS_SENT_MARKER}`,
    find:
      '        const urlDestination = (0, url_1.getDestination)(req.protocol, (!isTunnelToIp\n' +
      '            ? (req.socket[socket_extensions_1.LastTunnelAddress] ?? // Tunnel domain name is preferred if available\n' +
      "                (0, header_utils_1.getHeaderValue)(rawHeaders, ':authority') ??\n" +
      "                (0, header_utils_1.getHeaderValue)(rawHeaders, 'host') ??\n" +
      '                req.socket[socket_extensions_1.TlsMetadata]?.sniHostname)\n' +
      "            : ((0, header_utils_1.getHeaderValue)(rawHeaders, ':authority') ??\n" +
      "                (0, header_utils_1.getHeaderValue)(rawHeaders, 'host') ??\n",
    replace:
      `        // ${HOST_AS_SENT_MARKER}: Host and :authority read back as UTF-8 (wirescryHostAsSent).\n` +
      '        const urlDestination = (0, url_1.getDestination)(req.protocol, (!isTunnelToIp\n' +
      '            ? (req.socket[socket_extensions_1.LastTunnelAddress] ?? // Tunnel domain name is preferred if available\n' +
      "                wirescryHostAsSent((0, header_utils_1.getHeaderValue)(rawHeaders, ':authority')) ??\n" +
      "                wirescryHostAsSent((0, header_utils_1.getHeaderValue)(rawHeaders, 'host')) ??\n" +
      '                req.socket[socket_extensions_1.TlsMetadata]?.sniHostname)\n' +
      "            : (wirescryHostAsSent((0, header_utils_1.getHeaderValue)(rawHeaders, ':authority')) ??\n" +
      "                wirescryHostAsSent((0, header_utils_1.getHeaderValue)(rawHeaders, 'host')) ??\n",
  },
  {
    name: 'target-path',
    tag: `            // ${TARGET_PATH_MARKER}`,
    find:
      '            req.path = (isAbsolute\n' +
      '                ? (0, url_1.getPathFromAbsoluteUrl)(rawUri)\n' +
      '                : rawUri) || undefined;\n',
    replace:
      `            // ${TARGET_PATH_MARKER}: the URL below is built from the host for a target\n` +
      '            // that is a path, and is the target for one that is a URL. Only the target as sent\n' +
      '            // tells which, and so whether the URL holds a host the client never sent as one.\n' +
      '            // An empty target too: the URL is then built from the host alone.\n' +
      '            req.path = rawUri;\n',
  },
  {
    name: 'flush-as-sent-helper',
    tag: `// ${FLUSH_AS_SENT_MARKER} (scripts/patch-mockttp.mjs in Wirescry).`,
    find: 'const writeHead = (response, status, statusMessage, headers) => {\n',
    replace:
      FLUSH_AS_SENT_HELPER.slice(1) + 'const writeHead = (response, status, statusMessage, headers) => {\n',
  },
  {
    name: 'bounded-body-helper',
    tag: `// ${BOUNDED_BODY_MARKER} (scripts/patch-mockttp.mjs in Wirescry).`,
    find: 'const parseBodyStream = (bodyStream, maxSize, getHeaders) => {\n',
    replace:
      BOUNDED_BODY_HELPER.slice(1) + 'const parseBodyStream = (bodyStream, maxSize, getHeaders) => {\n',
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
    tag: `                        // ${LISTEN_MARKER}:`,
    find: '                        server.listen(port);\n',
    replace:
      '                        // ' +
      LISTEN_MARKER +
      ': the one Wirescry set, or all addresses as before.\n' +
      '                        server.listen(port, this.wirescryListenHost);\n',
  },
  {
    name: 'h2-refusal-reason',
    tag: `            // ${H2_REASON_MARKER}:`,
    find:
      '        if (stream && !stream.destroyed && !stream.headersSent) {\n' +
      "            stream.respond({ ':status': 400 }, { endStream: true });\n",
    replace:
      '        if (stream && !stream.destroyed && !stream.closed && !stream.headersSent) {\n' +
      `            // ${H2_REASON_MARKER}: the reason, which Mockttp leaves out. And not for a\n` +
      '            // stream the client has already reset: Node throws, and the error is never reported.\n' +
      "            stream.respond({ ':status': 400, 'content-type': 'text/plain; charset=utf-8' });\n" +
      '            stream.end(`Bad request: ${error.message}\\n`);\n',
  },
  {
    name: 'h2-refusal-headers',
    tag: `                // ${H2_REASON_MARKER}: the headers sent`,
    find: "                statusMessage: '', // H2 has no status messages\n                headers: {},\n                rawHeaders: [],\n",
    replace:
      "                statusMessage: '', // H2 has no status messages\n" +
      `                // ${H2_REASON_MARKER}: the headers sent above.\n` +
      "                headers: { 'content-type': 'text/plain; charset=utf-8' },\n" +
      "                rawHeaders: [['content-type', 'text/plain; charset=utf-8']],\n",
  },
  {
    name: 'client-error-reason-h1',
    tag: `            // ${CLIENT_ERROR_REASON_MARKER}: HTTP/1`,
    find: '            this.announceClientErrorAsync(emitter, socket, { errorCode, request, response });\n',
    replace:
      `            // ${CLIENT_ERROR_REASON_MARKER}: HTTP/1. The event has the code only; the\n` +
      '            // message says more, e.g. "Invalid port: abc" for a request whose host has none.\n' +
      '            this.announceClientErrorAsync(emitter, socket, { errorCode, errorMessage: error.message, request, response });\n',
  },
  {
    name: 'client-error-reason-h2',
    tag: `            // ${CLIENT_ERROR_REASON_MARKER}: HTTP/2`,
    find: '        this.announceClientErrorAsync(this.eventEmitter, session.initialSocket, {\n            errorCode: error.code,\n',
    replace:
      '        this.announceClientErrorAsync(this.eventEmitter, session.initialSocket, {\n' +
      '            errorCode: error.code,\n' +
      `            // ${CLIENT_ERROR_REASON_MARKER}: HTTP/2, as for HTTP/1.\n` +
      '            errorMessage: error.message,\n',
  },
  {
    name: 'ws-not-passed-on-event',
    tag: `                // ${WS_NOT_PASSED_ON_MARKER}:`,
    find: '                isBinary,\n                eventTimestamp: now(),\n',
    replace:
      '                isBinary,\n' +
      `                // ${WS_NOT_PASSED_ON_MARKER}: one pipeWebSocket\n` +
      '                // (websocket-step-impls.js) dropped because the other side had closed. Read here, after\n' +
      "                // every 'message' listener has run.\n" +
      `                ...(globalThis[Symbol.for('${WS_NOT_PASSED_ON_KEY}')]?.has(content) ? { wirescryNotPassedOn: true } : {}),\n` +
      '                eventTimestamp: now(),\n',
  },
];

/** Mockttp's URL helpers, where a host a client names is split into host and port. */
export const URL_TARGET = 'dist/util/url.js';

/**
 * The edits to URL_TARGET. Node's HTTP/2 client sends an IPv6 address's :authority without brackets
 * ("::1:54561" for https://[::1]:54561). Mockttp 4.7.0 takes that for one address with no port, so
 * the request's URL is wrong ("[::1:8001]") or, for a port of five digits, not a URL at all, and the
 * request is refused. Mockttp 4.6.5 split it at the last colon; so does this, when what comes
 * before is an IPv6 address and what comes after is a port. This function also reads a rule's
 * replacement host and a tunnel's address, where the same reading is right.
 */
export const URL_EDITS = [
  {
    name: 'ipv6-authority-port',
    tag: `    // ${IPV6_AUTHORITY_MARKER}:`,
    find: 'const splitHostAndPortLeniently = (host) => {\n    const parsed = tryToSplitHostAndPort(host);\n',
    replace:
      'const splitHostAndPortLeniently = (host) => {\n' +
      `    // ${IPV6_AUTHORITY_MARKER}: "::1:54561" (no brackets, two or more colons) is\n` +
      "    // ::1 and port 54561 when the part before the last colon is an IPv6 address (Node's check, not\n" +
      "    // Mockttp's looser one) and the part after is a port's digits, as Mockttp 4.6.5 read it.\n" +
      "    if (typeof host === 'string' && !host.startsWith('[') && host.indexOf(':') !== host.lastIndexOf(':')) {\n" +
      "        const wirescryColon = host.lastIndexOf(':');\n" +
      '        const wirescryPort = host.slice(wirescryColon + 1);\n' +
      "        if (/^\\d{1,5}$/.test(wirescryPort) && Number(wirescryPort) <= 65535 && require('net').isIPv6(host.slice(0, wirescryColon)))\n" +
      '            return [host.slice(0, wirescryColon), wirescryPort];\n' +
      '    }\n' +
      '    const parsed = tryToSplitHostAndPort(host);\n',
  },
  {
    // parseInt reads a port up to its first character that isn't a digit: a tunnel to
    // "x.test:8e1", or a Host naming it, went to port 8, and "x.test:80\evil" to port 80, as if the
    // client had named them. Mockttp already refuses a port that isn't a number at all ("abc"),
    // for a tunnel and a request alike; a port with anything but digits is refused the same way.
    name: 'strict-port',
    tag: `    // ${STRICT_PORT_MARKER}:`,
    find: '    const port = portString\n        ? parseInt(portString, 10)\n',
    replace:
      `    // ${STRICT_PORT_MARKER}: parseInt read "8e1" as 8 and "80\\evil" as 80, so a port\n` +
      "    // that isn't one sent the request to another. Anything but ASCII digits, after the space\n" +
      '    // parseInt skips ("x.test: 80"), is no port.\n' +
      '    const port = portString\n' +
      '        ? (/^\\s*[0-9]+$/.test(portString) ? parseInt(portString, 10) : NaN)\n',
  },
  {
    // Port 0 isn't one a connection can be made to, and Node reads a port of 0 as none: Mockttp
    // passed it on as 0, so a request to "x.test:0" went to port 80 (443 over TLS), as if the
    // client had named it. A port over 65535 failed later, saying only "Invalid URL". Both are
    // refused here, as "abc" is, naming the port as sent.
    name: 'port-range',
    tag: `    // ${PORT_RANGE_MARKER}:`,
    find: '    if (isNaN(port)) {\n        throw new Error(`Invalid port: ${portString}`);\n',
    replace:
      `    // ${PORT_RANGE_MARKER}: Node reads a port of 0 as none, so "x.test:0" went to port\n` +
      '    // 80. No port a connection can be made to is outside 1 to 65535.\n' +
      '    if (isNaN(port) || port < 1 || port > 65535) {\n' +
      '        throw new Error(`Invalid port: ${portString}`);\n',
  },
  {
    // getDestination checks what a client sent; a URL a rule gives (a plugin's beforeRequest, or
    // a WebSocket's transformRequest) goes through getEffectivePort instead, and its "0" became
    // the number 0, which Node reads as no port: the request went to port 80 or 443.
    name: 'effective-port-range',
    tag: `    // ${EFFECTIVE_PORT_MARKER}:`,
    find: '    if (url.port) {\n        return parseInt(url.port, 10);\n    }\n',
    replace:
      `    // ${EFFECTIVE_PORT_MARKER}: Node reads a port of 0 as none, so a rule's URL naming\n` +
      '    // port 0 went to port 80. Only 1 to 65535 is a port a connection can be made to; a port\n' +
      '    // given as the number 0 is one too, not none.\n' +
      "    if (url.port !== undefined && url.port !== null && url.port !== '') {\n" +
      '        const port = /^[0-9]+$/.test(String(url.port)) ? parseInt(url.port, 10) : NaN;\n' +
      '        if (isNaN(port) || port < 1 || port > 65535)\n' +
      '            throw new Error(`Invalid port: ${url.port}`);\n' +
      '        return port;\n' +
      '    }\n',
  },
];

/** The text the packaging check looks for in TARGET: every part of the patch is in place. */
export const MARKERS = [UPGRADE_MARKER, FLUSH_AS_SENT_MARKER, BOUNDED_BODY_MARKER];

/** The same for SERVER_TARGET. */
export const SERVER_MARKERS = [UPGRADE_MARKER, TUNNEL_CERT_MARKER, WHOLE_HEAD_MARKER];

/** The same for UTILS_TARGET. */
export const UTILS_MARKERS = [
  REQUEST_LINE_MARKER,
  HEADERS_LATIN1_MARKER,
  HOST_PORT_MARKER,
  HOST_AS_SENT_MARKER,
  TARGET_PATH_MARKER,
  FLUSH_AS_SENT_MARKER,
  BOUNDED_BODY_MARKER,
];

/** The same for HEADERS_TARGET. */
export const HEADERS_MARKERS = [CONNECTION_MARKER];

/** The same for LISTEN_TARGET. */
export const LISTEN_MARKERS = [
  LISTEN_MARKER,
  H2_REASON_MARKER,
  CLIENT_ERROR_REASON_MARKER,
  WS_NOT_PASSED_ON_MARKER,
];

/** The same for URL_TARGET. */
export const URL_MARKERS = [
  IPV6_AUTHORITY_MARKER,
  STRICT_PORT_MARKER,
  PORT_RANGE_MARKER,
  EFFECTIVE_PORT_MARKER,
];

/** The same for CERT_TARGET. */
export const CERT_MARKERS = [TUNNEL_CERT_MARKER];

/** The same for PASSTHROUGH_TARGET. */
export const PASSTHROUGH_MARKERS = [IPV6_TLS_MARKER, HOST_AS_SENT_MARKER];

/** The same for SOCKET_TARGET. */
export const SOCKET_MARKERS = [SOCKET_LOOP_MARKER];

/** The same for WS_TARGET. */
export const WS_MARKERS = [
  WS_LOOP_MARKER,
  WS_BACKPRESSURE_MARKER,
  WS_CLOSE_MARKER,
  WS_NOT_PASSED_ON_MARKER,
  FLUSH_AS_SENT_MARKER,
];

/** The same for EXCHANGE_TARGET. */
export const EXCHANGE_MARKERS = [FLUSH_AS_SENT_MARKER];

/** The same for CONNECT_TARGET. */
export const CONNECT_MARKERS = [PROXY_REFUSAL_MARKER];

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
    [URL_TARGET, URL_EDITS],
    [CERT_TARGET, CERT_EDITS],
    [PASSTHROUGH_TARGET, PASSTHROUGH_EDITS],
    [SOCKET_TARGET, SOCKET_EDITS],
    [WS_TARGET, WS_EDITS],
    [EXCHANGE_TARGET, EXCHANGE_EDITS],
    [CONNECT_TARGET, CONNECT_EDITS],
    [HEADERS_TARGET, HEADERS_EDITS],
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
      `Mockttp: ${result} (upgrade offers, HTTP/2 per-connection headers, listening address, HTTP/2 refusal reasons, client error reasons, IPv6 authority with a port, IPv6 upstream TLS host, certificates for unnamed tunnels, loops by both ends, WebSocket loops, WebSocket backpressure, WebSocket close timeout, WebSocket messages not passed on, upstream proxy refusals, whole heads for client errors, request line as latin1, header values as latin1, URL despite a bad Host port, Host as sent in UTF-8, target as sent, ports are digits, ports in range, URL ports in range, early heads as latin1, bounded callback bodies).`,
    );
  } catch (error) {
    console.error(`Mockttp patch failed. ${error instanceof Error ? error.message : error}`);
    console.error('See scripts/patch-mockttp.mjs for what to do.');
    process.exit(1);
  }
}
