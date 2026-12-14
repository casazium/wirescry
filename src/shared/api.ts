/**
 * Types shared by the backend's local API and the UI that talks to it.
 * Keep this file free of Node or DOM imports so both sides can use it.
 */
import type { ExchangeFailure } from './failure';
import type { ShellKind } from './terminal-env';
import type { SseItem } from './sse';

/** One row in the traffic list. Bodies are deliberately not part of this. */
export interface ExchangeSummary {
  id: string;
  method: string;
  /** The URL's scheme: http, https, or ws or wss for a captured WebSocket (imported ones are http or https). */
  protocol: string;
  /** Mockttp's, e.g. "1.1" or "2.0"; "" for an imported request whose file didn't say. */
  httpVersion: string;
  host: string;
  path: string;
  url: string;
  startedAt: number;
  /** Set once the response has been received. */
  status?: number;
  statusMessage?: string;
  /** Milliseconds from request start to response complete. */
  durationMs?: number;
  /** The response's media type without parameters, e.g. `application/json`. */
  contentType?: string;
  /** Response body size on the wire, in bytes. Set when the response has finished. */
  responseSize?: number;
  /**
   * True while the response is arriving: its status and headers are in, its body and trailers
   * aren't yet. Not set once it has finished or failed.
   */
  responding?: true;
  /**
   * While responding: response body bytes stored so far, updated a few times a second. Every
   * byte counted can be read. Not set once the response has finished.
   */
  responseReceived?: number;
  /**
   * While the request body is arriving (an upload): its bytes stored so far, updated a few times a
   * second. Not set once it has finished.
   */
  requestReceived?: number;
  /** Set if the real server couldn't be reached, or the client gave up. */
  failure?: ExchangeFailure;
  /** True for a WebSocket connection. */
  websocket?: boolean;
  /** WebSocket close code, once the connection has closed. */
  closeCode?: number;
  /** WebSocket close reason, if the closing side gave one. */
  closeReason?: string;
  /** Number of WebSocket messages so far, in both directions. */
  messageCount?: number;
  /** Set when a plugin rule (e.g. a Pro mock rule) handled this request. */
  handledBy?: HandledBy;
  /** True for a gRPC call (gRPC or gRPC-Web, by the request's or response's content type). */
  grpc?: true;
  /** A gRPC call's status code, such as 5 (NOT_FOUND), once the server has sent it. */
  grpcStatus?: number;
  /** The server's message with a gRPC status, decoded, if it sent one (cut to 1,000 characters). */
  grpcMessage?: string;
  /** True when the client closed a gRPC call at or after its deadline (its grpc-timeout). */
  grpcDeadlineExceeded?: true;
  /** True for an exchange loaded from a HAR file rather than captured. */
  imported?: true;
  /** True for a request sent from Wirescry's composer. */
  composed?: true;
  /** Badges plugins put on it, e.g. whether it matches an API spec. At most one per plugin. */
  annotations?: PluginAnnotation[];
  /**
   * The device it came from, when that wasn't this computer: set by a proxy listener that
   * serves one device (e.g. an Android phone). Unset for the computer's own traffic.
   */
  source?: ExchangeSource;
}

/** A device whose traffic reaches Wirescry through a listener of its own. */
export interface ExchangeSource {
  kind: 'android';
  /** Stable for the device, so a filter can pick it. */
  id: string;
  /** What the traffic list shows, e.g. "Pixel 8". */
  label: string;
}

/** A badge a plugin puts on an exchange: shown in the traffic list, with `title` on hover. */
export interface ExchangeAnnotation {
  /** Short: at most 16 characters. */
  label: string;
  tone: 'ok' | 'warn' | 'info';
  /** At most 200 characters. */
  title?: string;
}

export interface PluginAnnotation extends ExchangeAnnotation {
  plugin: string;
}

/**
 * A request written in the composer. Headers are sent as written, except that Content-Length,
 * Transfer-Encoding, Connection, Host and TE are set by Wirescry.
 */
export interface ComposerRequest {
  method: string;
  /** An absolute http:// or https:// URL. */
  url: string;
  headers: Header[];
  /** The body as text. */
  body: string;
  /**
   * The body as bytes, in base64, sent instead of `body`. For plugins: the composer itself only
   * writes text. At most 512 KB once decoded.
   */
  bodyBase64?: string;
  /**
   * Send it as a gRPC call: over HTTP/2, with `te: trailers`. Only a POST to an https:// URL,
   * since Wirescry reaches a server over HTTP/2 only with TLS.
   */
  grpc?: boolean;
}

