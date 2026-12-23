import net from 'node:net';
import * as mockttp from 'mockttp';
import type {
  BodySide,
  ExchangeDetail,
  ExchangeSource,
  ExchangeSummary,
  ExchangeTiming,
  HandledBy,
} from '../shared/api';
import {
  describeBlocked,
  describeFailure,
  describePartialFailure,
  describeClosedAfterInvalid,
  describeRuleEnded,
  upstreamErrorCode,
  urlUserInfo,
} from '../shared/failure';
import type { BodyStore, BodyWriter } from './body-store';
import type { CertificateAuthority } from './ca';
import { HOST_NAME as DOCKER_HOST_NAME } from './docker/container';
import { isLoopbackHost } from './upstream-target';
import {
  invalidAnswer,
  invalidExchange,
  isBodyError,
  parseClientError,
  type ClientErrorEvent,
  type InvalidAnswer,
} from './invalid-request';
import { GUARD_HEADER, startEgressGuard, type EgressGuard, type EgressGuardOptions } from './egress-guard';
import { describeGrpcTimeout, grpcDeadlinePassed, grpcResultOf, isGrpcContentType } from '../shared/grpc';
import { SETUP_HOST, setupPageHtml } from './setup-page';
import type { RequestStore } from './store';
import type { WebSocketStore } from './websocket-store';

/**
 * How much of each body Mockttp itself buffers. Bodies are captured by streaming
 * their chunks into the BodyStore instead, so this only needs to cover small
 * things like the 502 bodies Mockttp writes for upstream errors.
 */
export const MOCKTTP_BUFFER_LIMIT = 64 * 1024;

export interface ProxyOptions {
  ca: CertificateAuthority;
  store: RequestStore;
  bodies: BodyStore;
  websockets: WebSocketStore;
  /** Called whenever an exchange is added or updated. */
  onExchange: (exchange: ExchangeDetail) => void;
  /** While this returns true, new exchanges pass through but aren't recorded. */
  isPaused?: () => boolean;
  /** Whether a new request came from Wirescry's composer: it's then recorded even while paused. */
  isComposed?: (
    remotePort: number | undefined,
    remoteAddress: string | undefined,
    exchangeId: string,
  ) => boolean;
  /**
   * Fixed port. Omitted, Mockttp picks the lowest free one from 8000; 0, the system picks any
   * free one (for ports nobody types in, like device listeners').
   */
  port?: number;
  /** Where Mockttp looks for the lowest free port when `port` is omitted: 8000 and up by default. */
  portRange?: { startPort: number; endPort: number };
  /** Extra CAs to trust for upstream servers (PEM). */
  upstreamCAs?: string[];
  /** Extra rules (from plugins) that run before normal pass-through, in order. */
  extraRules?: () => mockttp.RequestRuleData[];
  /** Which plugin rule a Mockttp rule id belongs to, for the traffic list. */
  describeRule?: (ruleId: string | undefined) => HandledBy | undefined;
  /** Whether that rule closes the connection or never answers. */
  ruleEndsWithoutResponse?: (ruleId: string | undefined) => boolean;
  /**
   * Called when a browser proves over HTTPS that it trusts the CA, with its User-Agent. Strictly,
   * that some HTTPS client reached the check without refusing the certificate: one that doesn't
   * check certificates at all passes too. Good enough for showing setup progress.
   */
  onCATrusted?: (userAgent: string) => void;
  /** Called when a client refuses the certificate on its way to the setup page's check. */
  onCAUntrusted?: () => void;
  /**
   * Called when a client refuses the certificate on its way anywhere else, with the hostname it
   * asked for, if any (untrusted: whatever the client sent).
   */
  onCertificateRefused?: (host: string | undefined) => void;
  /**
   * Whether to accept a connection from this non-loopback address: a Docker container on
   * Linux, whose connections come from Docker's bridge networks. The connection waits for the
   * answer, which may take a lookup. Anything else (or a throw) drops it.
   */
  acceptConnection?: (address: string) => boolean | Promise<boolean>;
  /** The device this listener serves, if not this computer: written onto every exchange. */
  source?: ExchangeSource;
  /**
   * Whether requests for host.docker.internal go to this computer (false: they go where DNS
   * says, like any other host). Only the main listener does this, for Docker containers.
   */
  dockerHostToLocalhost?: boolean;
  /**
   * Keeps this listener's traffic from this computer and its local networks (unless
   * `allowLocal` says otherwise): every pass-through, plugin rules' included, goes upstream
   * through an egress guard that checks each address after DNS. For device listeners.
   */
  egress?: EgressGuardOptions;
  /** For tests: the system to act as (see listensOnLoopbackOnly). */
  platform?: NodeJS.Platform;
}

export interface RunningProxy {
  port: number;
  /** Re-reads `extraRules`, e.g. after a plugin changes its rules. */
  refreshRules(): Promise<void>;
  /** With `egress`: closes open connections to destinations that are refused now. */
  recheckDestinations?(): void;
  stop(): Promise<void>;
}

function hostOf(req: mockttp.InitiatedRequest): string {
  try {
    return new URL(req.url).host;
  } catch {
    return req.headers.host ?? `${req.destination.hostname}:${req.destination.port}`;
  }
}

function timingOf(events: mockttp.TimingEvents): ExchangeTiming {
  return {
    startTimestamp: events.startTimestamp,
    bodyReceivedTimestamp: events.bodyReceivedTimestamp,
    headersSentTimestamp: events.headersSentTimestamp,
    responseSentTimestamp: events.responseSentTimestamp,
    abortedTimestamp: events.abortedTimestamp,
  };
}

/** The message from the body of a 502 that Mockttp generated, e.g. "Error: connect ECONNREFUSED ...". */
function errorBodyMessage(body: Buffer): string | undefined {
  const text = body.subarray(0, 1000).toString('utf8').trim();
  return text ? text.replace(/^Error:\s*/, '') : undefined;
}

export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const v4 = address.startsWith('::ffff:') ? address.slice(7) : address;
  return v4.startsWith('127.') || address === '::1';
}

/**
 * Alerts OpenSSL words without "alert", so Mockttp doesn't count them as refusals under Node:
 * nor should it in the app.
 */
const UNWORDED_ALERTS = new Set([
  'TLSV1_ALERT_CERTIFICATE_UNOBTAINABLE',
  'TLSV1_ALERT_BAD_CERTIFICATE_STATUS_RESPONSE',
  'TLSV1_ALERT_BAD_CERTIFICATE_HASH_VALUE',
]);

/**
 * Adds words for a TLS alert the client sent to the error, from its code, as OpenSSL words it.
 * Mockttp tells a refused certificate from other failures by OpenSSL's words ("alert unknown
 * ca"), but Electron's Node uses BoringSSL, which words them differently
 * ("TLSV1_ALERT_UNKNOWN_CA"), so in the app every refusal was an unknown error.
 */
export function addOpenSslAlertReason(error: unknown): void {
  if (!(error instanceof Error)) return;
  const code = String((error as { code?: unknown }).code);
  const alert = /^ERR_SSL_((?:SSLV3|TLSV1)_ALERT_[A-Z0-9_]+)$/.exec(code)?.[1];
  if (!alert || UNWORDED_ALERTS.has(alert)) return;
  const reason = alert.toLowerCase().replace(/_/g, ' ');
  if (!error.message.includes(reason)) error.message += ` (${reason})`;
}

/**
 * Has every failed handshake's error worded for Mockttp before Mockttp reads it. The server
 * hands each listener on to the TLS server inside it in the order added (prepending doesn't
 * carry over), so Mockttp's own listeners are added again after this one.
 */
