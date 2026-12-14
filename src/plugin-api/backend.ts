/**
 * What a backend plugin (such as Wirescry Pro) can do. This file is part of the
 * open-source app; plugins import its types. Keep it small and stable, and bump
 * PLUGIN_API_VERSION (./version.ts) for breaking changes.
 */
import type { RequestRuleData, RequestStep, requestSteps } from 'mockttp';
import type {
  BodyContent,
  BodyRange,
  BodySide,
  ExchangeAnnotation,
  ExchangeDetail,
  ExchangeSummary,
} from '../shared/api';

export type { BodyContent, BodyRange, BodySide, ExchangeAnnotation, ExchangeDetail, ExchangeSummary };

/** A proxy rule from a plugin. `id` should be stable; `label` names it in the traffic list. */
export interface PluginRule extends Pick<RequestRuleData, 'matchers' | 'steps'> {
  id: string;
  label: string;
}

/**
 * Changes a plugin's pass-through step may make, as Mockttp's PassThroughStep options
 * of the same names. On each side (request, response), Mockttp runs either the transform
 * or the callback, never both.
 *
 * `beforeRequest` only sees request bodies up to maxBufferedRequestBody; a longer one
 * reads as empty, so don't replace or re-measure it (keep Content-Length as sent). Its
 * request has `wirescryBodyTruncated` (see WirescryCallbackRequest) where the host has
 * `boundedBodies`.
 *
 * `beforeResponse` makes Mockttp read the whole response into memory first. Where the host
 * has `boundedBodies`, give the function a limit (see BoundedBeforeResponse) and it reads no
 * more than that. Without one, it reads the whole body, however large, so only use it
 * for responses a user asked to stop.
 */
export type PassThroughTransforms = Pick<
  requestSteps.PassThroughStepOptions,
  'transformRequest' | 'transformResponse' | 'beforeRequest' | 'beforeResponse'
>;

/** What `beforeRequest` gets, where the host has `boundedBodies`. */
export interface WirescryCallbackRequest {
  /**
   * The body was longer than the proxy holds (maxBufferedRequestBody), so it reads as empty
   * here and passes on as it came. False when the whole body is held.
   */
  wirescryBodyTruncated?: boolean;
}

/** What `beforeResponse` gets, where the host has `boundedBodies`. */
export interface WirescryCallbackResponse {
  /**
   * The body was too large to read for this callback (see BoundedBeforeResponse), so it
   * reads as empty here. The callback may still change the status and headers, but not the
   * body: a body it returns is ignored, and the response keeps its own Content-Length or
   * chunked framing. So keep Content-Length, Transfer-Encoding and Content-Encoding as they
   * are (adding chunked framing to a response with a length breaks it over HTTP/1), and
   * don't change the status to 204 or 304, which drops the body. The body then passes on
   * as it came, beginning with the bytes read before it turned out too large.
   */
  wirescryBodyTooLarge?: boolean;
  /**
   * With `wirescryBodyTooLarge`: it was too large because `wirescryReserve` refused room for it,
   * not because of `wirescryMaxBody`. False otherwise.
   */
  wirescryBodyOverBudget?: boolean;
}

/**
 * A `beforeResponse` callback with a limit: `wirescryMaxBody` is the most response body,
 * in bytes, read for it, as sent (before Content-Encoding is undone). A value that isn't a
 * number of 0 or more counts as 0. A response over it is too large (WirescryCallbackResponse):
 * by its Content-Length at once, or once that much has arrived. So is any response that may
 * stream with no end (`text/event-stream`, `application/grpc`, `application/grpc-web` and
 * their `+…` forms, and `multipart/x-mixed-replace`), so a broad rule doesn't hold it up.
 * A response that can't have a body (to HEAD, or 204 or 304) is read as usual.
 *
 * Any other response with no Content-Length that arrives slowly (NDJSON, a long poll) is
 * held until the limit has arrived or it ends, so keep rules that use it specific.
 *
 * Where the host has `bodyReservations`, `wirescryReserve(bytes)` is asked before bytes are held:
 * once for a Content-Length (within the limit), otherwise for each chunk as it arrives, past what
 * is already reserved. Return true to allow it. Refused (or throwing), the response is too large,
 * with `wirescryBodyOverBudget`, and passes on as it came; the chunk refused (at most one read) is
 * still held, uncounted, until it's written on. The chunk that goes past `wirescryMaxBody` is
 * reserved too, whatever the answer, since it's held until written on. Everything reserved for a
 * response is given back with one `wirescryRelease(bytes)` once the response to the client is done
 * or the client has gone, and the callback has settled; or at once if the read fails. Give both or
 * neither (one alone is ignored). They're called as plain functions (no `this`), on the proxy's
 * thread, and must be quick. Not asked for a response read without a limit (no `wirescryMaxBody`)
 * or one with no body.
 */