/** A plugin rule that handled a request. */
export interface HandledBy {
  plugin: string;
  ruleId: string;
  label: string;
}

/** A header as sent on the wire. HTTP/2 pseudo-headers (`:method` etc.) are included. */
export type Header = [name: string, value: string];

/** Timestamps in milliseconds, all on the same clock as `startTimestamp`. */
export interface ExchangeTiming {
  startTimestamp: number;
  bodyReceivedTimestamp?: number;
  headersSentTimestamp?: number;
  responseSentTimestamp?: number;
  abortedTimestamp?: number;
}

export type BodySide = 'request' | 'response';

export interface BodyInfo {
  /** Bytes as sent on the wire, before decoding. */
  size: number;
  /** Bytes kept. Less than `size` if the body was larger than Wirescry stores. */
  stored: number;
  /** True if the connection closed before the whole body arrived. */
  incomplete?: boolean;
  /**
   * True if an imported HAR file says only the start of this body was kept (cut by a limit, or it
   * ended early), so its end is treated as cut.
   */
  cut?: boolean;
}

/** Everything about one exchange except the bodies, which are fetched separately. */
export interface ExchangeDetail {
  summary: ExchangeSummary;
  requestHeaders: Header[];
  responseHeaders?: Header[];
  /**
   * Headers sent after the request body, if any (rare: chunked HTTP/1.1 uploads). Mockttp doesn't
   * report them for HTTP/2 requests; gRPC clients don't send any.
   */
  requestTrailers?: Header[];
  /** Headers sent after the response body, if any. gRPC puts a call's status here. */
  responseTrailers?: Header[];
  timing: ExchangeTiming;
  requestBody?: BodyInfo;
  responseBody?: BodyInfo;
  /** For an imported exchange: the file it came from. Its bodies are stored decoded. */
  importedFrom?: string;
  /**
   * Where the proxy sends the request: the host and port the client tunneled to, or asked for.
   * Can differ from the URL's, which may name the server by its Host header.
   */
  destination?: { hostname: string; port: number };
  /** True if the client was on this computer (not a container on its own network, or a device). */
  fromThisComputer?: true;
  /**
   * The client put a user name, a password or both in the URL (`user:password@`). They're taken out
   * of the URL shown: Wirescry sends the server only the URL's path. (A Host header holding them,
   * as Python's urllib sends, is kept and sent as it came.)
   */
  urlUserInfo?: UrlUserInfo;
}

/** What a URL had before its host: a user name, a password, or both. */
export type UrlUserInfo = 'user' | 'password' | 'both';

/** One WebSocket message, without its content. */
export interface WebSocketMessage {
  /** Position in the connection, from 0. */
  index: number;
  /** True if the client (the app being debugged) sent it; false if the server did. */
  fromClient: boolean;
  isBinary: boolean;
  /** Milliseconds since the connection started. */
  time: number;
  /** Size in bytes. Content over 64 KB is cut short. */
  size: number;
  /**
   * Only its start was kept: cut at 64 KB here, or so marked in the HAR file it was imported from
   * (whose `size` is then the kept size). Use `messageCut` (shared/message-cut.ts) to read it.
   */
  cut?: true;
  /**
   * Sent by the client, but not passed on to the server: the server's side had already closed
   * when it arrived. Only ever on a client's message.
   */
  notPassedOn?: true;
}

export interface WebSocketMessages {
  /**
   * Each message with its content as base64 (cut to 64 KB). Asked for with `mask`, each says how
   * it was masked, as a body does (BodyContent's `masked`).
   */
  messages: Array<WebSocketMessage & { base64: string; masked?: MaskedBody }>;
  /** Messages dropped from the start to stay within Wirescry's memory budget. */
  dropped: number;
  /** Messages seen on this connection. */
  total: number;
  /** Asked for with `learnedSince`: the stream's values past it. */
  learned?: StreamLearned;
}