function recognizeTlsAlerts(server: mockttp.Mockttp): void {
  const listener = (server as unknown as { server?: net.Server }).server;
  if (!listener) throw new Error("Can't read the proxy's TLS failures");
  const mockttpListeners = listener.rawListeners('tlsClientError') as ((...args: unknown[]) => void)[];
  for (const other of mockttpListeners) listener.removeListener('tlsClientError', other);
  listener.on('tlsClientError', addOpenSslAlertReason);
  for (const other of mockttpListeners) listener.on('tlsClientError', other);
}

/**
 * Keeps answering a client that closes its side after a whole request, when the request is for an
 * https:// URL sent in plain text. BusyBox wget, Alpine's, does that for every HTTPS URL through a
 * proxy: it sends `GET https://…` to http_proxy, then closes its side and waits. Browsers never
 * send such a request (they tunnel HTTPS with CONNECT), and they cancel a request by closing the
 * connection, which looks the same; so for any other request a close still means the client gave
 * up. Node's HTTP server closes our side when the client's closes, so the request is aborted,
 * unless its undocumented httpAllowHalfOpen is set and the socket is allowHalfOpen. That stays so
 * for the rest of the connection: only clients that aren't browsers send such a request.
 */
function answerHalfClosedHttpsRequests(server: mockttp.Mockttp): void {
  const listener = (server as unknown as { server?: { _httpServer?: unknown } }).server;
  const httpServer = listener?._httpServer as (net.Server & { httpAllowHalfOpen?: unknown }) | undefined;
  if (!httpServer || typeof httpServer.httpAllowHalfOpen !== 'boolean') {
    throw new Error("Can't set the proxy to answer clients that have finished sending");
  }
  // Node keeps the request when the client's side closes; any other request's socket still
  // closes then (it isn't allowHalfOpen), so the request is still seen as given up.
  httpServer.httpAllowHalfOpen = true;
  httpServer.prependListener('request', (req: { url?: string; socket: net.Socket }) => {
    if (/^https:\/\//i.test(req.url ?? '')) req.socket.allowHalfOpen = true;
  });
}

/** Icons browsers ask a site for by name, without being told (iOS Safari for the last two). */
const ICON_PATHS = new Set(['/favicon.ico', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']);

/** How long a connection from another address may wait to be accepted. */
const ACCEPT_TIMEOUT_MS = 5000;

/**
 * On Linux, Mockttp listens on every network interface (Docker's bridge networks need that); on
 * Windows and macOS it listens on loopback only, and this is a second layer. Drop
 * connections from other machines, so the proxy isn't open to the local network. Others are
 * offered to `accept` first, and handed to Mockttp only once it says yes: wrapping the server's
 * 'connection' event, so no listener of Mockttp's sees a connection that wasn't accepted, and
 * nothing is read from it until then.
 */
function restrictToLoopback(
  server: mockttp.Mockttp,
  accept?: (address: string) => boolean | Promise<boolean>,
): { stop(): void } {
  const listener = (server as unknown as { server?: net.Server }).server;
  if (!listener) throw new Error("Can't restrict the proxy to this machine");
  const emit = listener.emit.bind(listener) as (event: string | symbol, ...args: unknown[]) => boolean;
  listener.emit = ((event: string | symbol, ...args: unknown[]): boolean => {
    if (event !== 'connection') return emit(event, ...args);
    const socket = args[0] as net.Socket;
    const address = socket.remoteAddress;
    if (isLoopback(address)) return emit(event, ...args);
    let answer: boolean | Promise<boolean>;
    try {
      answer = !!address && !!accept && accept(address);
    } catch {
      answer = false;
    }
    if (answer === true) return emit(event, ...args);
    if (answer === false) {
      socket.destroy();
      return true;
    }
    // Nothing else listens to it yet: an error now (a reset while waiting) would otherwise be
    // thrown, and take the backend down.
    const onError = (): void => {
      socket.destroy();
    };
    socket.on('error', onError);
    pending.add(socket);
    const timer = setTimeout(() => socket.destroy(), ACCEPT_TIMEOUT_MS);
    socket.once('close', () => {
      clearTimeout(timer);
      pending.delete(socket);
    });
    answer.then(
      (ok) => {
        clearTimeout(timer);
        pending.delete(socket);
        if (ok && !socket.destroyed && !stopped) {
          socket.off('error', onError);
          emit(event, ...args);
        } else socket.destroy();
      },
      () => socket.destroy(),
    );
    return true;
  }) as typeof listener.emit;
  const pending = new Set<net.Socket>();
  let stopped = false;
  return {
    /** Drops connections still waiting to be accepted, so none reaches a stopped proxy. */
    stop: () => {
      stopped = true;
      for (const socket of pending) socket.destroy();
      pending.clear();
    },
  };
}

/**
 * Linux only (Windows and macOS use assertNothingAnswersLoopback). Mockttp listens on all
 * addresses (::) there; some systems allow that even when another program already has 127.0.0.1,
 * or all of IPv4 (0.0.0.0), on that port (measured on macOS), and that program then answers
 * 127.0.0.1, where Wirescry's users send their traffic. So check both are free first. (Another
 * program on ::1 alone doesn't take 127.0.0.1, so it doesn't count.)
 */
async function assertLoopbackPortFree(port: number): Promise<void> {
  for (const host of ['127.0.0.1', '0.0.0.0']) {
    const probe = net.createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen({ port, host, exclusive: true }, () => resolve());
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  }
}

interface ResponseHead {
  statusCode?: number;
  statusMessage?: string;
  rawHeaders: mockttp.RawHeaders;
}

/** What Mockttp's passthrough rule events carry, as far as the proxy uses it. */
interface PassthroughEventData {
  statusCode?: number;
  statusMessage?: string;
  rawHeaders?: mockttp.RawHeaders;
  /** On 'passthrough-abort': Mockttp dropped the upstream request because the client went away. */
  downstreamAborted?: boolean;
  error?: { code?: string; message?: string };
}

function mediaType(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  return value?.split(';')[0]?.trim().toLowerCase() || undefined;
}

/** A gRPC call's summary fields: that it's gRPC, and its status and message if it has one. */
function grpcFields(
  grpc: boolean | undefined,
  headers: mockttp.RawHeaders,
  trailers: mockttp.RawTrailers | undefined,
): Pick<ExchangeSummary, 'grpc' | 'grpcStatus' | 'grpcMessage'> {
  if (!grpc) return {};
  const result = grpcResultOf(headers, trailers);
  return {
    grpc: true as const,
    ...(result ? { grpcStatus: result.status } : {}),
    ...(result?.message !== undefined ? { grpcMessage: result.message } : {}),
  };
}

function rawHeader(headers: mockttp.RawHeaders, name: string): string | undefined {
  return headers.find(([key]) => key.toLowerCase() === name)?.[1];
}

/** How often a response's size so far is reported while it arrives, at most. */
const RECEIVED_EVERY_MS = 250;
/**
 * How long a response that broke off keeps its body open for its last bytes, if they haven't come
 * yet. Mockttp sends them when the response closes, just after its 'abort' event.
 */
const LATE_BODY_MS = 500;

/** Ports a proxy without a fixed one tries when another program has 127.0.0.1 on its choice. */
const LOOPBACK_TAKEN_ATTEMPTS = 5;

/** Ports of a range tried, on Windows and macOS, before the system's choice. */
const RANGE_ATTEMPTS = 64;

/**
 * How long the check that nothing answers 127.0.0.1 on a port waits: a refusal took under 2 ms
 * on Windows and macOS. Short, as a range may check many ports.
 */
const LOOPBACK_PROBE_MS = 250;

/**
 * Whether the proxy listens on loopback only (127.0.0.1, with ::1 held beside it), so nothing
 * listens on the network: Windows then doesn't ask to let Wirescry through its firewall. On
 * Linux it listens on all addresses, as containers on Docker's bridge networks reach it at the
 * bridge's address. Elsewhere every connection that isn't from loopback is refused anyway
 * (restrictToLoopback), Docker Desktop's included, which arrive from 127.0.0.1.
 */
export function listensOnLoopbackOnly(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'darwin';
}

export async function startProxy(options: ProxyOptions): Promise<RunningProxy> {
  const guard = options.egress ? await startEgressGuard(options.egress) : undefined;
  let running: RunningProxy;
  try {
    const first = options.port ?? options.portRange ?? { startPort: 8000, endPort: 65535 };
    const start = (port: PortChoice): Promise<RunningProxy> => startListener(options, guard, port);
    running = listensOnLoopbackOnly(options.platform ?? process.platform)
      ? await onFreePort(start, first)
      : await onFreeLoopback(start, first);
  } catch (error) {
    await guard?.stop();
    throw error;
  }
  return {
    port: running.port,
    refreshRules: running.refreshRules,
    ...(guard ? { recheckDestinations: () => guard.recheck() } : {}),
    stop: async () => {
      await running.stop();
      await guard?.stop();
    },
  };
}

/**
 * On Windows and macOS: starts with `start` on the first port of a range where it can, a port at
 * a time, as Mockttp's own choice would listen on every address to check one (see
 * listensOnLoopbackOnly). A port another program answers on 127.0.0.1, or has taken, is passed
 * over; after RANGE_ATTEMPTS of them, or at the range's end, the system picks one. A fixed port's
 * failure is final; with the system's choice, it tries again as onFreeLoopback does.
 */
export async function onFreePort<T>(start: (port: number) => Promise<T>, first: PortChoice): Promise<T> {
  if (typeof first === 'number') {
    return first === 0 ? onFreeLoopback((port) => start(port as number), 0) : start(first);
  }
  const last = Math.min(first.endPort, first.startPort + RANGE_ATTEMPTS - 1);
  for (let port = first.startPort; port <= last; port += 1) {
    try {
      return await start(port);
    } catch (error) {
      if (!portTaken(error)) throw error;
    }
  }
  return onFreeLoopback((port) => start(port as number), 0);
}

/** Whether starting failed because that port is someone else's. */
function portTaken(error: unknown): boolean {
  const failure = error as { code?: string; loopbackTaken?: number };
  return failure.code === 'EADDRINUSE' || failure.code === 'EACCES' || failure.loopbackTaken !== undefined;
}

/**
 * Throws EADDRINUSE, with the port, when another program answers 127.0.0.1 on it: one listening
 * on all addresses lets Wirescry listen on 127.0.0.1 beside it, which would take its traffic
 * there (measured on Windows and macOS). Connecting, unlike listening on all addresses to check,
 * doesn't bring up Windows' firewall prompt. The other program sees a connection that closes at
 * once, without a request. No answer in time counts as free: the listen decides.
 */
export async function assertNothingAnswersLoopback(port: number, host = '127.0.0.1'): Promise<void> {
  const answered = await new Promise<boolean>((resolve) => {
    const socket = net.connect({ port, host });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, LOOPBACK_PROBE_MS);
    socket.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    socket.once('connect', () => {
      clearTimeout(timer);
      // Connected to itself (TCP allows it when the system picks the probed port as this side's):
      // nothing else is there.
      if (socket.localPort === port && socket.localAddress === socket.remoteAddress) {
        socket.destroy();
        resolve(false);
        return;
      }
      resolve(true);
      // Closed politely, not reset: it's another program's connection. What it sends is read and
      // dropped, so the close isn't turned into a reset either.
      socket.resume();
      socket.end();
      socket.once('close', () => clearTimeout(linger));
      const linger = setTimeout(() => socket.destroy(), 5000);
      linger.unref();
    });
  });
  if (!answered) return;
  const error = new Error(
    `listen EADDRINUSE: address already in use ${host}:${port}`,
  ) as NodeJS.ErrnoException & {
    port?: number;
  };
  error.code = 'EADDRINUSE';
  error.port = port;
  throw error;
}

/**
 * Throws unless Mockttp listens on 127.0.0.1 alone: without the Mockttp patch (scripts/
 * patch-mockttp.mjs) it would listen on all addresses, and Windows would ask about its firewall.
 */
export function assertListensOnLoopback(server: Pick<mockttp.Mockttp, 'port'>): void {
  const listener = (server as unknown as { server?: net.Server }).server;
  const address = listener?.address();
  if (typeof address === 'object' && address?.address === '127.0.0.1') return;
  throw new Error(
    `The proxy should listen on 127.0.0.1 only, but listens on ${typeof address === 'object' ? address?.address : address}: Mockttp is not patched. Run \`node scripts/patch-mockttp.mjs\`.`,
  );
}

/**
 * On Windows and macOS: listens on ::1 on the proxy's port too, as Mockttp listens on 127.0.0.1
 * only there, and hands those connections to Mockttp, so `localhost`, which many clients try on
 * ::1 first, still reaches the proxy. Without IPv6 it returns undefined. When another program has
 * ::1 there, a fixed port goes on without it (127.0.0.1 is Wirescry's, and it's the address
 * Wirescry gives out), and any other throws with `loopbackTaken` set, to move on to another port.
 */
export async function holdIpv6Loopback(
  server: Pick<mockttp.Mockttp, 'port'>,
  fixed: boolean,
  /** For tests: an address to hold in place of ::1. */
  host = '::1',
): Promise<net.Server | undefined> {
  const listener = (server as unknown as { server?: net.Server }).server;
  if (!listener) throw new Error("Can't hold the proxy's port on ::1");
  const hold = net.createServer((socket) => listener.emit('connection', socket));
  try {
    await new Promise<void>((resolve, reject) => {
      hold.once('error', reject);
      hold.listen({ port: server.port, host, ipv6Only: true }, () => resolve());
    });
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { port?: number; loopbackTaken?: number };
    if (failure.code === 'EADDRNOTAVAIL' || failure.code === 'EAFNOSUPPORT') return undefined;
    if (failure.code !== 'EADDRINUSE' && failure.code !== 'EACCES') throw error;
    if (fixed) {
      console.warn(
        `[wirescry] another program has ::1 on port ${server.port}: the proxy is on 127.0.0.1 only.`,
      );
      return undefined;
    }
    failure.port = server.port;
    failure.loopbackTaken = server.port;
    throw failure;
  }
  hold.on('error', (error) => console.error('[wirescry] the proxy’s ::1 listener failed:', error));
  return hold;
}

/**
 * A fixed port, 0 for the system's choice, or a range to start on the lowest free port of (by
 * Mockttp on Linux, by onFreePort on Windows and macOS).
 */
export type PortChoice = number | { startPort: number; endPort: number };

/**
 * Starts with `start` on `first`. Another program can take 127.0.0.1 on the port chosen before
 * Wirescry holds it too (see holdLoopback): then, without a fixed port, it tries again, from the
 * next port in a range or with the system's choice. A fixed port's failure is final.
 */
export async function onFreeLoopback<T>(
  start: (port: PortChoice) => Promise<T>,
  first: PortChoice,
): Promise<T> {
  const fixed = typeof first === 'number' && first !== 0;
  let port = first;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await start(port);
    } catch (error) {
      const taken = (error as { loopbackTaken?: number }).loopbackTaken;
      if (taken === undefined || fixed || attempt >= LOOPBACK_TAKEN_ATTEMPTS) throw error;
      // The rest of the range, or the system's choice once it's used up (or the port was outside it).
      port =
        typeof port === 'number' || taken + 1 > port.endPort || taken < port.startPort
          ? 0
          : { startPort: taken + 1, endPort: port.endPort };
    }
  }
}