export type BoundedBeforeResponse = NonNullable<PassThroughTransforms['beforeResponse']> & {
  wirescryMaxBody?: number;
  wirescryReserve?: (bytes: number) => boolean;
  wirescryRelease?: (bytes: number) => void;
};

/** A value read from a plugin's secure store. */
export interface SecureValue {
  value: unknown;
  /**
   * Whether it was stored encrypted with the OS keychain. A plain value could have been
   * written by anyone who can edit the file, so don't trust it for anything that matters.
   */
  encrypted: boolean;
}

/**
 * One small JSON value per plugin (up to 1 MB), encrypted with the OS keychain where
 * there is one, so it can't be edited on disk. Where there isn't (some Linux setups),
 * it's stored as plain JSON and `encrypted` is false.
 */
export interface PluginSecureStore {
  /** Whether set() encrypts on this computer. */
  readonly encrypted: boolean;
  /**
   * The saved value, or undefined if there's none. Rejects if there is one but it can't be
   * read or decrypted (a reset or locked keychain, for example): the plugin decides what
   * that means, rather than mistaking it for nothing saved.
   */
  get(): Promise<SecureValue | undefined>;
  set(value: unknown): Promise<void>;
  clear(): Promise<void>;
}

/** Where a recorded call's server is, for a request of a plugin's own (see upstreamTarget). */
export interface UpstreamTarget {
  /** The host to connect to: a name or an IP address (IPv6 without brackets). */
  host: string;
  port: number;
  /** Whether to connect with TLS. Without it, `host` is always this computer. */
  tls: boolean;
  /** The TLS server name (SNI); none for an IP address. */
  servername?: string;
  /** The Host (HTTP/1.1) or :authority (HTTP/2) the call was sent with. */
  authority: string;
  /** Certificates to trust as well as Node's own, as the proxy does (PEM). Usually none. */
  ca: string[];
}

/** Where to connect, or why a plugin mustn't send this call's server anything. */
export type UpstreamTargetResult = { target: UpstreamTarget } | { refused: string };

/**
 * A value in an MCP tool's result, marked with what it is, so Wirescry hides secrets in it the right
 * way: a header value by the header's name, a body by its type (plain text without one). `url` is
 * for a URL or a path with a query only. A header comes out as `{ name, value }`, the others as a
 * string. An object with `wirescryMask` that isn't exactly one of these makes the result an error.
 *
 * The rest of a result is masked as a JSON body is: by each value's key and neighbors, and by the
 * text rules. Still mark what you can. Give captured data as a `body` leaf, never parsed into
 * objects: its keys are written by whoever sent it, and one called `wirescryMask` would be read as
 * a mark. A marked value under a key that names a secret (`password`, `token`, `session`) is hidden
 * whole.
 */
export type McpLeaf =
  | { wirescryMask: 'header'; name: string; value: string }
  | { wirescryMask: 'body'; contentType?: string; text: string }
  | { wirescryMask: 'url'; value: string }
  | { wirescryMask: 'text'; value: string };

/** What a plugin's MCP tool is told about the call. */
export interface McpToolContext {
  /** Aborted when the agent gives up, the time limit passes or the plugin stops: stop working then. */
  signal: AbortSignal;
}

/**
 * A tool a plugin offers AI agents through Wirescry's MCP server. Only tools that read: it must
 * change nothing (Wirescry tells agents it's read-only). Wirescry masks its result before an
 * agent sees it, and treats it as untrusted, like captured traffic.
 */