export interface BodyContent {
  /** Base64 of the decoded body, or of the raw body if decoding failed. Possibly truncated. */
  base64: string;
  /** Size on the wire. */
  size: number;
  /** Size after decoding, if it was decoded. */
  decodedSize?: number;
  contentType?: string;
  /** The Content-Encoding header, e.g. `gzip` or `br`. */
  encoding?: string;
  decodeError?: string;
  truncated: boolean;
  /** How the body was masked, when asked for with `mask` (View › Hide Secrets). */
  masked?: MaskedBody;
}

/**
 * A body masked for the window: secrets found by HAR export's rules, and values seen in the
 * session's URLs and headers, hidden. Best effort, as export is.
 */
export type MaskedBody =
  /**
   * Not shown at all: `base64` is empty. `again`: it couldn't be checked this time (a failure or a
   * time-out, not what's in it), so asking again may show it.
   */
  | { hidden: string; again?: true }
  | {
      /** The body as UTF-8 text with each secret replaced by `[redacted]`; absent if it isn't. */
      text?: string;
      /** Where secrets were in the bytes, [start, end): overwritten with `*` in `base64`. */
      ranges: Array<[number, number]>;
      /** Not text, so not checked. */
      binary?: true;
      /** Wirescry's list of values seen is full, so one seen earlier may not be hidden. */
      full?: true;
    };

/** Part of a body's stored bytes, read while it arrives or after it has finished. */
export interface BodyRange {
  /** The bytes as stored, from the offset asked for. */
  bytes: Uint8Array;
  /**
   * True if they're already decoded (a body imported from a HAR file). Otherwise they're as sent:
   * the Content-Encoding in the headers, if any, is still to be undone.
   */
  decoded: boolean;
  /** Bytes stored so far: every one can be read. */
  stored: number;
  /** Bytes that arrived so far. More than `stored` past Wirescry's limit for one body. */
  size: number;
  /** True while the body is still arriving. */
  receiving: boolean;
  /** True if it ended early, e.g. the connection dropped. */
  incomplete: boolean;
  /** Which body this is: it changes if the body is replaced, so offsets into the old one no longer apply. */
  serial: number;
}

/** A Server-Sent Events stream's items, read as they arrive. */
export interface SseEventsView {
  /** Which body this is: if it changes, the body was replaced, so start over. */
  serial: number;
  /** Items after the index asked for, oldest first; only the newest are kept. */
  items: SseItem[];
  /** Items so far. */
  total: number;
  /** Still arriving. */
  receiving: boolean;
  /** This look stopped at its limits before the end of what has arrived: ask again for the rest. */
  more?: true;
  /** Why reading stopped, if it did. */
  problem?: string;
  /** Masked (View › Hide Secrets): Wirescry's list of values seen is full, so one may not be hidden. */
  full?: true;
  /** Asked for by `indices`: those no longer kept, which can't be checked again. */
  gone?: number[];
  /** Asked for with `learnedSince`: the stream's values past it. */
  learned?: StreamLearned;
}

/** At most this many entries asked for by `indices` at once. */
export const MAX_INDICES = 500;

/**
 * What of a stream's own values the window has: those of the set `id` up to position `since`. The
 * answer lists the values past them (`StreamLearned`).
 */
export interface LearnedSince {
  id?: string;
  since: number;
}

/**
 * A stream's own values (those its exchange and its pages taught), by position in the order the
 * backend learned them, so the window can hide a value a later page taught in what it shows from
 * earlier pages too. `id` names the set: a new one (the backend's masking restarted, or the stream
 * was taught again) has other positions. Only for the window, never for an agent.
 */
export interface StreamLearned {
  id: string;
  /** The position of `values[0]`: `since` for the same set, else 0. */
  from: number;
  /** Up to about 256 KB of them: if they end before `size`, ask again for the rest. */
  values: string[];
  /** How many values the set has now. */
  size: number;
  /** How many it had when these entries were masked. */
  covered: number;
}

/** A BodyRange for the UI, its bytes as base64. */
export type BodyRangeContent = Omit<BodyRange, 'bytes'> & { base64: string };

export type FormatLanguage = 'html' | 'xml' | 'js' | 'css';

/** A body pretty-printed by the backend. */
export type FormattedBody =
  | { ok: true; language: FormatLanguage; text: string }
  /** Not formatted, e.g. too large, not a supported type, or it took too long. */
  | { ok: false; reason: string };