/**
 * Used on Linux only, where it returns undefined (on Windows and macOS Mockttp listens on
 * 127.0.0.1 itself, and holdIpv6Loopback holds ::1); the macOS case below is kept, and tested,
 * for the function itself. Listens on 127.0.0.1 on the proxy's port too, and hands those
 * connections to Mockttp. Mockttp listens on all addresses (::), and on macOS another program can
 * still listen on 127.0.0.1, or
 * 0.0.0.0, on that port after Wirescry started: it then answers 127.0.0.1 in Wirescry's place,
 * where users and devices send their traffic (assertLoopbackPortFree covers a program that was
 * there first; this, one that comes later). With 127.0.0.1 held, its listen fails instead.
 * Linux refuses a listen on 127.0.0.1 beside one on all addresses, for that program and
 * Wirescry alike, so there's nothing to hold there. Windows allows it (measured Nov 17, 2026), but
 * the proxy doesn't listen on all addresses there any more. So only on macOS does a refusal mean another program has
 * 127.0.0.1 there: elsewhere, and on a system without IPv4 loopback, this returns undefined and
 * the proxy runs as before.
 *
 * Throws, with `loopbackTaken` set to the port, when another program already has 127.0.0.1 there.
 */
export async function holdLoopback(
  server: Pick<mockttp.Mockttp, 'port'>,
  platform: NodeJS.Platform = process.platform,
  /** For tests: an address to hold in place of 127.0.0.1. */
  host = '127.0.0.1',
): Promise<net.Server | undefined> {
  const listener = (server as unknown as { server?: net.Server }).server;
  if (!listener) throw new Error("Can't hold the proxy's port on 127.0.0.1");
  // Through the listener's own 'connection' event: the loopback check, Mockttp's tracking of
  // open connections, and protocol detection all see these as their own.
  const hold = net.createServer((socket) => listener.emit('connection', socket));
  try {
    await new Promise<void>((resolve, reject) => {
      hold.once('error', reject);
      hold.listen({ port: server.port, host }, () => resolve());
    });
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { port?: number; loopbackTaken?: number };
    if (failure.code === 'EADDRNOTAVAIL' || failure.code === 'EAFNOSUPPORT') return undefined;
    if (failure.code !== 'EADDRINUSE') throw error;
    if (platform !== 'darwin') return undefined;
    failure.port = server.port;
    failure.loopbackTaken = server.port;
    throw failure;
  }
  hold.on('error', (error) => console.error('[wirescry] the proxy’s 127.0.0.1 listener failed:', error));
  return hold;
}