export interface McpReadTool {
  /** Lowercase letters, digits and underscores, starting with a letter: 2 to 40 characters. */
  name: string;
  /**
   * Up to 100 characters. Characters people can't see are cleaned out: tag characters and
   * variation selectors are dropped, and other hidden characters, tabs and newlines become spaces.
   */
  title: string;
  /**
   * Up to 2,000 characters, cleaned as the title is. Wirescry adds a sentence saying the result
   * is untrusted data.
   */
  description: string;
  /**
   * A JSON Schema for the arguments, `type: 'object'`, shown to agents (up to 64 KB as JSON, and
   * 256 KB for all of a plugin's tools). Refused if a key or string in it holds a character people
   * can't see (a control other than tab or newline, a bidi control, a zero-width character, a tag
   * character or variation selector).
   * Wirescry doesn't check arguments against it: `read` gets them as sent, and must validate.
   */
  inputSchema: Record<string, unknown>;
  /** What the result holds: captured traffic (the default), or the plugin's own rules. */
  contains?: 'traffic' | 'rules';
  /**
   * Returns the result: JSON values, with McpLeaf objects for values to mask by kind. It has 10 s,
   * and at most 8 of a plugin's reads run at once, so stop when `signal` aborts.
   * At most 100,000 characters as JSON once masked, counting each hidden character as the six or
   * twelve of the `\uXXXX` escape the agent is shown; before masking, 20,000 values, 32 levels deep
   * and 1,000,000 characters. Past these, or for a Map, Date, class instance or function, the agent
   * gets an error. NaN and Infinity become null.
   *
   * Throw to give the agent an error; its message is masked as text and marked as untrusted.
   *
   * Never put the agent's arguments into a result or an error (say "unknown id", not the id). Known
   * secrets come back masked, so an echo would tell an agent which of its guesses is one.
   */
  read(args: unknown, context: McpToolContext): Promise<unknown>;
}

/** Wirescry's MCP server, for a plugin. */
export interface PluginMcp {
  /** Rises when Wirescry accepts something new: check it before offering a newer kind of tool. */
  version: number;
  /**
   * Replaces this plugin's MCP tools (call with [] to remove them), at most 32. Throws, changing
   * nothing, if a tool is invalid or its name is taken. Agents see a plugin's tools only once it has
   * started; Wirescry removes them itself when the plugin fails or stops, and ignores this after.
   */
  setTools(tools: McpReadTool[]): void;
}