export interface BrowserInfo {
  id: string;
  name: string;
  kind: 'chromium' | 'firefox';
}

export interface CertificateInfo {
  commonName: string;
  /** Base64 SHA-256 of the public key. */
  spkiFingerprint: string;
  /** SHA-256 of the whole certificate, colon-separated hex: what Android's Settings shows. */
  sha256: string;
  /** ISO date. */
  validTo: string;
  /** Where the PEM certificate is stored, for use in commands. */
  path: string;
}

export interface TerminalInfo {
  id: string;
  name: string;
}

export interface PluginStatus {
  name: string;
  /** False when the plugin is installed but not running, e.g. Pro without a license. */
  active: boolean;
  /** Why it isn't active. */
  reason?: string;
}

export interface ProxyStatus {
  proxyPort: number;
  /** The port the user chose, or null to pick one automatically. */
  proxyPortSetting: number | null;
  certificate: CertificateInfo;
  browsers: BrowserInfo[];
  /** Whether Wirescry's Firefox profile trusts the current certificate. */
  firefoxTrusted: boolean;
  /** The operating system the backend runs on. */
  platform: 'darwin' | 'win32' | 'linux' | 'other';
  /** Terminals Wirescry can open with interception set up. */
  terminals: TerminalInfo[];
  /** The variables those terminals get, for setting up an existing terminal by hand. */
  terminalEnv: Record<string, string>;
  /** Scripts that set those variables, per shell, for the one-line setup. A shell is missing if its script couldn't be written. */
  terminalScripts: Partial<Record<ShellKind, string>>;
  /** Plugins built into this copy of Wirescry, such as Pro. Empty in the free build. */
  plugins: PluginStatus[];
  /** Whether containers started from Wirescry terminals are set up. */
  docker: DockerStatus;
  /** Java programs' agent, loaded at startup. Missing where the backend runs without it (tests). */
  javaAgent?: JavaAgentStatus;
  /** Android devices over ADB. Missing while Android setup is off (androidSetup: false). */
  android?: AndroidStatus;
  /**
   * HTTPS connections through the proxy (from this computer's programs or its containers) that
   * refused Wirescry's certificate, since the traffic list was last cleared or the certificate
   * reset. Missing while there are none. Devices' refusals are on the device (AndroidDevice).
   */
  refused?: RefusedConnections;
}

/** Android setup, as the Setup page shows it. */
export interface AndroidStatus {
  /**
   * ready: talking to the ADB server. starting: looking for it. no-server: none running, and
   * Wirescry starts one only when asked. no-adb: none running and no adb found to start one.
   * failed: something else went wrong (`error` says what).
   */
  state: 'ready' | 'starting' | 'no-server' | 'no-adb' | 'failed';
  error?: string;
  /** The ADB server's protocol version, e.g. 41. */
  serverVersion?: number;
  /** The adb Wirescry started the server with, if it had to. */
  startedWith?: string;
  devices: AndroidDevice[];
  /**
   * Devices Wirescry set up that aren't connected now: they have no internet until they're
   * connected here and put back (or fixed by hand).
   */
  notConnected?: Array<{ id: string; label: string; capturing: boolean; emulator?: boolean }>;
}