async function startListener(
  options: ProxyOptions,
  guard: EgressGuard | undefined,
  port: PortChoice,
): Promise<RunningProxy> {
  const { ca, store, bodies, onExchange } = options;
  const loopbackOnly = listensOnLoopbackOnly(options.platform ?? process.platform);
  // Before anything is set up, as a range may check many ports (and again before listening,
  // below). 0 asks the system for any free
  // port, as with listen(0): there's nothing to check first (measured on Windows: it never
  // picks a port another program has on all addresses).
  if (loopbackOnly) {
    if (typeof port !== 'number') throw new Error('On this system the proxy starts on one port at a time.');
    if (port !== 0) await assertNothingAnswersLoopback(port);
  } else if (typeof port === 'number' && port !== 0) {
    await assertLoopbackPortFree(port);
  }
  const server = mockttp.getLocal({
    https: { key: ca.key, cert: ca.cert },
    http2: true,
    recordTraffic: false,
    maxBodySize: MOCKTTP_BUFFER_LIMIT,
  });

  const save = (exchange: ExchangeDetail): void => {
    store.upsert(exchange);
    onExchange(exchange);
  };

  const update = (id: string, change: (existing: ExchangeDetail) => ExchangeDetail): void => {
    const existing = store.get(id);
    if (existing) save(change(existing));
  };

  // Mockttp reports an upstream error's message in a rule event, over HTTP/1.1 only.
  const upstreamErrors = new Map<string, { code?: string; message?: string }>();
  // Exchanges whose server had sent response headers (rule event), with those headers.
  const answered = new Map<string, ResponseHead>();
  // Responses that broke part way through, or whose client went away. Mockttp then
  // writes its error text after the real bytes; the value is that text, when known,
  // so it can be removed.
  const brokenMidBody = new Map<string, string | undefined>();
  // Exchanges whose client went away before the response started. Mockttp 4.7.0 then reports
  // its own error reply (500, tagged ABORT_ERR) as the response: the client never got it.
  const clientGone = new Set<string>();
  // Response heads as sent to the client, for every rule (pass-through or not). Only used
  // to describe a response the client cut off: Mockttp's own 502 is sent this way too.
  const sentHeads = new Map<string, ResponseHead>();
  // Exchanges by the connection they came on (the client's address and port): those whose request
  // is still arriving, and those whose request has arrived and whose response hasn't finished. A
  // request Mockttp finds invalid part way through its body (a bad chunk size, say) is reported as
  // a client error with an id of its own, a moment before the exchange's 'abort': that's the
  // exchange still arriving, not a new request. Over HTTP/2 every stream of a connection shares its
  // address and port, so with more than one still arriving, it can't be told which.
  const receiving = new Map<string, Set<string>>();
  const received = new Map<string, Set<string>>();
  const connectionOf = new Map<string, string>();
  const track = (map: Map<string, Set<string>>, key: string, id: string): void => {
    const ids = map.get(key) ?? new Set<string>();
    ids.add(id);
    map.set(key, ids);
  };
  const untrack = (map: Map<string, Set<string>>, key: string, id: string): void => {
    const ids = map.get(key);
    if (!ids) return;
    ids.delete(id);
    if (ids.size === 0) map.delete(key);
  };
  const forgetConnection = (id: string): void => {
    const key = connectionOf.get(id);
    if (key === undefined) return;
    connectionOf.delete(id);
    untrack(receiving, key, id);
    untrack(received, key, id);
  };
  // Exchanges found invalid that way: what the client was answered, put back once the 'abort' or
  // 'response' that follows has been recorded (those would say the client closed, or a 400 failed).
  const invalidated = new Map<string, InvalidAnswer>();
  // Exchanges still waiting for their response on an HTTP/1 connection when what came after them
  // on it couldn't be read: Node closes that connection, so their end isn't the client leaving.
  // Cleared when they end, which follows at once. The short timer also bounds a mark that was
  // wrong: HTTP/1 tunnels inside one HTTP/2 proxy connection share its address and port, and only
  // the bad tunnel is closed.
  const closedAfterInvalid = new Set<string>();
  const CLOSED_AFTER_INVALID_MS = 2000;
  const showInvalid = (id: string, answer: InvalidAnswer): void => {
    update(id, (existing) => ({
      ...existing,
      summary: {
        ...existing.summary,
        failure: answer.failure,
        status: answer.status,
        statusMessage: answer.statusMessage,
        contentType: undefined,
        responding: undefined,
        responseReceived: undefined,
        ...(answer.status !== undefined ? { responseSize: 0 } : {}),
      },
      responseHeaders: answer.responseHeaders,
    }));
  };

  await server.on('response-initiated', (res) => {
    if (!store.get(res.id)) return;
    // Mockttp writes its own error reply to a connection that has already gone: not what
    // the client got, and the abort handler has finished with this exchange.
    if (res.timingEvents.abortedTimestamp !== undefined) return;
    sentHeads.set(res.id, {
      statusCode: res.statusCode,
      statusMessage: res.statusMessage,
      rawHeaders: res.rawHeaders,
    });
    // The response has started: show its status and headers now, while its body arrives. Not
    // Mockttp's own error reply or the device guard's refusal: the 'response' event reports those
    // as failures, and showing them first would flash a status the server never sent.
    if (res.tags.some((tag) => tag.startsWith('passthrough-error:'))) return;
    if (rawHeader(res.rawHeaders, GUARD_HEADER) !== undefined) return;
    const existing = store.get(res.id);
    // Already finished (this event can come after 'response' for a short reply), or failed.
    if (
      !existing ||
      existing.responseHeaders ||
      existing.summary.failure ||
      existing.summary.durationMs !== undefined
    ) {
      return;
    }
    const responseType = mediaType(res.headers['content-type']);
    const writer = writers.get(`${res.id}:response`);
    respondingIds.add(res.id);
    save({
      ...existing,
      summary: {
        ...existing.summary,
        status: res.statusCode,
        statusMessage: res.statusMessage,
        contentType: responseType,
        responding: true,
        ...(writer ? { responseReceived: writer.stored } : {}),
        ...grpcFields(existing.summary.grpc || isGrpcContentType(responseType), res.rawHeaders, undefined),
      },
      responseHeaders: res.rawHeaders,
      timing: timingOf(res.timingEvents),
    });
  });

  await server.on('rule-event', (event: mockttp.RuleEvent<PassthroughEventData>) => {
    const id = event.requestId;
    if (!store.get(id)) return;
    const data = event.eventData;
    if (event.eventType === 'passthrough-response-head') {
      answered.set(id, {
        statusCode: data.statusCode,
        statusMessage: data.statusMessage,
        rawHeaders: data.rawHeaders ?? [],
      });
    }
    if (event.eventType !== 'passthrough-abort') return;
    const error = data.error ?? {};
    const tail = error.message ? `Error: ${error.message}` : undefined;
    if (data.downstreamAborted) {
      // The client went away and Mockttp dropped the upstream request: not the server's
      // fault, and the 'abort' event records it. Only Mockttp's error text is left to remove.
      if (answered.has(id) || brokenMidBody.has(id)) brokeMidBody(id, tail);
      else {
        clientGone.add(id);
        // Mockttp's error reply normally follows at once and clears it; this is in case it never
        // comes (the client left while a breakpoint held the request, and 'abort' came first).
        setTimeout(() => clientGone.delete(id), 60_000).unref();
      }
      return;
    }
    upstreamErrors.set(id, error);
    if (answered.has(id)) brokeMidBody(id, tail);
  });

  // Bodies stream into the store chunk by chunk, so large ones never sit in memory whole.
  const writers = new Map<string, BodyWriter>();

  // While a request or response body arrives, its size so far, a few times a second at most:
  // each update goes to every window (which also searches it again). One timer per exchange, so a
  // body arriving each way makes one update a tick, not two. The last chunk before a pause is
  // always reported, by the timer that's waiting.
  const receivedTimers = new Map<string, NodeJS.Timeout>();
  // Exchanges this listener marked as responding, so stopping it can end them.
  const respondingIds = new Set<string>();
  const noteReceived = (id: string): void => {
    if (receivedTimers.has(id)) return;
    const timer = setTimeout(() => {
      receivedTimers.delete(id);
      const existing = store.get(id);
      if (!existing) return;
      let summary = existing.summary;
      const response = writers.get(`${id}:response`);
      if (response && summary.responding && summary.responseReceived !== response.stored)
        summary = { ...summary, responseReceived: response.stored };
      const request = writers.get(`${id}:request`);
      if (request && summary.requestReceived !== request.stored)
        summary = { ...summary, requestReceived: request.stored };
      if (summary !== existing.summary) save({ ...existing, summary });
    }, RECEIVED_EVERY_MS);
    timer.unref();
    receivedTimers.set(id, timer);
  };
  const stopReceived = (id: string): void => {
    clearTimeout(receivedTimers.get(id));
    receivedTimers.delete(id);
  };

  const finishBody = (id: string, side: BodySide, complete: boolean): void => {
    const key = `${id}:${side}`;
    const writer = writers.get(key);
    if (!writer) return;
    writers.delete(key);
    // Nothing left arriving either way: no more ticks.
    if (!writers.has(`${id}:${side === 'request' ? 'response' : 'request'}`)) stopReceived(id);
    writer.end(complete).then(
      (info) =>
        recordBody(id, side, {
          size: info.size,
          stored: info.stored,
          incomplete: info.incomplete || undefined,
        }),
      (error: unknown) => {
        console.error(`[wirescry] could not store ${side} body for ${id}:`, error);
        // It's no longer arriving, stored or not.
        if (side === 'request')
          update(id, (existing) => ({
            ...existing,
            summary: { ...existing.summary, requestReceived: undefined },
          }));
      },
    );
  };

  const recordBody = (id: string, side: BodySide, info: ExchangeDetail['requestBody']): void => {
    if (info && side === 'response' && brokenMidBody.has(id)) info = { ...info, incomplete: true };
    update(id, (existing) =>
      side === 'request'
        ? { ...existing, requestBody: info, summary: { ...existing.summary, requestReceived: undefined } }
        : { ...existing, responseBody: info, summary: { ...existing.summary, responseSize: info?.size } },
    );
  };

  // Notes that a response broke part way through, and opens its body if no bytes have come yet: the
  // last batch can come before the 'abort' event, and is kept only for an open body.
  const brokeMidBody = (id: string, tail: string | undefined): void => {
    const key = `${id}:response`;
    if (!brokenMidBody.has(id) && !writers.has(key) && !store.get(id)?.responseBody)
      writers.set(key, bodies.open(id, 'response'));
    brokenMidBody.set(id, tail);
  };

  const onBodyData = (side: BodySide, data: mockttp.BodyData): void => {
    // Skip exchanges that weren't recorded, e.g. while paused.
    if (!store.get(data.id)) return;
    // Mockttp's error reply to a client that had already gone.
    if (side === 'response' && clientGone.has(data.id)) return;
    const key = `${data.id}:${side}`;
    let writer = writers.get(key);
    let content = data.content;
    if (side === 'response' && brokenMidBody.has(data.id)) {
      // The server broke off. Keep what it sent, minus Mockttp's error text, and ignore the rest.
      if (!writer) return;
      const appended = brokenMidBody.get(data.id);
      const tail = appended ? Buffer.from(appended) : undefined;
      if (
        tail &&
        Buffer.from(content.buffer, content.byteOffset, content.length).subarray(-tail.length).equals(tail)
      ) {
        content = content.subarray(0, content.length - tail.length);
      }
      writer.write(content);
      finishBody(data.id, side, false);
      return;
    }
    if (!writer) {
      if (data.isEnded && data.content.length === 0) {
        recordBody(data.id, side, { size: 0, stored: 0 });
        return;
      }
      writer = bodies.open(data.id, side);
      writers.set(key, writer);
    }
    writer.write(content);
    if (data.isEnded) finishBody(data.id, side, true);
    else noteReceived(data.id);
  };

  await server.on('request-body-data', (data) => onBodyData('request', data));
  await server.on('response-body-data', (data) => onBodyData('response', data));

  await server.on('request-initiated', (req) => {
    const composed = options.isComposed?.(req.remotePort, req.remoteIpAddress, req.id) ?? false;
    if (!composed && options.isPaused?.()) return;
    const { url, userInfo } = urlUserInfo(req.url);
    save({
      summary: {
        ...(composed ? { composed: true as const } : {}),
        ...(options.source ? { source: { ...options.source } } : {}),
        id: req.id,
        method: req.method,
        protocol: req.protocol,
        httpVersion: req.httpVersion,
        host: hostOf(req),
        path: req.path,
        url,
        startedAt: req.timingEvents.startTime,
        ...(isGrpcContentType(mediaType(req.headers['content-type'])) ? { grpc: true as const } : {}),
      },
      requestHeaders: req.rawHeaders,
      timing: timingOf(req.timingEvents),
      destination: { hostname: req.destination.hostname, port: req.destination.port },
      ...(req.remoteIpAddress && isLoopbackHost(req.remoteIpAddress)
        ? { fromThisComputer: true as const }
        : {}),
      ...(userInfo ? { urlUserInfo: userInfo } : {}),
    });
    if (req.remoteIpAddress && req.remotePort !== undefined) {
      const key = `${req.remoteIpAddress}:${req.remotePort}`;
      connectionOf.set(req.id, key);
      track(receiving, key, req.id);
    }
  });

  const handledBy = (ruleId: string | undefined): HandledBy | undefined => options.describeRule?.(ruleId);

  await server.on('request', (req) => {
    // The request has all arrived.
    const key = connectionOf.get(req.id);
    if (key !== undefined) {
      untrack(receiving, key, req.id);
      track(received, key, req.id);
    }
    update(req.id, (existing) => ({
      ...existing,
      summary: { ...existing.summary, handledBy: handledBy(req.matchedRuleId) ?? existing.summary.handledBy },
      requestHeaders: req.rawHeaders,
      ...(req.rawTrailers?.length ? { requestTrailers: req.rawTrailers } : {}),
      timing: timingOf(req.timingEvents),
    }));
  });

  await server.on('response', (res) => {
    const { startTimestamp, responseSentTimestamp } = res.timingEvents;
    const errorCode = upstreamErrorCode(res.tags);
    const upstream = upstreamErrors.get(res.id);
    upstreamErrors.delete(res.id);
    // The client went away before the response started: what's reported is Mockttp's own error
    // reply, which never reached it. Recorded as the client closing, with no status or body.
    if (clientGone.has(res.id)) {
      setTimeout(() => clientGone.delete(res.id), 5000).unref();
      answered.delete(res.id);
      sentHeads.delete(res.id);
      stopReceived(res.id);
      respondingIds.delete(res.id);
      finishBody(res.id, 'response', false);
      update(res.id, (existing) => ({
        ...existing,
        summary: {
          ...existing.summary,
          failure: closedAfterInvalid.has(res.id)
            ? describeClosedAfterInvalid(false)
            : describeFailure('CLIENT_CLOSED', existing.summary.host, upstream?.message),
          status: undefined,
          statusMessage: undefined,
          contentType: undefined,
          responding: undefined,
          responseReceived: undefined,
        },
        timing: timingOf(res.timingEvents),
      }));
      return;
    }
    // Either the server never answered and Mockttp sent a 502 of its own, or the server
    // answered and then broke off. HTTP/1.1 says which through a rule event; over
    // HTTP/2 there are none, but a status other than 502 must have come from the server.
    const partial = errorCode !== undefined && (answered.has(res.id) || res.statusCode !== 502);
    answered.delete(res.id);
    sentHeads.delete(res.id);
    // An upload still arriving keeps its ticks: its last part's size is still to be reported.
    if (!writers.has(`${res.id}:request`)) stopReceived(res.id);
    respondingIds.delete(res.id);
    if (partial && !brokenMidBody.has(res.id)) {
      // HTTP/2: the body may already be recorded as complete.
      brokenMidBody.set(res.id, undefined);
      update(res.id, (existing) =>
        existing.responseBody
          ? { ...existing, responseBody: { ...existing.responseBody, incomplete: true } }
          : existing,
      );
    }
    if (brokenMidBody.has(res.id)) {
      // Late chunks for this response are still ignored for a moment, then forget it.
      setTimeout(() => {
        finishBody(res.id, 'response', false);
        brokenMidBody.delete(res.id);
      }, 5000).unref();
    }
    const code = upstream?.code ?? errorCode;
    const responseType = mediaType(res.headers['content-type']);
    // The egress guard's own answer, when it refused or couldn't connect.
    const verdict = guard?.verdict(rawHeader(res.rawHeaders, GUARD_HEADER));
    update(res.id, (existing) => ({
      ...existing,
      summary: {
        ...existing.summary,
        failure: verdict
          ? 'refused' in verdict
            ? describeBlocked(existing.summary.host, verdict.refused.address, verdict.refused.description)
            : describeFailure(verdict.error.code, existing.summary.host, verdict.error.message)
          : !code
            ? undefined
            : partial
              ? describePartialFailure(code, existing.summary.host, upstream?.message)
              : describeFailure(
                  code,
                  existing.summary.host,
                  // Over HTTP/2 Mockttp skips the rule event; its 502 body holds the same message.
                  upstream?.message ?? errorBodyMessage(res.body.buffer),
                ),
        status: res.statusCode,
        statusMessage: res.statusMessage,
        responding: undefined,
        responseReceived: undefined,
        durationMs:
          responseSentTimestamp !== undefined
            ? Math.round(responseSentTimestamp - startTimestamp)
            : undefined,
        contentType: responseType,
        ...grpcFields(
          existing.summary.grpc || isGrpcContentType(responseType),
          res.rawHeaders,
          res.rawTrailers,
        ),
      },
      responseHeaders: res.rawHeaders,
      ...(res.rawTrailers?.length ? { responseTrailers: res.rawTrailers } : {}),
      timing: timingOf(res.timingEvents),
    }));
  });

  await server.on('abort', (req) => {
    const { startTimestamp, headersSentTimestamp, abortedTimestamp } = req.timingEvents;
    const upstream = upstreamErrors.get(req.id);
    upstreamErrors.delete(req.id);
    const head = answered.get(req.id);
    answered.delete(req.id);
    const sent = sentHeads.get(req.id);
    sentHeads.delete(req.id);
    stopReceived(req.id);
    respondingIds.delete(req.id);
    // Whether the server's response had started. Rules other than pass-through send no
    // rule events, so fall back to the timing (unless the upstream failed, when the
    // headers may be Mockttp's 502). Mockttp also sets headersSentTimestamp just after
    // an abort, when it writes its error reply to the closed connection.
    const partial =
      head !== undefined ||
      (!upstream?.code &&
        headersSentTimestamp !== undefined &&
        abortedTimestamp !== undefined &&
        headersSentTimestamp < abortedTimestamp);
    const clientLeftMidBody = partial && !upstream?.code;
    // What the client got: the server's head, or a non-pass-through rule's (a streaming mock).
    const shown = head ?? sent;
    finishBody(req.id, 'request', false);
    // When the response had started (the server broke off, or the client left), its last
    // bytes can still come after this event, even if none have yet: Mockttp sends them in one
    // batch when the response closes. The body-data handler stores that batch as incomplete
    // (minus any error text); if none comes, the body is finished after a moment. When a rule event
    // noted the break first, it opened the body, and the batch may have come and finished it
    // since: opening it again would replace it with an empty one.
    const responseKey = `${req.id}:response`;
    if (!partial) finishBody(req.id, 'response', false);
    else {
      if (!brokenMidBody.has(req.id) && !writers.has(responseKey) && store.get(req.id)) {
        writers.set(responseKey, bodies.open(req.id, 'response'));
      }
      setTimeout(() => finishBody(req.id, 'response', false), LATE_BODY_MS).unref();
    }
    // Either way, ignore what Mockttp writes to the closed connection from here on.
    if (!brokenMidBody.has(req.id)) brokenMidBody.set(req.id, undefined);
    setTimeout(() => {
      finishBody(req.id, 'response', false);
      brokenMidBody.delete(req.id);
      sentHeads.delete(req.id);
      clientGone.delete(req.id);
    }, 5000).unref();
    const closedByWirescry = closedAfterInvalid.has(req.id);
    update(req.id, (existing) => {
      const rule = handledBy(req.matchedRuleId) ?? existing.summary.handledBy;
      const ruleEnded = !!rule && !!options.ruleEndsWithoutResponse?.(req.matchedRuleId);
      // A gRPC client closes the call itself when its deadline passes; the wire looks the same as a
      // cancel, so it's told apart by time.
      const timeout = rawHeader(req.rawHeaders, 'grpc-timeout');
      const deadlinePassed =
        !upstream?.code &&
        !ruleEnded &&
        existing.summary.grpc === true &&
        abortedTimestamp !== undefined &&
        grpcDeadlinePassed(timeout, abortedTimestamp - startTimestamp);
      return {
        ...existing,
        summary: {
          ...existing.summary,
          handledBy: rule,
          responding: undefined,
          responseReceived: undefined,
          ...(deadlinePassed ? { grpcDeadlineExceeded: true as const } : {}),
          failure: deadlinePassed
            ? {
                ...describeFailure('CLIENT_CLOSED', existing.summary.host, req.error?.message),
                ...(partial ? { partial: true } : {}),
                message: `The client gave up when the call's ${describeGrpcTimeout(timeout)} deadline passed.`,
              }
            : !upstream?.code
              ? // A close or timeout rule ends here too; say so instead of "client closed".
                ruleEnded
                ? describeRuleEnded(rule!.label)
                : closedByWirescry
                  ? describeClosedAfterInvalid(partial)
                  : partial
                    ? describePartialFailure('CLIENT_CLOSED', existing.summary.host, req.error?.message)
                    : describeFailure('CLIENT_CLOSED', existing.summary.host, req.error?.message)
              : partial
                ? describePartialFailure(upstream.code, existing.summary.host, upstream.message)
                : describeFailure(upstream.code, existing.summary.host, upstream.message),
          // When the server broke off part way: how long the response ran.
          ...(partial && !clientLeftMidBody && abortedTimestamp !== undefined
            ? { durationMs: Math.round(abortedTimestamp - startTimestamp) }
            : {}),
          // A head recorded early for a response the server never really started (none should
          // be): not what the client got.
          ...(!partial && existing.summary.responding
            ? { status: undefined, statusMessage: undefined, contentType: undefined }
            : {}),
          ...(clientLeftMidBody
            ? {
                status: shown?.statusCode ?? existing.summary.status,
                statusMessage: shown?.statusMessage ?? existing.summary.statusMessage,
                contentType: shown
                  ? mediaType(rawHeader(shown.rawHeaders, 'content-type'))
                  : existing.summary.contentType,
                durationMs:
                  abortedTimestamp !== undefined ? Math.round(abortedTimestamp - startTimestamp) : undefined,
              }
            : {}),
        },
        ...(!partial && existing.summary.responding ? { responseHeaders: undefined } : {}),
        ...(clientLeftMidBody && shown ? { responseHeaders: shown.rawHeaders } : {}),
        timing: timingOf(req.timingEvents),
      };
    });
  });

  // After the handlers above (Mockttp calls listeners in the order they were added). A request
  // Mockttp couldn't read the rest of ends in 'abort'. One that got its response was read in full:
  // the client error was some other request's (over HTTP/2, another stream of the connection).
  const settled = (id: string, aborted: boolean): void => {
    forgetConnection(id);
    closedAfterInvalid.delete(id);
    const answer = invalidated.get(id);
    if (!answer) return;
    invalidated.delete(id);
    if (aborted) showInvalid(id, answer);
  };
  await server.on('response', (res) => settled(res.id, false));
  await server.on('abort', (req) => settled(req.id, true));

  // A request the proxy couldn't read: Mockttp answered it (400 or 431) or closed the connection.
  await server.on('client-error', (event: ClientErrorEvent) => {
    try {
      const { remoteIpAddress, remotePort } = event.request ?? {};
      const key =
        remoteIpAddress && remotePort !== undefined ? `${remoteIpAddress}:${remotePort}` : undefined;
      // Over HTTP/1, Node answers a request it can't read (400 or 431) and closes the connection,
      // so whatever was still waiting for its response on it ends too: not because the client left.
      // A client error with no answer is the client resetting the connection, or closing it part
      // way through a request: the client did leave, so nothing is marked. (Over HTTP/2 only the
      // bad stream ends; Mockttp gives no port for those, so there's no key anyway.)
      const http2 = event.request?.httpVersion === '2' || event.request?.httpVersion === '2.0';
      const gotAnswer = !!event.response && event.response !== 'aborted';
      if (key !== undefined && !http2 && gotAnswer) {
        for (const id of received.get(key) ?? []) {
          closedAfterInvalid.add(id);
          setTimeout(() => closedAfterInvalid.delete(id), CLOSED_AFTER_INVALID_MS).unref();
        }
      }
      const parsed = parseClientError(event);
      // Mockttp guesses at the request from the start of the packet, which can be an earlier
      // request's own head: the same method and path as an exchange already shown.
      const repeats = (id: string): boolean => {
        const existing = store.get(id)?.summary;
        return !!parsed && !!existing && existing.method === parsed.method && existing.path === parsed.path;
      };
      const arriving = key !== undefined ? [...(receiving.get(key) ?? [])] : [];
      if (arriving.length > 0 && (isBodyError(event.errorCode) || !parsed || arriving.some(repeats))) {
        // The rest of a request already shown. With only one arriving, that entry says what
        // happened; with more (HTTP/2), which one isn't known, so none is marked.
        if (arriving.length === 1 && store.get(arriving[0]!)) {
          const id = arriving[0]!;
          invalidated.set(id, invalidAnswer(event, false, true));
          setTimeout(() => invalidated.delete(id), 5000).unref();
        }
        return;
      }
      const done = key !== undefined ? [...(received.get(key) ?? [])] : [];
      if (done.some(repeats)) return;
      if (options.isPaused?.()) return;
      const exchange = invalidExchange(event, {
        now: Date.now(),
        startTimestamp: performance.now(),
        source: options.source,
      });
      if (exchange) save(exchange);
    } catch (error) {
      // Nothing about a request that wasn't valid HTTP may stop the proxy.
      console.warn('Could not record a request the proxy could not read:', error);
    }
  });

  await server.on('websocket-request', (req) => {
    if (options.isPaused?.()) return;
    const { url, userInfo } = urlUserInfo(req.url);
    save({
      summary: {
        ...(options.source ? { source: { ...options.source } } : {}),
        id: req.id,
        method: req.method,
        protocol: req.protocol,
        httpVersion: req.httpVersion,
        host: hostOf(req),
        path: req.path,
        url,
        startedAt: req.timingEvents.startTime,
        websocket: true,
      },
      requestHeaders: req.rawHeaders,
      timing: timingOf(req.timingEvents),
      ...(userInfo ? { urlUserInfo: userInfo } : {}),
    });
  });

  await server.on('websocket-accepted', (res) => {
    update(res.id, (existing) => ({
      ...existing,
      summary: { ...existing.summary, status: res.statusCode, statusMessage: res.statusMessage },
      responseHeaders: res.rawHeaders,
      timing: timingOf(res.timingEvents),
    }));
  });

  const onWebSocketMessage = (message: mockttp.WebSocketMessage): void => {
    if (!store.get(message.streamId)) return; // Not recorded, e.g. while paused.
    options.websockets.add(message.streamId, {
      // Mockttp's point of view: 'received' came from the client, 'sent' went to it.
      fromClient: message.direction === 'received',
      content: message.content,
      isBinary: message.isBinary,
      time: Math.max(0, Math.round(message.eventTimestamp - message.timingEvents.startTimestamp)),
      // Wirescry's Mockttp patch "WebSocket messages not passed on": the server's side had closed.
      notPassedOn: (message as { wirescryNotPassedOn?: boolean }).wirescryNotPassedOn === true,
    });
    update(message.streamId, (existing) => ({
      ...existing,
      summary: { ...existing.summary, messageCount: options.websockets.count(message.streamId) },
    }));
  };
  await server.on('websocket-message-received', onWebSocketMessage);
  await server.on('websocket-message-sent', onWebSocketMessage);

  // A browser refusing the certificate on its way to the check: it doesn't trust the CA (any more).
  if (options.onCAUntrusted || options.onCertificateRefused) {
    await server.on('tls-client-error', (failure) => {
      const host = failure.tlsMetadata?.sniHostname;
      if (host === SETUP_HOST) {
        if (['cert-rejected', 'closed', 'reset'].includes(failure.failureCause)) options.onCAUntrusted?.();
        return;
      }
      // Measured on Android: a client that doesn't trust the CA says so ('cert-rejected'). A
      // 'closed' or 'reset' is as likely a connection the client simply dropped.
      if (failure.failureCause === 'cert-rejected') options.onCertificateRefused?.(host);
    });
  }

  await server.on('websocket-close', (close) => {
    update(close.streamId, (existing) => {
      const { startTimestamp, wsClosedTimestamp } = close.timingEvents;
      return {
        ...existing,
        summary: {
          ...existing.summary,
          closeCode: close.closeCode,
          closeReason: close.closeReason || undefined,
          durationMs:
            wsClosedTimestamp !== undefined ? Math.round(wsClosedTimestamp - startTimestamp) : undefined,
        },
        timing: timingOf(close.timingEvents),
      };
    });
  });

  // Requests to the setup host are answered by the proxy itself.
  const setupRule: mockttp.RequestRuleData = {
    matchers: [new mockttp.matchers.HostnameMatcher(SETUP_HOST)],
    steps: [
      new mockttp.requestSteps.CallbackStep((req) => {
        const route = req.path.split('?')[0];
        if (route === '/certificate') {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/x-x509-ca-cert' },
            body: ca.cert,
          };
        }
        // The page gives its icon inline, so most browsers don't ask. Those that ask anyway get
        // nothing, not the page: 204, so it isn't counted among Traffic's errors.
        if (route !== undefined && ICON_PATHS.has(route)) return { statusCode: 204 };
        if (route === '/check') {
          // Only reachable over HTTPS if the browser accepted a certificate signed by our CA.
          if (req.protocol !== 'https') return { statusCode: 400 };
          options.onCATrusted?.(req.headers['user-agent'] ?? '');
          return {
            statusCode: 200,
            headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
            json: { trusted: true },
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: setupPageHtml(req.headers['user-agent'] ?? ''),
        };
      }),
    ],
    completionChecker: new mockttp.completionCheckers.Always(),
  };

  const proxyConfig = guard ? { proxyUrl: guard.url } : undefined;
  const passThrough = { additionalTrustedCAs: options.upstreamCAs?.map((cert) => ({ cert })), proxyConfig };
  const passThroughRule: mockttp.RequestRuleData = {
    matchers: [new mockttp.matchers.WildcardMatcher()],
    steps: [new mockttp.requestSteps.PassThroughStep(passThrough)],
    completionChecker: new mockttp.completionCheckers.Always(),
  };
  // Docker containers reach this computer as host.docker.internal, a name only they can
  // resolve. Their requests to it come here through the proxy, so send them to localhost.
  // The Host header stays as the container sent it.
  const toLocalhost = {
    matchReplaceHost: {
      replacements: [[new RegExp(`^${DOCKER_HOST_NAME.replace(/\./g, '\\.')}(?=:|$)`, 'i'), 'localhost']] as [
        RegExp,
        string,
      ][],
      updateHostHeader: false as const,
    },
  };
  const dockerHostRule: mockttp.RequestRuleData = {
    matchers: [new mockttp.matchers.HostnameMatcher(DOCKER_HOST_NAME)],
    steps: [new mockttp.requestSteps.PassThroughStep({ ...passThrough, transformRequest: toLocalhost })],
    completionChecker: new mockttp.completionCheckers.Always(),
  };

  // The first matching rule handles each request: the setup host, then plugin rules in
  // order, then normal pass-through. Every rule is "always", or Mockttp would move on to
  // the next matching rule once a rule has been used.
  // Only the id, matchers and steps are kept: a plugin can't set a priority that would put
  // its rule ahead of the setup page.
  const always = (rule: mockttp.RequestRuleData): mockttp.RequestRuleData => ({
    id: rule.id,
    matchers: rule.matchers,
    steps: rule.steps,
    completionChecker: new mockttp.completionCheckers.Always(),
  });
  // Plugins' pass-through steps carry no proxy settings: behind a guard, rebuild each one with
  // them. Matched by type rather than class, in case a plugin made one with its own Mockttp.
  const guarded = (rule: mockttp.RequestRuleData): mockttp.RequestRuleData =>
    proxyConfig
      ? {
          ...rule,
          steps: rule.steps.map((step) =>
            step.type === 'passthrough'
              ? Object.assign(new mockttp.requestSteps.PassThroughStep(), step, { proxyConfig })
              : step,
          ),
        }
      : rule;
  const dockerHost = options.dockerHostToLocalhost ?? true;
  const applyRules = async (): Promise<void> => {
    await server.setRequestRules(
      setupRule,
      ...(options.extraRules?.() ?? []).map(always).map(guarded),
      ...(dockerHost ? [dockerHostRule] : []),
      passThroughRule,
    );
  };
  await applyRules();
  // The more specific WebSocket rule first: Mockttp uses the first that matches.
  if (dockerHost) {
    await server
      .forAnyWebSocket()
      .forHostname(DOCKER_HOST_NAME)
      .always()
      .thenPassThrough({ ...passThrough, transformRequest: toLocalhost });
  }
  await server.forAnyWebSocket().always().thenPassThrough(passThrough);

  if (loopbackOnly) {
    // Again, just before listening: setup takes a moment, in which another program may have
    // started on the port, and listening beside it would take its traffic.
    if (port !== 0) await assertNothingAnswersLoopback(port as number);
    (server as unknown as { wirescryListenHost?: string }).wirescryListenHost = '127.0.0.1';
  }
  await server.start(port);
  // Right away: a device's request to this listener's own port is a loop from now on.
  guard?.setLoopPort(server.port);
  let restriction: { stop(): void } | undefined;
  let loopback: net.Server | undefined;
  try {
    recognizeTlsAlerts(server);
    answerHalfClosedHttpsRequests(server);
    if (loopbackOnly) assertListensOnLoopback(server);
    restriction = restrictToLoopback(server, options.acceptConnection);
    loopback = loopbackOnly
      ? await holdIpv6Loopback(server, options.port !== undefined && options.port !== 0)
      : await holdLoopback(server);
  } catch (error) {
    guard?.setLoopPort(undefined);
    restriction?.stop();
    await server.stop();
    throw error;
  }

  return {
    port: server.port,
    refreshRules: applyRules,
    stop: async () => {
      restriction.stop();
      // Stops listening now; finishes once its connections are closed, which Mockttp's stop does.
      const closed = new Promise<void>((resolve) => (loopback ? loopback.close(() => resolve()) : resolve()));
      await server.stop();
      await closed;
      // Mockttp drops its listeners as it stops, so calls it cut off may never get their 'abort':
      // end what was still arriving, so nothing stays "receiving" for good.
      for (const id of respondingIds) {
        stopReceived(id);
        finishBody(id, 'response', false);
        update(id, (existing) =>
          existing.summary.responding
            ? {
                ...existing,
                summary: {
                  ...existing.summary,
                  responding: undefined,
                  responseReceived: undefined,
                  failure: existing.summary.failure ?? {
                    ...describePartialFailure('PROXY_STOPPED', existing.summary.host),
                    message: 'The proxy restarted while the response was arriving.',
                  },
                },
              }
            : existing,
        );
      }
      respondingIds.clear();
      // Uploads cut off the same way: no longer arriving.
      for (const key of [...writers.keys()]) {
        if (key.endsWith(':request')) finishBody(key.slice(0, -':request'.length), 'request', false);
      }
    },
  };
}