export interface BackendPluginHost {
  /** A folder for this plugin's own files, inside Wirescry's data folder. */
  dataDir: string;
  /** This Wirescry: its version, and when this build was made (ISO 8601). */
  app: { version: string; releaseDate: string };
  /** Encrypted storage for this plugin. */
  secureStore: PluginSecureStore;
  /**
   * Replaces this plugin's proxy rules. They run in order, after Wirescry's own setup
   * page and before its normal pass-through, so the first matching rule handles the request.
   *
   * Over HTTP/2, a reply from a callback step (or from `beforeRequest`) with no body and no
   * trailers goes out as one block of headers marking the end of the stream: a gRPC
   * "Trailers-Only" reply, so `grpc-status` can go in its headers. With a body or trailers,
   * the headers go first. A status below 200, or headers given more than once (other than
   * Set-Cookie), also go the usual way. Headers and trailers HTTP/2 doesn't allow, as they
   * apply to one connection only (such as Transfer-Encoding or Keep-Alive), are left out.
   */
  setProxyRules(rules: PluginRule[]): Promise<void>;
  /**
   * A step that passes the request on to the real server with Wirescry's own
   * settings (trusted CAs, and later upstream proxies). Use it instead of building one.
   * `transforms` can send it elsewhere or change it on the way, as Mockttp's
   * PassThroughStep options of the same names.
   */
  passThroughStep(transforms?: PassThroughTransforms): RequestStep;
  /**
   * The most request body, in bytes, that the proxy buffers. A matcher must not read a
   * longer body (or one without a Content-Length): the read stops at this size and the
   * request would then be passed on without its body.
   */
  maxBufferedRequestBody: number;
  /**
   * True where `beforeResponse` reads no more than its function's `wirescryMaxBody`, and
   * `beforeRequest` gets `wirescryBodyTruncated` (see PassThroughTransforms). Missing on an
   * app from before these, where `beforeResponse` reads every body whole.
   */
  boundedBodies?: true;
  /**
   * True where a bounded `beforeResponse` may also carry `wirescryReserve` and `wirescryRelease`
   * (see BoundedBeforeResponse), so a plugin can cap how much all its reads hold at once. Missing
   * on an app from before these, where they're ignored.
   */
  bodyReservations?: true;
  /** Sends an event to this plugin's UI. */
  emit(event: string, data: unknown): void;
  /** A recorded exchange's details (headers, timing, body sizes), or undefined once it's gone. */
  getExchange(exchangeId: string): ExchangeDetail | undefined;
  /**
   * A body as the UI sees it: decoded where Wirescry can, and cut short past a size limit
   * (`truncated`). Null if there's none, or the exchange is gone.
   */
  getBody(exchangeId: string, side: BodySide): Promise<BodyContent | null>;
  /**
   * Part of a body as stored, from `offset`, at most `maxBytes` (and 1 MB): while it's still
   * arriving or after. As sent, Content-Encoding not undone, unless `decoded` says so. Null if
   * there's no body yet (watch the summary's requestReceived and responseReceived), none at all,
   * or the exchange is gone. Read on from `offset + bytes.length`; if `serial` changes, the body
   * was replaced, so start again from 0.
   */
  readBody(
    exchangeId: string,
    side: BodySide,
    range: { offset: number; maxBytes: number },
  ): Promise<BodyRange | null>;
  /**
   * Puts this plugin's badge on an exchange, replacing its previous one, or removes it
   * (undefined). Ignored for an exchange that's gone, and until the plugin has started.
   * Throws if the label isn't 1 to 16 characters, or has control characters, bidi controls
   * or invisible spaces; the title is tidied (those become spaces) and cut to 200.
   */
  annotate(exchangeId: string, annotation: ExchangeAnnotation | undefined): void;
  /** Writes to Wirescry's log. */
  log(message: string): void;
  /**
   * Where the server a recorded call went to is, for a request of the plugin's own, such as asking
   * a gRPC server for its schema; or why not (`refused`, in words to show): a call imported from
   * a file, handled by a rule, sent from Compose, from a device or a container, still sending its
   * request, sent over plain HTTP to another computer, or sent to Wirescry itself. Connect to
   * `host` and `port` directly, verify TLS against Node's own certificates plus `ca`, and send no
   * credentials from the call. Ask the user first, naming `host:port`: `authority` is only the
   * name the call used, and may name another server. Null if the call is gone, or before the
   * plugin has started. Missing in versions before it was added: check before calling.
   */
  upstreamTarget?(exchangeId: string): UpstreamTargetResult | null;
  /**
   * Tools for AI agents, served by Wirescry's MCP server when the user turns it on. Missing in
   * versions before it was added: check before calling.
   */
  mcp?: PluginMcp;
}

export interface BackendPlugin {
  /** Unique name, shared with the plugin's UI half: lowercase letters, digits and hyphens. */
  name: string;
  /** The PLUGIN_API_VERSION this plugin was built against. */
  apiVersion: number;
  /** Called once. Rejecting, or taking too long, marks the plugin as failed. */
  start(host: BackendPluginHost): Promise<void> | void;
  /**
   * Handles a call from the plugin's UI. `args` comes from the UI and must be validated.
   * Throw to send an error back.
   */
  handle(name: string, args: unknown): Promise<unknown>;
  /**
   * Called once for each HTTP exchange when it has finished: its response recorded (body
   * included), or failed. Not for WebSockets, and not while the plugin is still starting.
   * Includes exchanges imported from HAR files, which can be thousands at once: don't block,
   * do slow work asynchronously, and read only a few bodies at a time. If a body takes over
   * 10 s to be stored, this is called without it (getBody returns null). Errors are logged
   * and otherwise ignored.
   */
  exchangeCompleted?(exchange: ExchangeSummary): void;
  stop?(): Promise<void> | void;
}