/** A device the ADB server lists. Its strings come from the device: show them as text only. */
export interface AndroidDevice {
  /** The ADB transport serial, e.g. emulator-5554. Reused by other devices later, so only for now. */
  serial: string;
  /**
   * ready: connected and allowed. unauthorized: waiting for "Allow USB debugging?" on the device.
   * connecting: about to be ready. offline: not answering. no-permissions: Linux can't open the
   * USB device (udev rules). other: anything else (`stateText`, e.g. bootloader or recovery).
   */
  state: 'ready' | 'unauthorized' | 'connecting' | 'offline' | 'no-permissions' | 'other';
  stateText?: string;
  /** A name to show, e.g. "Pixel 8" or the emulator's AVD name. */
  label: string;
  emulator: boolean;
  /** Connected over Wi-Fi (wireless debugging or `adb connect`): capture asks first. */
  wireless?: boolean;
  apiLevel?: number;
  /** Who the device is across reconnects (opaque), once its properties are read. */
  id?: string;
  /** Why Wirescry can't set this device up, e.g. an Android version that's too old. */
  unsupported?: string;
  /** Why its properties couldn't be read. */
  error?: string;
  /** While Wirescry routes the device's traffic through itself. */
  capture?: {
    /** The port on the device its proxy setting points at (127.0.0.1:devicePort). */
    devicePort: number;
    /** The port on this computer the device's traffic arrives on. */
    hostPort: number;
    /** Whether the device may reach this computer and its local networks. */
    localAccess: boolean;
  };
  /** Wirescry set this device up before and didn't undo it (it quit or crashed): offer Resume and Restore. */
  leftover?: boolean;
  /** Its proxy points at 127.0.0.1 with nothing behind it that Wirescry knows of: offer Clear. */
  strayProxy?: string;
  /** Wirescry's certificate on this device: whether a browser there trusts it, and whether it was copied over. */
  certificate?: { trusted: boolean; sent: boolean };
  /**
   * Only on an emulator that allows root: whether its system store, which every app trusts, has
   * Wirescry's certificate now, an older one of Wirescry's, or none.
   */
  systemStore?: 'on' | 'old' | 'off';
  /** While capturing: HTTPS connections from the device that refused Wirescry's certificate. */
  refused?: RefusedConnections;
  /** What Wirescry is doing to it right now. */
  busy?: 'capturing' | 'stopping' | 'sending' | 'system-store-add' | 'system-store-remove';
  /** What went wrong with the last thing Wirescry did to it, or what the user should know. */
  note?: string;
}

/** Connections that refused Wirescry's certificate, by the hostname they were for. */
export interface RefusedConnections {
  /** All of them, including any not in `hosts`. */
  count: number;
  /** The most frequent hosts first. An empty host is a connection that named none. */
  hosts: Array<{ host: string; count: number }>;
  /** Set when some hosts weren't kept (past the number kept): `hosts` doesn't name them all. */
  moreHosts?: true;
  /**
   * This computer's only (ProxyStatus.refused): goes up each time they start over (cleared, the
   * certificate reset, Firefox now trusting it), so the window can tell new refusals from ones
   * it already showed.
   */
  epoch?: number;
}

/** Java programs' agent, as the Setup page shows it. */
export interface JavaAgentStatus {
  /** The setting: Java programs started from Wirescry's terminals, or with its option, load the agent. */
  startup: boolean;
  /** The agent's jar, once installed in the data folder: what `-javaagent:` names. */
  stubPath?: string;
  /** Why the agent can't be used, if it can't. */
  problem?: string;
  /** Attaching to programs already running. Missing until Wirescry first looks. */
  attach?: JavaAttachStatus;
}

/** Attaching the agent to running Java programs, as the Setup page shows it. */
export interface JavaAttachStatus {
  /**
   * ready: a JDK that can attach was found, and the list is current. checking: looking.
   * no-jdk: none found (`passed` says why each place was passed over). failed: listing failed
   * (`error` says why); programs with the agent are still shown.
   */
  state: 'ready' | 'checking' | 'no-jdk' | 'failed';
  /** The JDK that attaches. */
  jdk?: { home: string; version: string };
  error?: string;
  passed?: string[];
  /** Running Java programs, and any program whose agent reports. Never their arguments. */
  programs: JavaProgram[];
  /** The user has agreed once to Java 21 and later printing a warning when the agent is attached. */
  warningOk: boolean;
}

/** A running Java program. Its name comes from the program: show it as text only. */
export interface JavaProgram {
  /** Its process id. Reused by other programs later, so only for now. */
  pid: number;
  /** Its main class or jar file name, or empty if only its agent reports it. */
  name: string;
  /** Wirescry's agent in it, while that agent reports. */
  agent?: {
    id: string;
    /** startup: loaded when the program started. attach: attached from Setup. */
    route: 'startup' | 'attach';
    /** Sending its traffic through Wirescry now. */
    on: boolean;
    /** Why it's on or off: on, off, startup-off, detached, detaching, wirescry-gone, bad-control, no-control, unsafe-files. */
    reason: string;
    /** The program's Java version. */
    java: string;
    /** It has applied Wirescry's current port and certificate. */
    current: boolean;
    /** Hooks and how each went, e.g. "trust:applied". */
    hooks: string[];
    /** It runs an agent from another version of Wirescry: restart the program to update it. */
    outdated?: true;
  };
  /** What Wirescry is doing to it right now. */
  busy?: 'attaching' | 'detaching';
  /** What went wrong with the last thing Wirescry did to it. */
  note?: string;
}

/** Docker setup, as the Setup page shows it. */
export interface DockerStatus {
  /**
   * ready: Wirescry terminals point DOCKER_HOST at Wirescry, which sets up new containers.
   * remote: the user's Docker runs on another machine, which Wirescry doesn't set up.
   * none: no Docker found. failed: Docker was found, but Wirescry couldn't set itself up for it.
   * unsupported: a kind of Docker Wirescry doesn't set up yet (e.g. colima, rootless Docker).
   * off: the user turned Docker setup off.
   */
  state: 'ready' | 'remote' | 'none' | 'failed' | 'unsupported' | 'off';
  /** The user's Docker daemon, e.g. unix:///var/run/docker.sock. */
  daemon?: string;
  /** Why it failed, or why it isn't set up, for states "failed" and "unsupported". */
  error?: string;
  /** The last container created through Wirescry this session, and what Wirescry did with it. */
  lastContainer?: { name?: string; image?: string; setUp: boolean; reason?: string };
  /**
   * Docker Engine on Linux only: a firewall that's on here (ufw), which blocks containers from
   * reaching the proxy unless its rules allow Docker's networks, and the commands that do.
   */
  firewall?: { name: 'ufw'; commands: string[] };
}

/** Messages the backend pushes to the UI. */
export type ServerMessage =
  | { type: 'hello'; status: ProxyStatus; exchanges: ExchangeSummary[]; paused: boolean }
  /**
   * New or changed exchanges, batched. `removed` lists ids dropped to stay under the store's limit.
   * `known`, while the window watches known values, carries those learned since the last message,
   * the values from these exchanges' own URLs and headers among them.
   */
  | { type: 'exchanges'; known?: KnownPush; exchanges: ExchangeSummary[]; removed: string[] }
  | { type: 'cleared' }
  /**
   * How far a named search with body terms has got, to the window that asked: at most four times
   * a second, and once at the end.
   */
  | { type: 'matchProgress'; searchId: string; done: number; total: number }
  | { type: 'paused'; paused: boolean }
  /** Sent when the port, certificate or Firefox setup changes. */
  | { type: 'status'; status: ProxyStatus }
  /** An event from a plugin's backend half to its UI. */
  | { type: 'plugin'; plugin: string; event: string; data: unknown }
  /** The MCP server for AI agents changed: turned on or off, or a call came in. */
  | { type: 'mcp'; status: McpStatus }
  | { type: 'result'; id: number; ok: true; value?: unknown }
  | { type: 'result'; id: number; ok: false; error: string };

/**
 * Values learned from exchanges' URLs, headers and trailers for View › Hide Secrets, numbered in
 * the order learned within an epoch. A new epoch (switched on again, Clear, a rebuild when full,
 * a new backend) numbers from 0 again.
 */
export interface KnownPush {
  epoch: string;
  /** The first value's number. */
  from: number;
  values: string[];
  /** A value was turned away for want of room, so one seen earlier may not be hidden. */
  full: boolean;
}

/** A page of known values (getKnownValues). */
export interface KnownPage {
  epoch: string;
  /** Numbered from `next - values.length`. */
  values: string[];
  /** The number after the last value. */
  next: number;
  /** Every stored exchange has been read and every value sent: pushes carry the rest. */
  done: boolean;
  full: boolean;
}

/** A call an AI agent made through the MCP server, for Setup's activity list. Never what it read. */
export interface McpActivity {
  tool: string;
  /** Its arguments, summarized and cut short. */
  args: string;
  ok: boolean;
  /** ms since the epoch. */
  at: number;
  /** What the client called itself, cut short: its own words. */
  client: string;
}

/** The MCP server for AI agents (src/backend/mcp). */
export interface McpStatus {
  enabled: boolean;
  port: number;
  /** Where agents connect: http://127.0.0.1:<port>/mcp. */
  url: string;
  /** The bearer token agents send; absent until first turned on. */
  token?: string;
  /** Listening now. */
  listening: boolean;
  /** Why it isn't listening though on, e.g. the port is taken. */
  problem?: string;
  /** Newest first, at most 50. */
  activity: McpActivity[];
}

/** Commands the UI sends to the backend. Each gets a `result` reply. */
export type ClientCommand =
  | { id: number; command: 'launchBrowser'; browserId: string }
  /** Deletes the exchanges with these ids, or every exchange when `ids` is left out. */
  | { id: number; command: 'clear'; ids?: string[] }
  /**
   * Forgets the connections that refused the certificate (ProxyStatus.refused): the list was
   * cleared. `seen`, what the window showed when it was, is taken off, keeping any that came
   * since; left out, all of them. Ignored if they've started over since `seen`.
   */
  | { id: number; command: 'clearRefused'; seen?: RefusedConnections }
  /** Looks for installed browsers again. Replies with the BrowserInfo list, and sends a status. */
  | { id: number; command: 'rescanBrowsers' }
  /** Sends a request from the composer through the proxy. Replies with `{ exchangeId }` once it's recorded. */
  | { id: number; command: 'composeSend'; request: ComposerRequest }
  /** Stops a composed request still waiting for its response. Replies with whether there was one. */
  | { id: number; command: 'composeCancel'; exchangeId: string }
  | { id: number; command: 'setPaused'; paused: boolean }
  /** A port from 1024 to 65535, or null to pick one automatically. */
  | { id: number; command: 'setProxyPort'; port: number | null }
  /** The MCP server's state: McpStatus. */
  | { id: number; command: 'getMcp' }
  /**
   * Turns the MCP server on or off, moves it to `port`, or makes a new token (the old one stops at
   * once). Replies McpStatus; a port that can't be had is its `problem`.
   */
  | { id: number; command: 'setMcp'; enabled?: boolean; port?: number; resetToken?: boolean }
  /** Turns setting up Docker containers on or off. Off, new terminals don't get DOCKER_HOST, and the relay passes containers on as written. */
  | { id: number; command: 'setDockerSetup'; enabled: boolean }
  | { id: number; command: 'setJavaAgentStartup'; enabled: boolean }
  /** Looks for a JDK again, and lists running Java programs. Replies with the JavaAttachStatus. */
  | { id: number; command: 'javaRefresh' }
  /**
   * Attaches the agent to a running program. Replies `{ needsConfirmation: 'java-warning' }` instead
   * if the program runs Java 21 or later and the user hasn't agreed to its warning yet; send again
   * with `confirmWarning` to go ahead (remembered). Replies `{ attached: true }` once loaded; the
   * program's `agent` shows when it reports.
   */
  | { id: number; command: 'javaAttach'; pid: number; confirmWarning?: boolean }
  /** Turns an attached agent off. It can't be unloaded: it stops and puts back what it changed. */
  | { id: number; command: 'javaDetach'; pid: number }
  /** Looks for the ADB server again, starting it with the user's adb if none runs. Only while Android setup is on. */
  | { id: number; command: 'androidRefresh' }
  /**
   * Routes a device's traffic through Wirescry. Replies `{ needsConfirmation: proxy }` instead if
   * the device already uses another proxy; send again with `replaceProxy` set to that proxy to
   * go ahead (if the device's proxy has changed meanwhile, it asks again). For a device on Wi-Fi it
   * first replies `{ needsWirelessConfirmation: true }`; send again with `confirmWireless`.
   */
  | {
      id: number;
      command: 'androidCapture';
      deviceId: string;
      replaceProxy?: string;
      confirmWireless?: boolean;
    }
  /** Captures again a device an earlier run left set up, if its proxy still points where Wirescry set it. */
  | { id: number; command: 'androidResume'; deviceId: string }
  /** Puts a capturing device back as it was. Also undoes what's left from an earlier run (Restore). */
  | { id: number; command: 'androidStop'; deviceId: string }
  /** Sets a device's proxy back to none, when it points at 127.0.0.1 and Wirescry didn't set it. */
  | { id: number; command: 'androidClearProxy'; deviceId: string }
  /** Whether a device may reach this computer and its local networks while capturing. */
  | { id: number; command: 'androidSetLocalAccess'; deviceId: string; allowed: boolean }
  /** Forgets a device an earlier run left set up that isn't connected. */
  | { id: number; command: 'androidForget'; deviceId: string }
  /** Copies Wirescry's certificate to a device's Downloads and opens Security settings there. */
  | { id: number; command: 'androidSendCertificate'; deviceId: string }
  /** Opens Wirescry's setup page in a browser on a capturing device, which checks the certificate is trusted. */
  | { id: number; command: 'androidCheckCertificate'; deviceId: string }
  /** Opens the device's list of certificates the user installed. */
  | { id: number; command: 'androidShowCertificates'; deviceId: string }
  /** Adds Wirescry's certificate to an emulator's system store (AndroidDevice.systemStore), until it restarts. */
  | { id: number; command: 'androidAddToSystemStore'; deviceId: string }
  /** Takes Wirescry's certificate out of an emulator's system store. */
  | { id: number; command: 'androidRemoveFromSystemStore'; deviceId: string }
  | { id: number; command: 'resetCertificate' }
  | { id: number; command: 'launchTerminal'; terminalId: string }
  /**
   * WebSocket messages with index greater than `after` (default: from the start). With `mask`,
   * masked for View › Hide Secrets. With `indices` (and `mask`, without `after`) just those, masked
   * again with what the stream knows now; see `MAX_INDICES`. With `learnedSince` (and `mask`), the
   * answer lists the stream's values past it (`learned`).
   */
  | {
      id: number;
      command: 'getWebSocketMessages';
      exchangeId: string;
      after?: number;
      indices?: number[];
      mask?: boolean;
      learnedSince?: LearnedSince;
    }
  /**
   * An event stream's items after `after` (an index), as SseEventsView, or null if it isn't one.
   * With `mask`, masked for View › Hide Secrets. With `indices` in place of `after` (and `mask`)
   * just those items, masked again with what the stream knows now. With `learnedSince` (and
   * `mask`), the answer lists the stream's values past it (`learned`).
   */
  | {
      id: number;
      command: 'getSseEvents';
      exchangeId: string;
      after?: number;
      indices?: number[];
      mask?: boolean;
      learnedSince?: LearnedSince;
    }
  /** A call from a plugin's UI to its backend half. */
  | { id: number; command: 'plugin'; plugin: string; name: string; args?: unknown }
  | { id: number; command: 'getExchange'; exchangeId: string }
  /**
   * Turns collecting known values for View › Hide Secrets on or off. Off until asked; on again
   * while on keeps the epoch. Replies `{ epoch }` (none when off).
   */
  | { id: number; command: 'watchKnownValues'; on: boolean }
  /**
   * Known values from number `after` in `epoch` (about 1 MB at most): KnownPage. A stale or missing
   * epoch is answered from 0 with the current one. Fails while not watching.
   */
  | { id: number; command: 'getKnownValues'; epoch?: string; after: number }
  /**
   * The search box's query against the exchanges' details, for header terms the UI can't check
   * itself. Replies `{ ids }`: those that match, among `ids` or all of them. At most
   * MAX_QUERY_LENGTH characters.
   */
  | {
      id: number;
      command: 'matchExchanges';
      query: string;
      ids?: string[];
      /**
       * Replies `{ ids, partial? }`: `partial` lists exchanges whose bodies were only partly
       * searched for a body term (past the limit, not kept in full, or undecodable).
       *
       * A name for this search, so `cancelMatch` can stop it. Names are per connection. A search
       * given a name already in use replaces (cancels) the earlier one. A canceled search's reply
       * is the error "Canceled"; one stopped by Clear or by the backend stopping replies
       * `{ ids: [] }`.
       */
      searchId?: string;
    }
  /** Stops the search with this name, started on this connection, if it's still running. */
  | { id: number; command: 'cancelMatch'; searchId: string }
  /** With `mask`, masked for View › Hide Secrets (BodyContent's `masked`). */
  | { id: number; command: 'getBody'; exchangeId: string; side: BodySide; mask?: boolean }
  /** Part of a body's stored bytes, while it arrives or after: BodyRangeContent, or null. At most 1 MB. */
  | {
      id: number;
      command: 'getBodyRange';
      exchangeId: string;
      side: BodySide;
      offset: number;
      maxBytes: number;
    }
  /** With `mask`, the formatted text masked as getBody masks the body. */
  | { id: number; command: 'formatBody'; exchangeId: string; side: BodySide; mask?: boolean };

/** WebSocket subprotocol prefix used to carry the API token. Browsers can't set headers on WebSockets. */
export const TOKEN_PROTOCOL_PREFIX = 'wirescry.token.';
export const API_PROTOCOL = 'wirescry.v1';
