import { getEventListeners } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { open, readFile, rename, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type {
  BodyContent,
  BodyRangeContent,
  ExchangeAnnotation,
  BodySide,
  ClientCommand,
  ExchangeDetail,
  ExchangeSource,
  ExchangeSummary,
  FormatLanguage,
  FormattedBody,
  Header,
  KnownPage,
  McpActivity,
  McpStatus,
  PluginStatus,
  ProxyStatus,
  RefusedConnections,
  ServerMessage,
  SseEventsView,
  WebSocketMessages,
} from '../shared/api';
import { MAX_INDICES, type LearnedSince } from '../shared/api';
import { startApiServer, type CommandContext } from './api';
import {
  harEntry,
  harFrame,
  MAX_HAR_BODY_BYTES,
  MAX_HAR_IMPORT_BYTES,
  parseHar,
  type HarEntryMeta,
  type HarExportItem,
} from './har';
import { knownPart } from './har-redact';
import { HarRedactor, type RedactOutcome } from './redactor';
import type { Encryptor } from './secure-store';
import { BodyMemo, Nudger } from './body-memo';
import { endsCut, headerValue, toBodyContent, writeBodyToFile, type WrittenBody } from './body-content';
import { exchangeType } from '../shared/exchange-type';
import { Formatter, MAX_FORMAT_INPUT } from './formatter';
import {
  AGENT_GROUP,
  Masker,
  Superseded,
  type EventsAnswer,
  type MaskAnswer,
  type LearnAnswer,
  type MessagesAnswer,
} from './masker';
import { applySpans, redactHeaders } from '../shared/redact';
import { assembleEvents, assembleMessages } from './mask-streams';
import { MAX_ACTIVITY, MCP_PATH, McpHttpServer } from './mcp/http';
import { checkTaught, Reader, StreamLost } from './mcp/reader';
import { APP_TOOL_NAMES } from './mcp/tools';
import type { SseItem } from '../shared/sse';

/** A new token for the MCP server: 32 random bytes, base64url (43 characters). */
const newMcpToken = (): string => randomBytes(32).toString('base64url');

/**
 * A window's `indices`: with `mask` and without `after`, 1 to MAX_INDICES whole numbers, 0 or more,
 * each larger than the one before.
 */
function checkIndices(command: { indices?: unknown; after?: unknown; mask?: unknown }): number[] {
  const { indices } = command;
  if (command.mask !== true) throw new Error('indices are only for masked entries');
  if (command.after !== undefined) throw new Error('give indices or after, not both');
  if (!Array.isArray(indices) || indices.length === 0 || indices.length > MAX_INDICES) {
    throw new Error(`indices must be a list of 1 to ${MAX_INDICES}`);
  }
  let last = -1;
  for (const index of indices as unknown[]) {
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index <= last) {
      throw new Error('indices must be whole numbers, 0 or more, each larger than the one before');
    }
    last = index;
  }
  return indices as number[];
}

/** Messages or events taught to the worker per job when a stream is taught again from the start. */
const TAUGHT_PER_JOB = 500;

/**
 * A window's `learnedSince`: with `mask`, a plain object with `since` a whole number, 0 or more, and
 * `id`, if any, a string of 1 to 100 characters. Undefined if not given.
 */
function checkLearnedSince(command: { learnedSince?: unknown; mask?: unknown }): LearnedSince | undefined {
  const given = command.learnedSince;
  if (given === undefined) return undefined;
  if (command.mask !== true) throw new Error('learnedSince is only for masked entries');
  if (given === null || typeof given !== 'object' || Array.isArray(given)) {
    throw new Error('learnedSince must be an object');
  }
  const { id, since } = given as { id?: unknown; since?: unknown };
  if (typeof since !== 'number' || !Number.isSafeInteger(since) || since < 0) {
    throw new Error('learnedSince.since must be a whole number, 0 or more');
  }
  if (id === undefined) return { since };
  if (typeof id !== 'string' || id.length === 0 || id.length > 100) {
    throw new Error('learnedSince.id must be a string of 1 to 100 characters');
  }
  return { id, since };
}

/**
 * Whose job a stream page is: an agent's (MCP), or the window's, which alone may ask for the
 * stream's values (`learnedSince`).
 */
type StreamAsker = { agent: true } | { agent: false; learnedSince?: LearnedSince };
const AGENT: StreamAsker = { agent: true };
import { redactBody } from '../shared/redact-body';
import { HybridBodyStore } from './body-store';
import { detectBrowsers, launchChromium } from './browsers';
import { writeShellScripts, writeTerminalConfig, type TerminalConfig } from './ca-bundle';
import { detectTerminals, launchTerminal } from './terminals';
import type { DockerEndpoint } from './docker/endpoint';
import { DockerSetup } from './docker/setup';
import { AndroidSetup, type AndroidSetupOptions } from './android/setup';
import { CaptureRecords } from './android/capture';
import { findAdb } from './android/adb-server';
import { certificateSha256 } from './android/certificates';
import { ANDROID_RECORDS_DIR, type HarRedactionCounts } from '../shared/ipc';
import { Composer } from './composer';
import { javaAgentPathProblem, terminalEnv } from '../shared/terminal-env';
import { loadOrCreateCA, resetCA, type CertificateAuthority } from './ca';
import {
  deleteFirefoxProfile,
  FIREFOX_PROFILE_DIR,
  isProfileTrusted,
  launchFirefox,
  markProfileTrusted,
} from './firefox';
import type { EgressGuardOptions } from './egress-guard';
import { deviceListenerSet, type DeviceListeners } from './device-listeners';
import { startProxy, type RunningProxy } from './proxy';
import { cleanHost, Refusals } from './refusals';
import { DEFAULT_MCP_PORT, isValidPort, loadSettings, saveSettings, type Settings } from './settings';
import { findAgentJars, JAVA_AGENT_DIR, JavaAgentHost, type AgentJars } from './java/agent-host';
import { JavaAttach, type JavaAttachOptions } from './java/attach-manager';
import type { FileOps } from './java/agent-files';
import { InMemoryRequestStore } from './store';
import { UpdateBatcher } from './update-batcher';
import { WindowKnown } from './window-known';
import type { BackendPlugin } from '../plugin-api/backend';
import { PluginHost } from './plugin-host';
import * as mockttp from 'mockttp';
import { WebSocketStore } from './websocket-store';
import { SseReader } from './sse-reader';
import { upstreamTargetOf } from './upstream-target';
import {
  checkSearchId,
  matchExchanges,
  MAX_NAMED_SEARCHES,
  SearchStopped,
  type BodyAccess,
  type StopReason,
} from './search';
import { compileQuery } from '../shared/query';
import { messageCut } from '../shared/message-cut';

/** How long quitting waits to put capturing Android devices back: the app kills the backend after 3 s. */
const ANDROID_STOP_TIMEOUT_MS = 2000;
/** The source the main proxy's refusals are counted under (see ProxyStatus.refused). */
const COMPUTER = 'computer';
/** Refusals are sent to the UI together, this long after the first of them. */
export const REFUSALS_PUBLISH_MS = 250;
/** Which Android devices trust which certificate, in the data folder. */
const ANDROID_TRUST_FILE = 'android-trust.json';

/** The certificate's SHA-256 for status, worked out once per certificate. */
const sha256Of = (() => {
  let last: { cert: string; sha256: string } | undefined;
  return (cert: string): string => {
    if (last?.cert !== cert) last = { cert, sha256: certificateSha256(cert) };
    return last.sha256;
  };
})();

export interface BackendOptions {
  /** Folder for this install's data, e.g. the CA. */
  dataDir: string;
  /** false: don't set up Docker. Tests turn it off, or give a daemon of their own. */
  docker?: boolean;
  /**
   * Android setup: options turn it on (tests), 'setting' follows the androidSetup setting (on
   * unless it's false; the app passes this). Left out or false, it's off, so tests never reach
   * a real ADB server by accident.
   */
  android?:
    | false
    | 'setting'
    | (Omit<AndroidSetupOptions, 'capture'> & {
        capture?: Partial<NonNullable<AndroidSetupOptions['capture']>>;
      });
  /** Shows an OS notification (the app's main process does it). */
  notify?: (title: string, body: string) => void;
  /** Where the user's Docker daemon is. Found the way the Docker CLI finds it if omitted. */
  dockerEndpoint?: () => Promise<DockerEndpoint>;
  /** Called as each step of starting up finishes, to log how long they take. */
  onStartupStep?: (step: string) => void;
  /** Per-launch secret the UI must present. */
  token: string;
  allowedOrigins: string[];
  /** Fixed port, overriding the saved setting. Used by tests. */
  proxyPort?: number;
  /** Extra CAs to trust for upstream servers (PEM). Used by tests. */
  upstreamCAs?: string[];
  /** The egress guard's DNS, connections and own addresses for device listeners. For tests. */
  deviceEgress?: Pick<EgressGuardOptions, 'lookup' | 'connect' | 'ownAddresses'>;
  /** Bodies up to this size stay in memory; larger ones go to disk. */
  bodyMemoryLimit?: number;
  /** Bytes kept per body. Used by tests. */
  maxBodySize?: number;
  /** Plugins built into this copy, such as Pro. */
  plugins?: BackendPlugin[];
  /** Whether plugins may run (licensing). */
  pluginsEnabled?: boolean;
  /** How long a plugin may take to start. */
  pluginStartTimeoutMs?: number;
  /** How long one plugin call from the UI may take (default 2 minutes). */
  pluginCallTimeoutMs?: number;
  /** How long collecting known values for the window goes on with no window connected; for tests. */
  knownIdleMs?: number;
  /** How long a plugin's MCP tool may take; for tests. */
  pluginToolTimeoutMs?: number;
  /**
   * Told each secret Wirescry's own log must never show: the MCP server's token, when it's loaded
   * and each time it's made anew. The app passes it to its log's scrubber.
   */
  onSecret?: (secret: string) => void;
  /** Encrypts plugins' secure stores; leave out where the OS has no keychain to use. */
  encryptor?: Encryptor;
  /** This Wirescry's version and build date, for plugins. Defaults suit tests. */
  app?: { version: string; releaseDate: string };
  /**
   * Java programs' agent (native/java-agent). true: find its jars, and run it while the
   * javaAgentStartup setting is on (the app passes this). Jars given here run it whatever the
   * setting (tests), unless `followSetting`. Left out or false, it's off, so tests never write a
   * control file that real JVMs read.
   */
  javaAgent?:
    | boolean
    | {
        jars: AgentJars;
        heartbeatMs?: number;
        ops?: FileOps;
        followSetting?: boolean;
        /** Replaces how attaching finds a JDK and runs the attacher, and how often it reads status. */
        attach?: Partial<Pick<JavaAttachOptions, 'findJdk' | 'attacher' | 'pollMs' | 'statusReader'>>;
      };
}

export interface HarImportCounts {
  imported: number;
  skipped: number;
  problems: string[];
  removed: number;
  /** The file says its secrets were redacted by Wirescry. */
  redacted: boolean;
}

export interface HarExportOptions {
  /** Redact secrets (the default); `false` writes everything as captured. */
  redact?: boolean;
  /** Stops the export: nothing is written. */
  signal?: AbortSignal;
}

export interface HarExportCounts {
  count: number;
  /** When redacting: what redaction did. */
  redaction?: HarRedactionCounts;
}

/** Exchanges kept in the traffic list; the oldest go past this. */
const STORE_LIMIT = 10_000;

export interface RunningBackend {
  apiPort: number;
  readonly proxyPort: number;
  caCertPath: string;
  /** Each plugin's state. Plugins have finished starting by the time startBackend resolves. */
  pluginStatuses(): PluginStatus[];
  /** Writes these exchanges (in this order) to a HAR file. Ids that are gone are skipped. */
  exportHar(file: string, exchangeIds: string[], options?: HarExportOptions): Promise<HarExportCounts>;
  /**
   * Adds the exchanges in a HAR file to the traffic list. `name` is the file's name to
   * show (the file may be a copy). `removed` counts older exchanges dropped to make room.
   */
  importHar(file: string, name?: string): Promise<HarImportCounts>;
  /** How many searches (matchExchanges) are running. For tests. */
  searchesRunning(): number;
  /** How many searches are listening for their window to close. For tests: it should match. */
  searchListeners(): number;
  /** How many exchanges body search remembers something about. For tests. */
  bodyMemoSize(): number;
  /** How many masked bodies agents' reads keep. For tests. */
  agentBodiesKept(): number;
  /** Writes one whole body of an exchange to a file, decoded where possible. */
  saveBody(file: string, exchangeId: string, side: BodySide): Promise<WrittenBody>;
  /** Proxy listeners for single devices (Android setup), besides the main proxy. */
  listeners: DeviceListeners;
  /**
   * Puts capturing Android devices back, within a time limit, without stopping anything else:
   * for quits that may not give the backend time to stop (an update, Windows logging off).
   */
  stopAndroid(timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
}

export type { DeviceListeners } from './device-listeners';

/** How long quitting waits to tell Java agents (see stopJavaAgent). */
const JAVA_AGENT_STOP_MS = 500;

/** Logged once per start: a packaged app without its agent is a broken build. */
function noAgentJars(): undefined {
  console.error(
    "[wirescry] java agent: its jars aren't in the app; Java programs get the terminal's options alone",
  );
  return undefined;
}

/** How long a finished exchange's body may take to be stored before plugins are told anyway. */
const COMPLETION_GRACE_MS = 10_000;

/** Starts the proxy and the local API. Runs without Electron, so tests can use it directly. */
export async function startBackend(options: BackendOptions): Promise<RunningBackend> {
  const { dataDir } = options;
  const step = options.onStartupStep ?? (() => undefined);
  let ca: CertificateAuthority = await loadOrCreateCA(dataDir);
  step('certificate');
  let settings: Settings = await loadSettings(dataDir);
  /** The last secret passed to onSecret, so each is passed once. */
  let toldSecret: string | undefined;
  const tellMcpToken = (): void => {
    const token = settings.mcp?.token;
    if (!token || token === toldSecret) return;
    toldSecret = token;
    options.onSecret?.(token);
  };
  tellMcpToken();
  const firefoxProfile = path.join(dataDir, FIREFOX_PROFILE_DIR);
  const bodies = await HybridBodyStore.open(path.join(dataDir, 'bodies'), {
    memoryLimit: options.bodyMemoryLimit,
    maxBodySize: options.maxBodySize,
  });
  step('settings and body store');
  /** Wirescry's own ports on this computer: set once they're all open, before plugins start. */
  let ownPorts = (): number[] => [];
  // Event streams' events, read as they arrive.
  const sse = new SseReader({
    getExchange: (id) => store.get(id),
    readRange: async (id, side, start, maxBytes) => {
      const exchange = store.get(id);
      const range = exchange ? await bodies.readRange(id, side, start, maxBytes) : undefined;
      return range && { ...range, decoded: exchange!.importedFrom !== undefined };
    },
  });
  let browsers = await detectBrowsers();
  const terminals = await detectTerminals();
  step('browsers and terminals');
  const platform: ProxyStatus['platform'] =
    process.platform === 'darwin' || process.platform === 'win32' || process.platform === 'linux'
      ? process.platform
      : 'other';
  let terminalConfig: TerminalConfig = await writeTerminalConfig(dataDir, ca.cert);
  const formatter = new Formatter();
  let firefoxTrusted = await isProfileTrusted(firefoxProfile, ca.spkiFingerprint);
  step('terminal config and Firefox profile');

  // The API needs the proxy port and the proxy needs somewhere to send events,
  // so events go through this indirection until the API is up.
  let broadcast: (message: ServerMessage) => void = () => undefined;
  // Set once the proxy is up; status() can be asked for before that (e.g. by Docker setup).
  // Written once the proxy is up; status() can be asked for before that (Docker's callbacks).
  let terminalScripts: Awaited<ReturnType<typeof writeShellScripts>> = {};
  let javaAgent: JavaAgentHost | undefined;
  let javaAttach: JavaAttach | undefined;
  let agentStarting: Promise<void> | undefined;
  /** Why the agent couldn't be set up, for Setup. */
  let agentProblem: string | undefined;
  /** Whether the agent follows the javaAgentStartup setting: the app's, or a test's that asks. */
  const agentFollowsSetting =
    options.javaAgent === true ||
    (typeof options.javaAgent === 'object' && options.javaAgent.followSetting === true);
  /** The javaAgentStartup setting (always on for tests that give the jars, unless they follow it). */
  let agentStartup = agentFollowsSetting
    ? settings.javaAgentStartup === true
    : options.javaAgent !== undefined && options.javaAgent !== false;
  /** Says off to Java agents, within JAVA_AGENT_STOP_MS (on Windows a rename can wait on readers). */
  const stopJavaAgent = async (): Promise<void> => {
    const stopped = (async () => {
      await agentStarting;
      await javaAgent?.stop();
    })().catch(() => undefined);
    await Promise.race([stopped, new Promise((resolve) => setTimeout(resolve, JAVA_AGENT_STOP_MS).unref())]);
  };
  /** After the port, the certificate or a setup setting changes: terminal scripts and Java agents. */
  const refreshSetup = async (): Promise<void> => {
    // Each whatever the other does.
    const agent = javaAgent?.update(agentSettings()).catch((error: unknown) => {
      console.error('[wirescry] java agent: control file not updated:', error);
    });
    try {
      terminalScripts = await writeShellScripts(dataDir, currentTerminalEnv());
    } finally {
      await agent;
    }
  };
  // eslint-disable-next-line prefer-const -- assigned later, after what status() reads exists
  let android: AndroidSetup | undefined;
  const updates = new UpdateBatcher(
    (message) => broadcast(message),
    undefined,
    // While the window watches known values: those its exchanges teach, ahead of them.
    (changed) => {
      if (!windowKnown.watching) return undefined;
      for (const summary of changed) {
        const exchange = store.get(summary.id);
        if (exchange) windowKnown.collect(exchange);
      }
      return windowKnown.take();
    },
  );
  // Known values for the window's Hide Secrets, collected only while it asks (window-known.ts).
  const windowKnown = new WindowKnown(
    {
      ids: () => store.list().map((summary) => summary.id),
      get: (id) => store.get(id),
    },
    { flush: () => updates.flush() },
  );
  /** Collecting stops once no window has been connected for this long. */
  const knownIdleMs = options.knownIdleMs ?? 30_000;
  let knownIdle: ReturnType<typeof setTimeout> | undefined;
  let paused = false;
  // HTTPS connections through the main proxy that refused the certificate: see ProxyStatus.refused.
  const refusals = new Refusals();
  let refusalsTimer: NodeJS.Timeout | undefined;
  /** See RefusedConnections.epoch. */
  let refusalsEpoch = 1;
  let stopping = false;
  const clearRefusals = (): void => {
    refusals.clearAll();
    refusalsEpoch += 1;
    clearTimeout(refusalsTimer);
    refusalsTimer = undefined;
  };
  const refused = (): RefusedConnections | undefined => {
    const now = refusals.of(COMPUTER);
    return now && { ...now, epoch: refusalsEpoch };
  };

  const websockets = new WebSocketStore();
  // Exchanges plugins have been told have finished, and ones waiting a moment for their body.
  const completed = new Set<string>();
  const completionTimers = new Map<string, ReturnType<typeof setTimeout>>();

  // What body search found in each body, and searches it owes arriving bodies (see search.ts).
  const bodyMemo = new BodyMemo(STORE_LIMIT);
  // Tells the window about the exchange again, which searches it again.
  const nudges = new Nudger((id) => {
    const exchange = store.get(id);
    if (exchange) updates.change(exchange.summary);
  });

  // Agents' masked bodies of an exchange (the MCP reader's, made below).
  let forgetAgentBodies: (id: string) => void = () => undefined;
  // Everything kept about an exchange besides its store entry.
  const forget = (id: string): void => {
    forgetAgentBodies(id);
    bodyMemo.forget(id);
    nudges.forget(id);
    completed.delete(id);
    clearTimeout(completionTimers.get(id));
    completionTimers.delete(id);
    updates.remove(id);
    windowKnown.forget(id);
    websockets.delete(id);
    sse.delete(id);
    void bodies.delete(id).catch(() => undefined);
  };
  /** An exchange's URL, headers and trailers, as HAR parts, for the mask worker to learn. */
  const maskPart = (exchange: ExchangeDetail): Record<string, unknown> => {
    const har = (headers: Header[] | undefined) => headers?.map(([name, value]) => ({ name, value }));
    return {
      request: {
        url: exchange.summary.url,
        headers: har(exchange.requestHeaders),
        _trailers: har(exchange.requestTrailers),
      },
      response: { headers: har(exchange.responseHeaders), _trailers: har(exchange.responseTrailers) },
    };
  };
  // Declared before the store, which tells it of each change; `store` is set below.
  const masker = new Masker({
    all: () =>
      store.list().flatMap((summary) => {
        const exchange = store.get(summary.id);
        return exchange ? [maskPart(exchange)] : [];
      }),
    part: (id) => {
      const exchange = store.get(id);
      return exchange && maskPart(exchange);
    },
  });
  const store = new InMemoryRequestStore(STORE_LIMIT, forget, (id) => masker.touched(id));

  const status = (): ProxyStatus => ({
    proxyPort: proxy.port,
    proxyPortSetting: settings.proxyPort ?? null,
    certificate: {
      commonName: ca.commonName,
      spkiFingerprint: ca.spkiFingerprint,
      sha256: sha256Of(ca.cert),
      validTo: ca.validTo,
      path: ca.certPath,
    },
    browsers: browsers.map(({ id, name, kind }) => ({ id, name, kind })),
    firefoxTrusted,
    platform,
    terminals: terminals.map(({ id, name }) => ({ id, name })),
    terminalEnv: currentTerminalEnv(),
    terminalScripts,
    plugins: pluginHost.statuses(),
    docker: docker.status(),
    ...(options.javaAgent
      ? {
          javaAgent: {
            startup: agentStartup,
            ...(javaAgent ? { stubPath: javaAgent.stubPath } : {}),
            ...(agentProblem ? { problem: agentProblem } : {}),
            ...(javaAttach?.status() ? { attach: javaAttach.status() } : {}),
          },
        }
      : {}),
    ...(android ? { android: android.status() } : {}),
    ...(refused() ? { refused: refused() } : {}),
  });

  const currentTerminalEnv = (): Record<string, string> => ({
    ...terminalEnv(
      proxy.port,
      { caPath: ca.certPath, ...terminalConfig },
      platform,
      javaAgent && agentStartup ? javaAgent.stubPath : undefined,
    ),
    ...docker.terminalEnv(),
  });

  // Containers started from Wirescry terminals: a Docker API relay of Wirescry's own.
  const docker = new DockerSetup({
    dataDir,
    enabled: options.docker !== false,
    active: settings.dockerSetup !== false,
    // Shown on the Setup page, so what happened to the last container is visible.
    onContainer: (event) => {
      console.log(
        `[wirescry] docker: ${event.name ?? event.image ?? 'container'} ${event.setUp ? 'set up' : `left as it is: ${event.reason}`}`,
      );
      broadcast({ type: 'status', status: status() });
    },
    findEndpoint: options.dockerEndpoint,
    onStatusChange: () => broadcast({ type: 'status', status: status() }),
    proxyPort: () => proxy.port,
    containerDir: () => terminalConfig.containerDir,
  });

  // Plugins such as Pro. They start once the API is up.
  const pluginHost = new PluginHost({
    reservedToolNames: APP_TOOL_NAMES,
    plugins: options.plugins ?? [],
    enabled: options.pluginsEnabled ?? false,
    disabledReason: 'Plugins are turned off.',
    dataDir,
    encryptor: options.encryptor,
    app: options.app ?? { version: '0.0.0-test', releaseDate: new Date().toISOString() },
    refreshRules: () => refreshAllRules(),
    passThroughStep: (transforms) =>
      new mockttp.requestSteps.PassThroughStep({
        // Only the transforms and callbacks; connection settings stay Wirescry's own.
        transformRequest: transforms?.transformRequest,
        transformResponse: transforms?.transformResponse,
        beforeRequest: transforms?.beforeRequest,
        beforeResponse: transforms?.beforeResponse,
        additionalTrustedCAs: options.upstreamCAs?.map((cert) => ({ cert })),
      }),
    emit: (plugin, event, data) => broadcast({ type: 'plugin', plugin, event, data }),
    onStatusChange: () => broadcast({ type: 'status', status: status() }),
    getExchange: (id) => store.get(id),
    getBody: async (id, side) => {
      const exchange = store.get(id);
      return exchange ? readBody(exchange, side) : null;
    },
    upstreamTarget: (id) => {
      const exchange = store.get(id);
      return exchange ? upstreamTargetOf(exchange, options.upstreamCAs ?? [], ownPorts()) : null;
    },
    readBody: async (id, side, offset, maxBytes) => {
      const exchange = store.get(id);
      if (!exchange) return null;
      const range = await bodies.readRange(id, side, offset, maxBytes);
      // Bodies imported from HAR files are stored decoded.
      return range ? { ...range, decoded: exchange.importedFrom !== undefined } : null;
    },
    annotate: (plugin, id, annotation) => annotate(plugin, id, annotation),
    clearAnnotations: (plugin) => {
      for (const summary of store.list()) {
        if (summary.annotations?.some((a) => a.plugin === plugin)) annotate(plugin, summary.id, undefined);
      }
    },
    startTimeoutMs: options.pluginStartTimeoutMs,
    callTimeoutMs: options.pluginCallTimeoutMs,
    toolTimeoutMs: options.pluginToolTimeoutMs,
  });

  /** Tells plugins once that an exchange has finished: its response (body included) recorded, or failed. */
  const noteCompleted = (summary: ExchangeSummary): void => {
    if (summary.websocket || completed.has(summary.id)) return;
    const finished =
      summary.failure !== undefined ||
      summary.durationMs !== undefined ||
      (summary.status !== undefined && summary.responseSize !== undefined && !summary.responding);
    if (!finished) return;
    const tell = (latest: ExchangeSummary): void => {
      clearTimeout(completionTimers.get(latest.id));
      completionTimers.delete(latest.id);
      completed.add(latest.id);
      pluginHost.exchangeCompleted(latest);
    };
    // The body is stored just after the response (or the part that came, if it broke off):
    // wait for it, but not for ever. A failure before any response has no body to wait for.
    const noBodyComing = summary.failure !== undefined && summary.status === undefined;
    if (summary.responseSize !== undefined || summary.imported || noBodyComing) {
      tell(summary);
    } else if (!completionTimers.has(summary.id)) {
      const timer = setTimeout(() => {
        const latest = store.get(summary.id)?.summary;
        if (latest && !completed.has(latest.id)) tell(latest);
      }, COMPLETION_GRACE_MS);
      timer.unref?.();
      completionTimers.set(summary.id, timer);
    }
  };

  /** A plugin's badge on an exchange, replacing its last; kept with the exchange's summary. */
  const annotate = (plugin: string, id: string, annotation: ExchangeAnnotation | undefined): void => {
    const exchange = store.get(id);
    if (!exchange) return;
    const others = (exchange.summary.annotations ?? []).filter((a) => a.plugin !== plugin);
    const annotations = annotation ? [...others, { ...annotation, plugin }] : others;
    const { annotations: _old, ...rest } = exchange.summary;
    void _old;
    const summary: ExchangeSummary = annotations.length > 0 ? { ...rest, annotations } : rest;
    store.upsert({ ...exchange, summary });
    updates.change(summary);
  };

  // Declared before the proxy, which asks it about each request; `proxy` is set below.
  const composer = new Composer({ proxyPort: () => proxy.port, caCert: () => ca.cert });

  const openProxy = (port: number | undefined): Promise<RunningProxy> =>
    startProxy({
      ca,
      store,
      bodies,
      websockets,
      port,
      upstreamCAs: options.upstreamCAs,
      onExchange: (exchange) => {
        updates.change(exchange.summary);
        noteCompleted(exchange.summary);
      },
      extraRules: () => pluginHost.rules(),
      describeRule: (ruleId) => pluginHost.describeRule(ruleId),
      ruleEndsWithoutResponse: (ruleId) => pluginHost.endsWithoutResponse(ruleId),
      isPaused: () => paused,
      isComposed: (remotePort, remoteAddress, id) => composer.claim(remotePort, remoteAddress, id),
      acceptConnection: (address) => docker.acceptsConnection(address),
      onCertificateRefused: (host) => {
        // Not while recording is paused: it's about traffic missing from the list.
        if (paused || stopping) return;
        // Without a hostname (HTTPS to an IP address) the proxy's certificate is for another name,
        // which a client can refuse even when it trusts Wirescry: not a sign of distrust.
        if (!cleanHost(host)) return;
        refusals.add(COMPUTER, host);
        // Together, a moment later: a program retrying would otherwise send a status each time.
        refusalsTimer ??= setTimeout(() => {
          refusalsTimer = undefined;
          broadcast({ type: 'status', status: status() });
        }, REFUSALS_PUBLISH_MS);
        refusalsTimer.unref?.();
      },
      onCATrusted: (userAgent) => {
        if (!/Firefox\//.test(userAgent) || firefoxTrusted) return;
        firefoxTrusted = true;
        // Firefox's own connections refused the certificate until now: they're settled.
        clearRefusals();
        // Save before telling the UI, so the state on disk is never behind what's shown.
        markProfileTrusted(firefoxProfile, ca.spkiFingerprint).then(
          () => broadcast({ type: 'status', status: status() }),
          (error: unknown) => {
            firefoxTrusted = false;
            console.error('[wirescry] could not record Firefox trust:', error);
          },
        );
      },
    });

  let proxy = await openProxy(options.proxyPort ?? settings.proxyPort);

  // Listeners for single devices: like the main proxy, minus what belongs to this computer
  // only (Docker containers' host.docker.internal, the composer, Firefox trust, and Docker's
  // non-loopback connections).
  const openDeviceProxy = (
    source: ExchangeSource,
    port: number | undefined,
    allowLocal: () => boolean,
  ): Promise<RunningProxy> => {
    // The certificate this listener serves: after a reset, it keeps the old one until restarted.
    const spki = ca.spkiFingerprint;
    const record = (task: Promise<void> | undefined): void => {
      void task?.catch((error: unknown) => console.error('[wirescry] could not record device trust:', error));
    };
    return startProxy({
      ca,
      store,
      bodies,
      websockets,
      // A port nobody types in: let the system pick one. Mockttp's own choice is the lowest free
      // port from 8000, which developers' servers want, and which anything starting at the same
      // moment would also pick (e.g. while a listener restarts on its port in a certificate reset).
      port: port ?? 0,
      upstreamCAs: options.upstreamCAs,
      onExchange: (exchange) => {
        updates.change(exchange.summary);
        noteCompleted(exchange.summary);
      },
      extraRules: () => pluginHost.rules(),
      describeRule: (ruleId) => pluginHost.describeRule(ruleId),
      ruleEndsWithoutResponse: (ruleId) => pluginHost.endsWithoutResponse(ruleId),
      isPaused: () => paused,
      source,
      // Its HTTPS check arrived on this device's own listener: a browser there trusts the CA.
      onCATrusted: () => record(android?.markTrusted(source.id, spki)),
      onCAUntrusted: () => record(android?.markUntrusted(source.id, spki)),
      onCertificateRefused: (host) => android?.certificateRefused(source.id, host),
      dockerHostToLocalhost: false,
      egress: { allowLocal, ...options.deviceEgress },
    });
  };
  const devices = deviceListenerSet({ start: openDeviceProxy });
  const refreshAllRules = async (): Promise<void> => {
    await Promise.all([proxy.refreshRules(), devices.refreshRules()]);
  };
  const listeners: DeviceListeners = {
    open: devices.open,
    close: devices.close,
    list: devices.list,
    setLocalAccess: devices.setLocalAccess,
    onPortChange: devices.onPortChange,
  };
  step('proxy');
  await docker.refresh();
  step('docker');
  // Java programs' agent: its jars installed and its control file written, in the background (it
  // reads and hashes a few MB). Nothing else waits for it; see agentStarting.
  const agentOptions = typeof options.javaAgent === 'object' ? options.javaAgent : undefined;
  const agentSettings = () => ({
    proxyPort: proxy.port,
    caPath: ca.certPath,
    caPem: ca.cert,
    startup: agentStartup,
  });
  let foundJars: AgentJars | undefined;
  const agentJars = (): AgentJars | undefined =>
    agentOptions ? agentOptions.jars : (foundJars ??= findAgentJars() ?? noAgentJars());
  /** Starts the agent's host, unless it's running or starting. Once started, it runs until quit. */
  const startJavaAgent = (): void => {
    if (javaAgent || agentStarting || !options.javaAgent) return;
    const jars = agentJars();
    if (!jars) {
      agentProblem = "This copy of Wirescry doesn't include its Java agent.";
      return;
    }
    agentProblem = undefined;
    agentStarting = JavaAgentHost.start(
      {
        dir: path.join(dataDir, JAVA_AGENT_DIR),
        jars,
        version: options.app?.version ?? '0.0.0',
        heartbeatMs: agentOptions?.heartbeatMs,
        ops: agentOptions?.ops,
      },
      agentSettings(),
    ).then(
      async (host) => {
        javaAgent = host;
        agentProblem = javaAgentPathProblem(host.stubPath, platform);
        // The port or the certificate may have changed while it started, and terminals now get it.
        // A quit while it started is done by stopJavaAgent, which waits for this.
        await refreshSetup();
        broadcast({ type: 'status', status: status() });
      },
      (error: unknown) => {
        console.error('[wirescry] java agent not set up:', error);
        agentProblem = `Wirescry couldn't set up its Java agent: ${(error as Error).message}`;
        agentStarting = undefined;
        broadcast({ type: 'status', status: status() });
      },
    );
  };
  // Also with the setting off, if it was ever on: terminals from then still carry the agent, and
  // without a heartbeat it would take Wirescry for gone and send them direct.
  if (
    agentStartup ||
    (agentFollowsSetting && existsSync(path.join(dataDir, JAVA_AGENT_DIR, 'control.properties')))
  ) {
    startJavaAgent();
  }
  /** The running host, started if need be: attached agents follow its control file. */
  const agentHost = async (): Promise<JavaAgentHost> => {
    startJavaAgent();
    await agentStarting;
    if (!javaAgent) throw new Error(agentProblem ?? "Wirescry's Java agent isn't set up.");
    return javaAgent;
  };
  /** Attaching to running programs, made when Setup first asks. */
  const javaAttacher = (): JavaAttach => {
    if (!options.javaAgent) throw new Error('Java setup is off.');
    if (javaAttach) return javaAttach;
    const jars = agentJars();
    if (!jars) throw new Error("This copy of Wirescry doesn't include its Java agent.");
    javaAttach = new JavaAttach({
      dir: path.join(dataDir, JAVA_AGENT_DIR),
      attachJar: jars.attach,
      version: options.app?.version ?? '0.0.0',
      host: agentHost,
      running: () => javaAgent,
      warningOk: () => settings.javaAttachWarningOk === true,
      saveWarningOk: async () => {
        const next = { ...settings, javaAttachWarningOk: true };
        await saveSettings(dataDir, next);
        settings = next;
      },
      changed: () => broadcast({ type: 'status', status: status() }),
      ...agentOptions?.attach,
    });
    return javaAttach;
  };
  // Rewritten whenever the port or certificate changes, so the one-line setup stays current.
  await refreshSetup();
  // Android devices over the user's ADB server. Started in the background: finding or starting
  // the server can take a few seconds, and nothing else waits for it.
  // A device an earlier run left set up has no internet until it's put back: Android setup stays
  // on for it even if the setting turns it off, so Setup can offer Restore.
  const androidOn =
    options.android === 'setting'
      ? settings.androidSetup !== false ||
        (await new CaptureRecords(path.join(dataDir, ANDROID_RECORDS_DIR)).list()).length > 0
      : options.android !== undefined && options.android !== false;
  const androidOptions = typeof options.android === 'object' ? options.android : {};
  android = androidOn
    ? new AndroidSetup({
        findAdb: () => findAdb({ setting: settings.adbPath }),
        // In the app, only devices left set up need a server started at launch; otherwise
        // Wirescry uses one that's running and starts one only when asked.
        startServerAtLaunch: options.android !== 'setting',
        log: (message) => console.log(`[wirescry] android: ${message}`),
        notify: options.notify,
        ...androidOptions,
        capture: {
          listeners,
          recordsDir: path.join(dataDir, ANDROID_RECORDS_DIR),
          certificate: () => ({ cert: ca.cert, spki: ca.spkiFingerprint }),
          trustFile: path.join(dataDir, ANDROID_TRUST_FILE),
          ...androidOptions.capture,
        },
        onStatusChange: () => broadcast({ type: 'status', status: status() }),
      })
    : undefined;
  void android?.start();
  step('android');

  /** Restarts the proxy, going back to the old port if the new one can't be used. */
  const restartProxy = async (port: number | undefined): Promise<void> => {
    const previousPort = proxy.port;
    await proxy.stop();
    try {
      proxy = await openProxy(port);
    } catch (error) {
      try {
        proxy = await openProxy(previousPort);
      } catch (again) {
        // Its old port was taken while it was closed (a certificate reset reopens on the same
        // port). A proxy on another port beats none: clients set to the old one need changing,
        // which the error and the status say.
        console.error(`[wirescry] proxy couldn't reopen port ${previousPort}:`, again);
        proxy = await openProxy(undefined);
        await proxy.refreshRules();
        await refreshSetup();
        broadcast({ type: 'status', status: status() });
        throw new Error(
          `Port ${previousPort} was taken while the proxy restarted, so it's on port ${proxy.port} now.`,
          { cause: again },
        );
      }
      await proxy.refreshRules();
      throw error;
    }
    // Plugins may have changed their rules while the new proxy was starting; reapply.
    await proxy.refreshRules();
    await refreshSetup();
  };

  // Commands that restart the proxy run one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const result = queue.then(task, task);
    queue = result.catch(() => undefined);
    return result;
  };

  /** Headers to decode a stored body with: an imported one is stored decoded already. */
  const decodingHeaders = (exchange: ExchangeDetail, side: BodySide): Header[] | undefined => {
    const headers = side === 'request' ? exchange.requestHeaders : exchange.responseHeaders;
    return exchange.importedFrom
      ? headers?.filter(([name]) => name.toLowerCase() !== 'content-encoding')
      : headers;
  };

  /** A stored body, decoded, up to `limit` bytes; null if there's none. */
  const readBody = async (
    exchange: ExchangeDetail,
    side: BodySide,
    limit?: number,
  ): Promise<BodyContent | null> => {
    const id = exchange.summary.id;
    const info = side === 'request' ? exchange.requestBody : exchange.responseBody;
    if (!info || !bodies.read(id, side)) return null;
    return toBodyContent(
      () => bodies.read(id, side) ?? Readable.from([]),
      info.size,
      decodingHeaders(exchange, side),
      limit,
    );
  };

  /** Text of Wirescry's own (an error, a reason) with anything that looks secret hidden. */
  const sweepText = (text: string): string => applySpans(text, redactBody(text, 'text/plain').spans);

  /** A body masked in the worker, its request body's values learned first for a response. */
  const maskJob = async (
    exchange: ExchangeDetail,
    side: BodySide,
    content: BodyContent,
    formatted?: string,
    /** For an agent (MCP): its own queue group, never dropped for the window's. */
    agent = false,
  ): Promise<MaskAnswer> => {
    const endsCutHere = (which: BodySide, read: BodyContent): boolean =>
      endsCut(which === 'request' ? exchange.requestBody : exchange.responseBody, read);
    let request: { bytes: Uint8Array; mediaType: string; cut: boolean } | undefined;
    if (side === 'response') {
      try {
        const body = await readBody(exchange, 'request');
        if (body && !body.decodeError) {
          request = {
            bytes: Buffer.from(body.base64, 'base64'),
            mediaType: body.contentType ?? '',
            // Cut by the same rule as when the request body itself is masked: half a character at its
            // end is left off, so the rest can be read and its values learned.
            cut: endsCutHere('request', body),
          };
        }
      } catch {
        // Its values just aren't learned.
      }
    }
    return masker.mask(agent ? `${AGENT_GROUP}${exchange.summary.id}` : exchange.summary.id, {
      own: maskPart(exchange),
      ...(request ? { request } : {}),
      body: {
        bytes: Buffer.from(content.base64, 'base64'),
        mediaType: content.contentType ?? '',
        cut: endsCutHere(side, content),
      },
      ...(formatted !== undefined ? { formatted } : {}),
    });
  };

  /**
   * A body as the window shows it while View › Hide Secrets is on. Fails closed: a body that can't
   * be checked comes back hidden, with no bytes.
   */
  const maskedBody = async (
    exchange: ExchangeDetail,
    side: BodySide,
    content: BodyContent,
    agent = false,
    /** Given the session's stamp, when the worker masked it (an agent's cache uses it). */
    stamped?: (stamp: string) => void,
  ): Promise<BodyContent> => {
    const [type, encoding] = redactHeaders([
      ['content-type', content.contentType ?? ''],
      ['content-encoding', content.encoding ?? ''],
    ]).headers;
    const { decodeError, ...rest } = content;
    const shown: BodyContent = {
      ...rest,
      ...(content.contentType !== undefined ? { contentType: type![1] } : {}),
      ...(content.encoding !== undefined ? { encoding: encoding![1] } : {}),
    };
    const hidden = (why: string): BodyContent => ({ ...shown, base64: '', masked: { hidden: why } });
    // Still compressed: it can't be read, so it can't be checked.
    if (decodeError) return hidden(`This body couldn’t be decoded, so it can’t be checked for secrets.`);
    let answer: MaskAnswer;
    try {
      answer = await maskJob(exchange, side, content, undefined, agent);
    } catch (error) {
      if (error instanceof Superseded) throw error;
      return hidden('Couldn’t check this body for secrets.');
    }
    if ('failed' in answer) return hidden(answer.failed);
    const { masked, full } = answer;
    stamped?.(answer.stamp);
    if ('hidden' in masked) return hidden(masked.hidden);
    return {
      ...shown,
      base64: Buffer.from(masked.bytes).toString('base64'),
      masked: {
        ...(masked.text !== undefined ? { text: masked.text } : {}),
        ranges: masked.ranges,
        ...(masked.binary ? { binary: true as const } : {}),
        ...(full ? { full: true as const } : {}),
      },
    };
  };

  /** WebSocket messages as the mask worker takes them. */
  const messageBytes = (messages: WebSocketMessages['messages']) =>
    messages.map((m) => {
      const bytes = Buffer.from(m.base64, 'base64');
      return { bytes, binary: m.isBinary, cut: messageCut(m, bytes.length) };
    });
  /**
   * The mask worker's group and stream key for a stream, the window's or an agent's: `ws:<id>`, or
   * `sse:<id>:<serial>` for an event stream's body.
   */
  const streamOf = (exchange: ExchangeDetail, asker: StreamAsker, fromStart: boolean, serial?: number) => {
    const id = exchange.summary.id;
    const prefix = asker.agent ? AGENT_GROUP : '';
    const key = serial === undefined ? `${prefix}ws:${id}` : `${prefix}sse:${id}:${serial}`;
    return { group: `${prefix}${id}`, stream: { key, fresh: fromStart } };
  };

  /** A page of WebSocket messages for the mask worker, as the window's job or an agent's. */
  const messagesJob = (
    exchange: ExchangeDetail,
    messages: WebSocketMessages['messages'],
    fromStart: boolean,
    asker: StreamAsker,
  ): Promise<MessagesAnswer> => {
    const { group, stream } = streamOf(exchange, asker, fromStart);
    return masker.maskMessages(group, {
      own: maskPart(exchange),
      stream,
      messages: messageBytes(messages),
      ...(!asker.agent && asker.learnedSince ? { learnedSince: asker.learnedSince } : {}),
    });
  };

  /** An event stream's items for the mask worker, as the window's job or an agent's. */
  const eventsJob = (
    exchange: ExchangeDetail,
    view: SseEventsView,
    items: SseItem[],
    fromStart: boolean,
    asker: StreamAsker,
  ): Promise<EventsAnswer> => {
    const { group, stream } = streamOf(exchange, asker, fromStart, view.serial);
    return masker.maskEvents(group, {
      own: maskPart(exchange),
      stream,
      items,
      ...(!asker.agent && asker.learnedSince ? { learnedSince: asker.learnedSince } : {}),
    });
  };

  /** A page of WebSocket messages taught to the worker and not masked: none of it is shown. */
  const learnMessagesJob = (
    exchange: ExchangeDetail,
    messages: WebSocketMessages['messages'],
    fromStart: boolean,
    asker: StreamAsker,
  ): Promise<LearnAnswer> => {
    const { group, stream } = streamOf(exchange, asker, fromStart);
    return masker.learnMessages(group, { own: maskPart(exchange), stream, messages: messageBytes(messages) });
  };

  /** As learnMessagesJob, for an event stream's items. */
  const learnEventsJob = (
    exchange: ExchangeDetail,
    view: SseEventsView,
    items: SseItem[],
    fromStart: boolean,
    asker: StreamAsker,
  ): Promise<LearnAnswer> => {
    const { group, stream } = streamOf(exchange, asker, fromStart, view.serial);
    return masker.learnEvents(group, { own: maskPart(exchange), stream, items });
  };

  /**
   * Every message kept, taught to the worker from the oldest, a page at a time, for the window: a
   * value any of them taught must be hidden in the ones shown. Taught, not masked: none of it is
   * shown. Whether all were (not if a job failed or the worker lost the stream partway, as when it
   * restarts).
   */
  const teachAllMessages = async (exchange: ExchangeDetail): Promise<boolean> => {
    const id = exchange.summary.id;
    for (let after = -1, fresh = true; ; fresh = false) {
      const kept = websockets.get(id, after, TAUGHT_PER_JOB).messages;
      if (kept.length === 0) return true;
      const taught = await learnMessagesJob(exchange, kept, fresh, { agent: false });
      if ('failed' in taught || (!fresh && taught.lost)) return false;
      after = kept.at(-1)!.index;
    }
  };

  /**
   * Every item kept of this body, read through to the end (eventsByIndex has usually just done so),
   * taught to the worker from the oldest, as teachAllMessages. False if the body was replaced.
   */
  const teachAllEvents = async (exchange: ExchangeDetail, view: SseEventsView): Promise<boolean> => {
    const id = exchange.summary.id;
    let kept = await sse.read(id, 0);
    while (kept?.more && kept.serial === view.serial) kept = await sse.read(id, 0);
    if (!kept || kept.serial !== view.serial) return false;
    for (let at = 0; at < kept.items.length; at += TAUGHT_PER_JOB) {
      const items = kept.items.slice(at, at + TAUGHT_PER_JOB);
      const taught = await learnEventsJob(exchange, view, items, at === 0, { agent: false });
      if ('failed' in taught || (at > 0 && taught.lost)) return false;
    }
    return true;
  };

  /**
   * A stream page's answer, run again after the whole stream is taught if the worker lost what its
   * earlier pages taught (it restarted, say): for the window, every item kept is taught first; an
   * agent's reader teaches it again itself (reader.ts), so StreamLost. Undefined if it can't be
   * shown: teaching it failed, a job threw, or the stream was lost again (not all taught, so none
   * shown). A masking job's failed answer is returned as it is: assembling it hides the page.
   */
  const withRelearn = async <A extends MessagesAnswer | EventsAnswer>(
    first: () => Promise<A>,
    again: () => Promise<A>,
    teachAll: () => Promise<boolean>,
    agent: boolean,
  ): Promise<A | undefined> => {
    try {
      let answer: A | undefined = await first();
      if (!('failed' in answer) && answer.lost) {
        if (agent) throw new StreamLost();
        answer = (await teachAll()) ? await again() : undefined;
        if (answer && !('failed' in answer) && answer.lost) answer = undefined;
      }
      return answer;
    } catch (error) {
      if (error instanceof Superseded || error instanceof StreamLost) throw error;
      return undefined;
    }
  };

  /**
   * A page of WebSocket messages as the window shows them while Hide Secrets is on, or as an agent
   * reads them. Fails closed. If the worker lost what the stream's earlier pages taught, the
   * window's are taught again: every message kept (withRelearn). (An empty page runs no job, so it
   * carries no `learned`: it shows nothing a value could be in.)
   */
  const maskedMessages = async (
    exchange: ExchangeDetail,
    page: WebSocketMessages,
    fresh: boolean,
    asker: StreamAsker,
  ): Promise<WebSocketMessages> => {
    if (page.messages.length === 0) return page;
    const run = (fromStart: boolean) => messagesJob(exchange, page.messages, fromStart, asker);
    const answer = await withRelearn(
      () => run(fresh),
      () => run(false),
      () => teachAllMessages(exchange),
      asker.agent,
    );
    return assembleMessages(page, answer);
  };

  /** A page of an event stream's items as the window shows them while Hide Secrets is on. Fails closed. */
  const maskedEvents = async (
    exchange: ExchangeDetail,
    view: SseEventsView,
    fresh: boolean,
    asker: StreamAsker,
  ): Promise<SseEventsView> => {
    // No items, no job, no `learned` (as maskedMessages).
    if (view.items.length === 0) return assembleEvents(view, undefined, sweepText);
    const run = (fromStart: boolean) => eventsJob(exchange, view, view.items, fromStart, asker);
    const answer = await withRelearn(
      () => run(fresh),
      () => run(false),
      () => teachAllEvents(exchange, view),
      asker.agent,
    );
    return assembleEvents(view, answer, sweepText);
  };

  /**
   * Messages shown in the window, masked again with what their stream knows now (the window learned
   * more since they were masked). If the worker lost the stream, every kept message is taught again
   * first, from the oldest kept to the newest, a page at a time: a value taught by any of them must
   * be hidden in the asked ones too. Lost again, or failed: each is hidden as not checked. Never an
   * agent's. (One taught only by a message no longer kept can't be: the window keeps what it shows
   * when an answer hides less.)
   */
  const maskedMessagesAgain = async (
    exchange: ExchangeDetail,
    page: WebSocketMessages,
    learnedSince: LearnedSince | undefined,
  ): Promise<WebSocketMessages> => {
    if (page.messages.length === 0) return page;
    const run = () => messagesJob(exchange, page.messages, false, { agent: false, learnedSince });
    const answer = await withRelearn(run, run, () => teachAllMessages(exchange), false);
    return assembleMessages(page, answer);
  };

  /** Items shown in the window, masked again: as maskedMessagesAgain, for an event stream. */
  const maskedEventsAgain = async (
    exchange: ExchangeDetail,
    view: SseEventsView,
    learnedSince: LearnedSince | undefined,
  ): Promise<SseEventsView> => {
    if (view.items.length === 0) return assembleEvents(view, undefined, sweepText);
    const run = () => eventsJob(exchange, view, view.items, false, { agent: false, learnedSince });
    const answer = await withRelearn(run, run, () => teachAllEvents(exchange, view), false);
    return assembleEvents(view, answer, sweepText);
  };

  /**
   * An event stream's items with these indices, read through to the end of what's kept (a dropped
   * cursor reads from the start, a few MB a look). Asked ones it no longer keeps are `gone`. A
   * replaced body answers with its new serial and no items: those indices are another body's.
   */
  const eventsByIndex = async (id: string, indices: number[]): Promise<SseEventsView | null> => {
    const wanted = new Set(indices);
    const found = new Map<number, SseItem>();
    let view = await sse.read(id, indices[0]! - 1);
    if (!view) return null;
    const first = view.serial;
    for (;;) {
      for (const item of view.items) if (wanted.has(item.index)) found.set(item.index, item);
      if (!view.more) break;
      const next: SseEventsView | null = await sse.read(id, indices[0]! - 1);
      if (!next || next.serial !== first) return next && { ...next, items: [] };
      view = next;
    }
    const { more: _more, ...rest } = view;
    void _more;
    const gone = indices.filter((i) => !found.has(i) && i <= view!.total);
    return {
      ...rest,
      items: indices.flatMap((i) => found.get(i) ?? []),
      ...(gone.length > 0 ? { gone } : {}),
    };
  };

  // ---------------------------------------------------------------- MCP server for AI agents

  /** What the MCP tools read: masked, through the mask worker as an agent's jobs (reader.ts). */
  const mcpReader = new Reader({
    summaries: () => store.list(),
    detail: (id) => store.get(id),
    maskFields: (fields, own) => masker.maskFields(`${AGENT_GROUP}fields`, { own, fields }),
    part: maskPart,
    body: async (exchange, side) => {
      const content = await readBody(exchange, side);
      if (!content) return null;
      let stamp: string | undefined;
      const shown = await maskedBody(exchange, side, content, true, (s) => (stamp = s));
      return { content: shown, ...(stamp !== undefined ? { stamp } : {}) };
    },
    stamp: () => masker.stamp(`${AGENT_GROUP}stamp`),
    bodySerial: (id, side) => bodies.state(id, side)?.serial,
    wsPage: (id, after, limit) => websockets.get(id, after, limit),
    maskMessages: (exchange, page, fresh) => maskedMessages(exchange, page, fresh, AGENT),
    teachMessages: async (exchange, page, fresh) => {
      if (page.messages.length > 0)
        checkTaught(await learnMessagesJob(exchange, page.messages, fresh, AGENT));
    },
    sseRead: (id, after) => sse.read(id, after),
    maskEvents: (exchange, view, fresh) => maskedEvents(exchange, view, fresh, AGENT),
    teachEvents: async (exchange, view, fresh) => {
      if (view.items.length > 0) checkTaught(await learnEventsJob(exchange, view, view.items, fresh, AGENT));
    },
    generation: () => masker.generation,
  });
  forgetAgentBodies = (id) => mcpReader.forget(id);
  const mcpActivity: McpActivity[] = [];
  let mcpProblem: string | undefined;
  const mcpServer = new McpHttpServer({
    reader: mcpReader,
    plugins: {
      list: () => pluginHost.tools(),
      call: (plugin, name, args, signal) => pluginHost.callTool(plugin, name, args, signal),
    },
    log: (line) => console.log(`[wirescry] ${line}`),
    onCall: (call) => {
      mcpActivity.unshift(call);
      mcpActivity.length = Math.min(mcpActivity.length, MAX_ACTIVITY);
      broadcast({ type: 'mcp', status: mcpStatus() });
    },
  });
  const mcpStatus = (): McpStatus => {
    const port = settings.mcp?.port ?? DEFAULT_MCP_PORT;
    return {
      enabled: settings.mcp?.enabled === true,
      port,
      url: `http://127.0.0.1:${port}${MCP_PATH}`,
      ...(settings.mcp ? { token: settings.mcp.token } : {}),
      listening: mcpServer.listening !== undefined,
      ...(mcpProblem ? { problem: mcpProblem } : {}),
      activity: [...mcpActivity],
    };
  };
  /** Starts or stops the listener to match the settings. Never throws: a problem is reported. */
  const applyMcp = async (): Promise<void> => {
    mcpProblem = undefined;
    tellMcpToken();
    const mcp = settings.mcp;
    if (!mcp?.enabled) {
      await mcpServer.stop();
      return;
    }
    try {
      await mcpServer.start(mcp.port, mcp.token);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      mcpProblem =
        code === 'EADDRINUSE'
          ? `Port ${mcp.port} is in use by another program. Choose another port.`
          : `Couldn’t listen on port ${mcp.port}: ${(error as Error).message}`;
    }
  };

  /** A body for a HAR file; an error reading it is noted rather than failing the export. */
  const harBody = async (
    exchange: ExchangeDetail,
    side: BodySide,
    notes: string[],
  ): Promise<BodyContent | null> => {
    if (bodies.isReceiving(exchange.summary.id, side)) {
      notes.push(`The ${side} body was still arriving, so it was left out.`);
      return null;
    }
    try {
      return await readBody(exchange, side, MAX_HAR_BODY_BYTES);
    } catch {
      notes.push(`The ${side} body couldn't be read, so it was left out.`);
      return null;
    }
  };

  const saveBody = async (file: string, exchangeId: string, side: BodySide): Promise<WrittenBody> => {
    const exchange = store.get(exchangeId);
    if (!exchange) throw new Error('That request is no longer in the list.');
    if (bodies.isReceiving(exchangeId, side)) throw new Error('That body is still arriving.');
    if (!bodies.read(exchangeId, side)) throw new Error('That request has no body to save.');
    if (file === '') return { size: 0, decoded: false }; // Only checking it can be saved.
    return writeBodyToFile(
      () => {
        const stream = bodies.read(exchangeId, side);
        // Cleared meanwhile: an empty file would look like a saved body.
        if (!stream) throw new Error('That request is no longer in the list.');
        return stream;
      },
      decodingHeaders(exchange, side),
      file,
    );
  };

  /** What an export's learning pass saw of an exchange, so writing it uses the same. */
  interface Seen {
    /** Bodies it had none of (none yet, still arriving, or unreadable): written without them. */
    left: { request: boolean; response: boolean };
    /** Its notes on them. */
    notes: string[];
    /** The last WebSocket message it saw; later ones aren't written. */
    lastMessage: number;
    /** The ladder's step it learned at, where writing starts. */
    step: number;
    /** Why it took a step, for the note. */
    why: string;
  }

  /** Exports running, stopped by `stop()`, which waits for them to finish. */
  const exportsRunning = new Set<AbortController>();
  const exportsFinishing = new Set<Promise<void>>();

  const exportHar = async (
    file: string,
    exchangeIds: string[],
    { redact = true, signal }: HarExportOptions = {},
  ): Promise<HarExportCounts> => {
    const stopper = new AbortController();
    const onAbort = (): void => stopper.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) stopper.abort();
    const checkStopped = (): void => {
      if (stopper.signal.aborted) throw new Error('The export was stopped.');
    };
    const redactor = redact ? new HarRedactor() : undefined;
    stopper.signal.addEventListener('abort', () => void redactor?.close(), { once: true });
    const { head, tail } = harFrame(options.app?.version ?? '0.0.0', { redacted: redact });
    // Written to a temporary file and renamed into place, so a failure never leaves half a file.
    const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    let out: Awaited<ReturnType<typeof open>> | undefined;
    // Small entries are gathered and written together.
    let pending: string[] = [];
    let pendingLength = 0;
    const flush = async (): Promise<void> => {
      if (pending.length === 0) return;
      const text = pending.join('');
      pending = [];
      pendingLength = 0;
      await out!.writeFile(text, 'utf8');
    };
    const write = async (text: string): Promise<void> => {
      pending.push(text);
      pendingLength += text.length;
      if (pendingLength >= 1024 * 1024) await flush();
    };
    let count = 0;
    const redaction: HarRedactionCounts = {
      values: 0,
      requests: 0,
      dropped: 0,
      notScanned: 0,
      leftOut: 0,
      full: false,
    };
    // Added just before the try, so its finally always takes them out again.
    exportsRunning.add(stopper);
    let finished!: () => void;
    const finishing = new Promise<void>((resolve) => (finished = resolve));
    exportsFinishing.add(finishing);
    try {
      out = await open(temp, 'wx', 0o600);
      // The exchanges as they are now: one cleared meanwhile is still written, as it was.
      const exchanges = [...new Set(exchangeIds)].flatMap((id) => {
        const exchange = store.get(id);
        return exchange ? [exchange] : [];
      });
      if (redactor) {
        // First, the values in every URL and header, so one seen in any of them is found in
        // every body.
        await redactor.collect(
          exchanges.map((detail) =>
            knownPart(harEntry({ detail, requestBody: null, responseBody: null, notes: [] })),
          ),
        );
      }
      /** A redacted entry's next try: without the response body (step 1), then without both (2). */
      const LAST_STEP = 2;
      const attempt = (item: HarExportItem, step: number, why: string): HarExportItem =>
        step === 0
          ? item
          : step === 1
            ? {
                ...item,
                responseBody: null,
                notes: [...(item.notes ?? []), `The response body ${why}, so it was left out.`],
              }
            : {
                ...item,
                requestBody: null,
                responseBody: null,
                notes: [...(item.notes ?? []), `The bodies ${why}, so they were left out.`],
              };
      /** A try's `why`, worded for one body (step 1) or both. */
      const wordedFor = (step: number, why: string): string =>
        step === 1 ? why : why.replace(/^was/, 'were');
      const newMeta = (): HarEntryMeta => ({
        cut: { request: false, response: false },
        base64Frames: [],
        cutFrames: [],
      });
      /**
       * An exchange as an export item. Given what learning saw of it, the same: a body it left out
       * stays out, with its note, and WebSocket messages stop at the last it saw, so nothing is
       * written that didn't teach first.
       */
      const itemOf = async (exchange: ExchangeDetail, seen?: Seen): Promise<HarExportItem> => {
        const id = exchange.summary.id;
        const notes = seen ? [...seen.notes] : [];
        const requestBody = seen?.left.request ? null : await harBody(exchange, 'request', notes);
        const responseBody = seen?.left.response ? null : await harBody(exchange, 'response', notes);
        let messages = exchange.summary.websocket
          ? websockets.get(id, -1, Number.MAX_SAFE_INTEGER)
          : undefined;
        if (messages && seen) {
          messages = { ...messages, messages: messages.messages.filter((m) => m.index <= seen.lastMessage) };
        }
        return { detail: exchange, requestBody, responseBody, messages, notes };
      };
      /**
       * Teaches the export what an exchange's bodies and messages name, before any entry is written:
       * with fewer bodies if it must, as writing would. Where it got to is where writing starts, so a
       * body that couldn't teach is left out, never written unchecked.
       */
      const learnAhead = async (exchange: ExchangeDetail): Promise<Seen> => {
        const item = await itemOf(exchange);
        const seen: Seen = {
          left: { request: item.requestBody === null, response: item.responseBody === null },
          notes: item.notes ?? [],
          lastMessage: item.messages?.messages.at(-1)?.index ?? -1,
          step: 0,
          why: 'was too large to write',
        };
        if (!item.requestBody && !item.responseBody && !item.messages?.messages.length) return seen;
        for (let step = 0; step <= LAST_STEP; step++) {
          checkStopped();
          seen.step = step;
          const meta = newMeta();
          let entry: Record<string, unknown>;
          try {
            entry = harEntry(attempt(item, step, wordedFor(step, seen.why)), meta);
          } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            seen.why = 'was too large to write';
            continue;
          }
          try {
            const learned = await redactor!.learn(entry, meta);
            if ('full' in learned) redaction.full ||= learned.full;
            return seen;
          } catch {
            // Stopped meanwhile: the next check (this loop's, or the caller's) ends the export.
            seen.why = "couldn't be redacted";
          }
        }
        // Not even without bodies: writing tries again, and fails the export if it still can't.
        return seen;
      };
      const seen = new Map<string, Seen>();
      if (redactor) {
        for (const exchange of exchanges) {
          checkStopped();
          seen.set(exchange.summary.id, await learnAhead(exchange));
        }
      }
      await write(head);
      for (const exchange of exchanges) {
        checkStopped();
        const ahead = seen.get(exchange.summary.id);
        const item = await itemOf(exchange, ahead);
        // Two very large bodies can make an entry longer than a string can be: then leave out
        // the response body, and if need be the request body too. Redacting does the same
        // when an entry can't be redacted.
        let text: string | undefined;
        let why = ahead?.why ?? 'was too large to write';
        const last = LAST_STEP;
        // The worker gets one more try at an entry without bodies before the export fails.
        let lastRetried = false;
        for (let step = ahead?.step ?? 0; step <= last; step++) {
          const tried = attempt(item, step, wordedFor(step, why));
          if (!redactor) {
            try {
              text = JSON.stringify(harEntry(tried));
              break;
            } catch (error) {
              if (!(error instanceof RangeError) || step === last) throw error;
              continue;
            }
          }
          checkStopped();
          const meta = newMeta();
          let entry: Record<string, unknown>;
          try {
            entry = harEntry(tried, meta);
          } catch (error) {
            if (!(error instanceof RangeError) || step === last) throw error;
            why = 'was too large to write';
            continue;
          }
          let outcome: RedactOutcome;
          try {
            // Every entry was learned first: nothing more to give later ones.
            outcome = await redactor.redact(entry, meta, undefined, false);
          } catch (error) {
            checkStopped();
            // Even without its bodies, the worker can't redact it: something is wrong with
            // redaction itself, so stop rather than leave out every request.
            if (step === last && !lastRetried) {
              lastRetried = true;
              step -= 1;
              continue;
            }
            if (step === last)
              throw new Error(`Couldn't redact the requests: ${(error as Error).message}`, { cause: error });
            why = "couldn't be redacted";
            continue;
          }
          if ('tooLarge' in outcome) {
            if (step === last) break;
            why = 'was too large to write';
            continue;
          }
          if ('dropped' in outcome) break;
          text = outcome.text;
          redaction.values += outcome.values;
          if (outcome.values > 0) redaction.requests += 1;
          redaction.notScanned += outcome.notScanned;
          // Bodies the ladder took out count as left out too.
          const removed =
            step === 0
              ? 0
              : step === 1
                ? Number(item.responseBody !== null)
                : Number(item.requestBody !== null && (exchange.requestBody?.size ?? 0) > 0) +
                  Number(item.responseBody !== null);
          redaction.leftOut += outcome.leftOut + removed;
          redaction.full ||= outcome.full;
          break;
        }
        if (text === undefined) {
          // Only when redacting: the entry couldn't be redacted, so it's left out.
          redaction.dropped += 1;
          continue;
        }
        await write((count > 0 ? ',\n' : '') + text);
        count += 1;
      }
      checkStopped();
      if (count === 0) {
        throw new Error(
          redaction.dropped > 0
            ? 'None of these requests could be redacted.'
            : 'None of those requests are in the list any more.',
        );
      }
      await write(tail);
      await flush();
      await out.close();
      // Stopped while finishing: the caller may have gone, so nothing goes in place.
      checkStopped();
      await rename(temp, file);
    } catch (error) {
      await out?.close().catch(() => undefined);
      await rm(temp, { force: true });
      // Stopping fails whatever was waiting on the worker: say why.
      if (stopper.signal.aborted) throw new Error('The export was stopped.', { cause: error });
      throw error;
    } finally {
      exportsRunning.delete(stopper);
      signal?.removeEventListener('abort', onAbort);
      await redactor?.close();
      exportsFinishing.delete(finishing);
      finished();
    }
    return redactor ? { count, redaction } : { count };
  };

  // Bumped by Clear, so an import that's running stops adding to the list.
  let clears = 0;
  // A body being stored by an import; Clear waits for it before emptying the body folder.
  let importWrite: Promise<unknown> = Promise.resolve();

  const importHar = async (file: string, name?: string): Promise<HarImportCounts> => {
    const startedAt = clears;
    if ((await stat(file)).size > MAX_HAR_IMPORT_BYTES) {
      throw new Error(`That file is larger than ${MAX_HAR_IMPORT_BYTES / 1024 / 1024} MB.`);
    }
    const parsed = await parseHar(await readFile(file, 'utf8'), STORE_LIMIT);
    // A name to show, without folders or control characters.
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    const importedFrom = (path.basename(name ?? file).replace(/[\x00-\x1f\x7f]/g, '') || 'HAR file').slice(
      0,
      200,
    );
    const cleared = (): boolean => clears !== startedAt;
    const removed = Math.max(0, store.size + parsed.exchanges.length - STORE_LIMIT);
    let imported = 0;
    for (const item of parsed.exchanges) {
      if (cleared()) break;
      const id = `har-${randomUUID()}`;
      const put = async (side: BodySide, body: Buffer | undefined) => {
        if (!body || cleared()) return undefined;
        const stored = bodies.put(id, side, body);
        importWrite = stored.catch(() => undefined);
        return stored;
      };
      const requestBody = await put('request', item.requestBody);
      const responseBody = await put('response', item.responseBody);
      if (cleared()) break;
      // Past the store's limits (64 MB, 250,000 messages), the oldest messages across all
      // connections are dropped, earlier ones in this file included; the count stays the full total.
      for (const message of item.messages ?? []) websockets.add(id, message);
      const summary: ExchangeSummary = {
        ...item.summary,
        id,
        imported: true,
        ...(item.summary.websocket ? { messageCount: websockets.count(id) } : {}),
      };
      const detail: ExchangeDetail = {
        summary,
        requestHeaders: item.requestHeaders,
        ...(item.responseHeaders ? { responseHeaders: item.responseHeaders } : {}),
        ...(item.requestTrailers ? { requestTrailers: item.requestTrailers } : {}),
        ...(item.responseTrailers ? { responseTrailers: item.responseTrailers } : {}),
        timing: item.timing,
        ...(requestBody
          ? {
              requestBody: {
                size: requestBody.size,
                stored: requestBody.stored,
                ...(item.requestCut ? { cut: true } : {}),
              },
            }
          : {}),
        ...(responseBody
          ? {
              responseBody: {
                size: responseBody.size,
                stored: responseBody.stored,
                ...(item.responseCut ? { cut: true } : {}),
              },
            }
          : {}),
        importedFrom,
      };
      // Oldest first, as `removed` above counts: the file's own entries are never the ones dropped.
      store.upsert(detail, { keepLive: false });
      updates.change(summary);
      noteCompleted(summary);
      imported += 1;
    }
    if (cleared()) throw new Error('The import stopped because the list was cleared.');
    return {
      imported,
      skipped: parsed.skipped,
      problems: parsed.problems,
      removed,
      redacted: parsed.redacted === true,
    };
  };

  // Searches running, so Clear, stop or their window closing can stop them; and those each window
  // named, so it can cancel one it has replaced (its oldest goes past MAX_NAMED_SEARCHES). Names
  // are per window: one window can't cancel another's search.
  const searches = new Map<AbortController, Promise<unknown>>();
  const namedByWindow = new WeakMap<AbortSignal, Map<string, AbortController>>();
  // Windows with searches, while they're open: for searchListeners(), in tests.
  const openWindows = new Set<AbortSignal>();
  const namesOf = (context: CommandContext): Map<string, AbortController> => {
    let names = namedByWindow.get(context.signal);
    if (!names) {
      namedByWindow.set(context.signal, (names = new Map()));
      openWindows.add(context.signal);
      context.signal.addEventListener('abort', () => openWindows.delete(context.signal), { once: true });
    }
    return names;
  };
  const stopSearches = (reason: StopReason): void => {
    for (const search of searches.keys()) search.abort(new SearchStopped(reason));
  };

  // Body search reads stored bodies piece by piece, decoded as the body view decodes them. A
  // body that can't be read (removed meanwhile, or a file error) counts as gone.
  // A body still arriving is searched as far as it has arrived.
  const bodyAccess: BodyAccess = {
    source: (exchange, side) => {
      const id = exchange.summary.id;
      const state = bodies.state(id, side);
      if (!state) return undefined;
      return {
        read: (start, max) => bodies.readRange(id, side, start, max).catch(() => undefined),
        encoding: headerValue(decodingHeaders(exchange, side), 'content-encoding'),
        serial: state.serial,
        state,
      };
    },
  };
  // An arriving body whose search had to wait for its throttle: told about again when it may be
  // searched, so a last part that came meanwhile is found.
  const nudge = (id: string, at: number): void => nudges.schedule(id, at);

  const handleCommand = async (command: ClientCommand, context: CommandContext): Promise<unknown> => {
    switch (command.command) {
      case 'launchBrowser': {
        const browser = browsers.find((b) => b.id === command.browserId);
        if (!browser) throw new Error(`Browser not found: ${command.browserId}`);
        if (browser.kind === 'firefox') {
          await launchFirefox(browser, {
            profileDir: firefoxProfile,
            proxyPort: proxy.port,
            spkiFingerprint: ca.spkiFingerprint,
          });
        } else {
          await launchChromium(browser, { proxyPort: proxy.port, spkiFingerprint: ca.spkiFingerprint });
        }
        return undefined;
      }
      case 'launchTerminal': {
        const terminal = terminals.find((t) => t.id === command.terminalId);
        if (!terminal) throw new Error(`Terminal not found: ${command.terminalId}`);
        // Docker may have been installed or started since; the new terminal should know.
        if (await docker.refresh()) {
          await refreshSetup();
          broadcast({ type: 'status', status: status() });
        }
        await launchTerminal(terminal, currentTerminalEnv(), {
          scriptDir: path.join(dataDir, 'terminal'),
          proxyAddress: `127.0.0.1:${proxy.port}`,
        });
        return undefined;
      }
      case 'composeSend':
        return composer.send(command.request);
      case 'composeCancel':
        return composer.cancel(String(command.exchangeId));
      case 'rescanBrowsers':
        browsers = await detectBrowsers();
        if (await docker.refresh()) await refreshSetup();
        broadcast({ type: 'status', status: status() });
        return status().browsers;
      case 'clear':
        if (command.ids) {
          // Just these: the UI clears what it showed, and keeps what arrived since.
          if (!Array.isArray(command.ids)) throw new Error('ids must be a list');
          for (const id of command.ids) {
            if (typeof id === 'string' && store.delete(id)) forget(id);
          }
          return undefined;
        }
        clears += 1;
        // First: a search reading what's about to go stops (on Windows, before its files are removed).
        stopSearches('cleared');
        bodyMemo.clear();
        nudges.clear();
        updates.reset();
        store.clear();
        // The session's values go with its traffic, and what agents were shown masked with them.
        masker.reset();
        mcpReader.forget();
        windowKnown.clear();
        completed.clear();
        for (const timer of completionTimers.values()) clearTimeout(timer);
        completionTimers.clear();
        websockets.clear();
        sse.clear();
        // Told now, in the same turn as the store and the window's values: a push or page of the
        // new, empty set must never reach the window while it still shows the old rows.
        broadcast({ type: 'cleared' });
        await importWrite;
        await bodies.clear();
        // What refused the certificate belongs with the traffic that's gone.
        if (refusals.of(COMPUTER)) {
          clearRefusals();
          broadcast({ type: 'status', status: status() });
        }
        return undefined;
      case 'clearRefused': {
        const seen = command.seen;
        // Started over since the window saw them: those are gone already.
        if (!refusals.of(COMPUTER) || (seen && seen.epoch !== refusalsEpoch)) return undefined;
        if (seen) {
          refusals.subtract(COMPUTER, seen);
          refusalsEpoch += 1;
        } else clearRefusals();
        broadcast({ type: 'status', status: status() });
        return undefined;
      }
      case 'setPaused':
        paused = command.paused;
        broadcast({ type: 'paused', paused });
        return undefined;
      case 'androidRefresh':
        if (!android) throw new Error('Android setup is off.');
        await android.refresh();
        return undefined;
      case 'androidCapture':
        if (!android) throw new Error('Android setup is off.');
        return android.captureDevice(
          String(command.deviceId),
          typeof command.replaceProxy === 'string' ? command.replaceProxy : undefined,
          command.confirmWireless === true,
        );
      case 'androidResume':
        if (!android) throw new Error('Android setup is off.');
        await android.resumeDevice(String(command.deviceId));
        return undefined;
      case 'androidStop':
        if (!android) throw new Error('Android setup is off.');
        await android.stopDevice(String(command.deviceId));
        return undefined;
      case 'androidClearProxy':
        if (!android) throw new Error('Android setup is off.');
        await android.clearProxy(String(command.deviceId));
        return undefined;
      case 'androidSendCertificate':
        if (!android) throw new Error('Android setup is off.');
        return android.sendCertificate(String(command.deviceId));
      case 'androidCheckCertificate':
        if (!android) throw new Error('Android setup is off.');
        return android.checkCertificate(String(command.deviceId));
      case 'androidShowCertificates':
        if (!android) throw new Error('Android setup is off.');
        await android.showInstalledCertificates(String(command.deviceId));
        return undefined;
      case 'androidAddToSystemStore':
        if (!android) throw new Error('Android setup is off.');
        await android.addToSystemStore(String(command.deviceId));
        return undefined;
      case 'androidRemoveFromSystemStore':
        if (!android) throw new Error('Android setup is off.');
        await android.removeFromSystemStore(String(command.deviceId));
        return undefined;
      case 'androidForget':
        if (!android) throw new Error('Android setup is off.');
        await android.forgetDevice(String(command.deviceId));
        return undefined;
      case 'androidSetLocalAccess':
        if (!android) throw new Error('Android setup is off.');
        android.setLocalAccess(String(command.deviceId), command.allowed === true);
        return undefined;
      case 'setJavaAgentStartup': {
        if (!options.javaAgent) throw new Error('Java setup is off.');
        const enabled = command.enabled === true;
        const next = { ...settings, javaAgentStartup: enabled ? true : undefined };
        await saveSettings(dataDir, next);
        settings = next;
        agentStartup = enabled;
        // Once running, the host stays until quit: turned off, it tells agents so.
        if (agentStartup) startJavaAgent();
        await refreshSetup();
        broadcast({ type: 'status', status: status() });
        return undefined;
      }
      case 'javaRefresh':
        return javaAttacher().refresh();
      case 'javaAttach':
        return javaAttacher().attach(Number(command.pid), command.confirmWarning === true);
      case 'javaDetach':
        await javaAttacher().detach(Number(command.pid));
        return undefined;
      case 'setDockerSetup': {
        docker.setActive(command.enabled === true);
        settings = { ...settings, dockerSetup: command.enabled === true ? undefined : false };
        await saveSettings(dataDir, settings);
        // New terminals get DOCKER_HOST only while it's on.
        await refreshSetup();
        broadcast({ type: 'status', status: status() });
        return undefined;
      }
      case 'setProxyPort':
        return exclusive(async () => {
          if (command.port !== null && !isValidPort(command.port)) {
            throw new Error('Choose a port from 1024 to 65535.');
          }
          const port = command.port ?? undefined;
          if (port === undefined || port !== proxy.port) {
            try {
              await restartProxy(port);
            } catch (error) {
              const code = (error as NodeJS.ErrnoException).code;
              throw new Error(
                code === 'EADDRINUSE'
                  ? `Port ${port} is already in use.`
                  : // Windows: another user's program has it, or the system reserved it (Hyper-V, WSL).
                    code === 'EACCES'
                    ? `Port ${port} is already in use, or reserved by the system.`
                    : (error as Error).message,
                { cause: error },
              );
            }
          }
          settings = { ...settings, proxyPort: port };
          await saveSettings(dataDir, settings);
          broadcast({ type: 'status', status: status() });
          return undefined;
        });
      case 'getMcp':
        return mcpStatus();
      case 'setMcp':
        return exclusive(async () => {
          const current = settings.mcp;
          if (command.port !== undefined && !isValidPort(command.port)) {
            throw new Error('The port must be a whole number from 1024 to 65535.');
          }
          if (command.enabled !== undefined && typeof command.enabled !== 'boolean') {
            throw new Error('enabled must be true or false');
          }
          const next = {
            enabled: command.enabled ?? current?.enabled ?? false,
            port: command.port ?? current?.port ?? DEFAULT_MCP_PORT,
            // Made the first time it's turned on, or when asked for anew.
            token: command.resetToken === true || !current ? newMcpToken() : current.token,
          };
          settings = { ...settings, mcp: next };
          try {
            await saveSettings(dataDir, settings);
          } finally {
            // Even if it couldn't be saved: the listener matches what the window is told.
            await applyMcp();
          }
          const result = mcpStatus();
          broadcast({ type: 'mcp', status: result });
          return result;
        });
      case 'resetCertificate':
        return exclusive(async () => {
          ca = await resetCA(dataDir);
          terminalConfig = await writeTerminalConfig(dataDir, ca.cert);
          // The old Firefox profile trusts the old CA; start it over.
          await deleteFirefoxProfile(firefoxProfile);
          firefoxTrusted = false;
          try {
            await restartProxy(proxy.port);
          } finally {
            // Even if the main proxy had to move: device listeners must not keep the old CA.
            await devices.restartAll();
            android?.certificateChanged();
            // Refusals were of the old certificate, which the proxy served until just now.
            clearRefusals();
          }
          broadcast({ type: 'status', status: status() });
          return undefined;
        });
      case 'matchExchanges': {
        if (typeof command.query !== 'string') throw new Error('query must be text');
        const ids = command.ids;
        if (ids !== undefined && (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')))
          throw new Error('ids must be a list of ids');
        // The UI sends at most a few thousand, and asks about all of them by leaving ids out.
        if (ids && ids.length > 10_000) throw new Error('Too many ids');
        const { searchId } = command;
        if (searchId !== undefined) checkSearchId(searchId);
        const search = new AbortController();
        const onClose = (): void => search.abort(new SearchStopped('closed'));
        context.signal.addEventListener('abort', onClose, { once: true });
        const names = namesOf(context);
        if (searchId !== undefined) {
          // The same name again replaces the earlier search.
          names.get(searchId)?.abort(new SearchStopped('canceled'));
          names.delete(searchId);
          names.set(searchId, search);
          if (names.size > MAX_NAMED_SEARCHES) {
            const [oldest, controller] = names.entries().next().value!;
            controller.abort(new SearchStopped('canceled'));
            names.delete(oldest);
          }
        }
        // Progress only for a whole search with body terms, which can take a while, to the
        // window that asked.
        const progress =
          searchId !== undefined && ids === undefined && compileQuery(command.query).needsBody
            ? (done: number, total: number): void =>
                context.notify({ type: 'matchProgress', searchId, done, total })
            : undefined;
        const partial = new Set<string>();
        const running = matchExchanges(store, command.query, ids, {
          signal: search.signal,
          bodies: bodyAccess,
          memo: bodyMemo,
          nudge,
          partial,
          ...(progress ? { onProgress: progress } : {}),
        });
        searches.set(
          search,
          running.catch(() => undefined),
        );
        try {
          const matched = await running;
          return partial.size > 0 ? { ids: matched, partial: [...partial] } : { ids: matched };
        } catch (error) {
          if (!(error instanceof SearchStopped)) throw error;
          // Only the window that replaced it sees this, and doesn't show it.
          if (error.reason === 'canceled') throw new Error('Canceled', { cause: error });
          // Cleared, closed or stopping: nothing to answer about.
          return { ids: [] };
        } finally {
          searches.delete(search);
          context.signal.removeEventListener('abort', onClose);
          if (searchId !== undefined && names.get(searchId) === search) names.delete(searchId);
        }
      }
      case 'cancelMatch': {
        checkSearchId(command.searchId);
        const names = namesOf(context);
        names.get(command.searchId)?.abort(new SearchStopped('canceled'));
        names.delete(command.searchId);
        return undefined;
      }
      case 'getExchange': {
        const exchange: ExchangeDetail | undefined = store.get(command.exchangeId);
        if (!exchange) throw new Error('Exchange not found');
        // What it teaches goes to the window first, with any summaries waiting.
        if (windowKnown.watching) {
          windowKnown.collect(exchange);
          updates.flush();
        }
        return exchange;
      }
      case 'watchKnownValues': {
        if (typeof command.on !== 'boolean') throw new Error('on must be true or false');
        const epoch = windowKnown.watch(command.on);
        return epoch === undefined ? {} : { epoch };
      }
      case 'getKnownValues': {
        if (command.epoch !== undefined && typeof command.epoch !== 'string') {
          throw new Error('epoch must be a string');
        }
        if (!Number.isSafeInteger(command.after) || command.after < 0) {
          throw new Error('after must be a whole number, 0 or more');
        }
        const page: KnownPage = await windowKnown.page(command.epoch, command.after);
        return page;
      }
      case 'getBody': {
        const exchange = store.get(command.exchangeId);
        if (!exchange) throw new Error('Exchange not found');
        const content: BodyContent | null = await readBody(exchange, command.side);
        if (command.mask !== true || !content) return content;
        return maskedBody(exchange, command.side, content);
      }
      case 'getBodyRange': {
        if (command.side !== 'request' && command.side !== 'response') {
          throw new Error('side must be request or response');
        }
        const exchange = store.get(command.exchangeId);
        if (!exchange) throw new Error('Exchange not found');
        const range = await bodies.readRange(
          command.exchangeId,
          command.side,
          command.offset,
          command.maxBytes,
        );
        if (!range) return null;
        const { bytes, ...rest } = range;
        const content: BodyRangeContent = {
          ...rest,
          // Bodies imported from HAR files are stored decoded.
          decoded: exchange.importedFrom !== undefined,
          base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('base64'),
        };
        return content;
      }
      case 'plugin': {
        return pluginHost.call(command.plugin, command.name, command.args);
      }
      case 'getSseEvents': {
        const exchange = store.get(command.exchangeId);
        if (!exchange) throw new Error('Exchange not found');
        const learnedSince = checkLearnedSince(command);
        if (command.indices !== undefined) {
          const indices = checkIndices(command);
          const view = await eventsByIndex(command.exchangeId, indices);
          if (!view) return null;
          return maskedEventsAgain(exchange, view, learnedSince);
        }
        const after = command.after;
        if (after === undefined || !Number.isSafeInteger(after) || after < 0) {
          throw new Error('after must be a whole number, 0 or more');
        }
        const view = await sse.read(command.exchangeId, after);
        if (command.mask !== true || !view) return view;
        // Read from the start: the stream's learned values start afresh too.
        return maskedEvents(exchange, view, after === 0, { agent: false, learnedSince });
      }
      case 'getWebSocketMessages': {
        const exchange = store.get(command.exchangeId);
        if (!exchange) throw new Error('Exchange not found');
        const learnedSince = checkLearnedSince(command);
        if (command.indices !== undefined) {
          const indices = checkIndices(command);
          // One below `dropped` is gone for good: messages go only from the start.
          return maskedMessagesAgain(exchange, websockets.pick(command.exchangeId, indices), learnedSince);
        }
        const result: WebSocketMessages = websockets.get(command.exchangeId, command.after);
        if (command.mask !== true) return result;
        const fresh = command.after === undefined || command.after < 0;
        return maskedMessages(exchange, result, fresh, { agent: false, learnedSince });
      }
      case 'formatBody': {
        const { exchangeId, side } = command;
        const exchange = store.get(exchangeId);
        if (!exchange) throw new Error('Exchange not found');
        const info = side === 'request' ? exchange.requestBody : exchange.responseBody;
        const headers = side === 'request' ? exchange.requestHeaders : exchange.responseHeaders;
        const result = (r: FormattedBody): FormattedBody => r;
        const type = exchangeType({
          contentType: headerValue(headers, 'content-type')?.split(';')[0]?.trim().toLowerCase(),
          path: side === 'response' ? exchange.summary.path : '',
        });
        if (type !== 'html' && type !== 'xml' && type !== 'js' && type !== 'css') {
          return result({ ok: false, reason: 'only HTML, XML, JavaScript and CSS are formatted' });
        }
        if (!info || !bodies.read(exchangeId, side)) return result({ ok: false, reason: 'no body' });
        const content = (await readBody(exchange, side, MAX_FORMAT_INPUT))!;
        if (content.truncated) return result({ ok: false, reason: 'too large to format (over 2 MB)' });
        // Still compressed: it can't be checked for secrets, so it isn't formatted to be shown.
        if (command.mask === true && content.decodeError) {
          return result({ ok: false, reason: 'it couldn’t be decoded, so it can’t be checked for secrets' });
        }
        const text = Buffer.from(content.base64, 'base64').toString('utf8');
        let formatted: string;
        try {
          formatted = await formatter.format(type, text);
        } catch (error) {
          const reason = (error as Error).message;
          // A formatter's message could quote the body.
          return result({ ok: false, reason: command.mask === true ? sweepText(reason) : reason });
        }
        if (command.mask !== true)
          return result({ ok: true, language: type satisfies FormatLanguage, text: formatted });
        const answer = await maskJob(exchange, side, content, formatted);
        if ('failed' in answer) return result({ ok: false, reason: answer.failed });
        if (typeof answer.formatted !== 'string') {
          return result({ ok: false, reason: 'some secrets in it couldn’t be found again once formatted' });
        }
        return result({ ok: true, language: type satisfies FormatLanguage, text: answer.formatted });
      }
      default:
        throw new Error('Unknown command');
    }
  };

  const api = await startApiServer({
    token: options.token,
    allowedOrigins: options.allowedOrigins,
    handlers: {
      hello: () => ({ type: 'hello', status: status(), exchanges: store.list(), paused }),
      command: handleCommand,
      connections: (count) => {
        clearTimeout(knownIdle);
        knownIdle = undefined;
        if (count > 0 || stopping) return;
        // A window that went without saying (closed, crashed) doesn't keep the proxy collecting.
        knownIdle = setTimeout(() => windowKnown.watch(false), knownIdleMs);
        knownIdle.unref?.();
      },
    },
  });
  // Wirescry's own ports, never a call's server. Plugins start below, once all of them are open.
  ownPorts = () => [proxy.port, api.port, ...listeners.list().map((l) => l.port)];
  broadcast = api.broadcast;
  step('API');
  // Off unless the user turned it on; a port in use is reported in Setup, not fatal. In turn with
  // setMcp, which the window can send as soon as the API is up.
  await exclusive(applyMcp);
  if (settings.mcp?.enabled) step('MCP server');

  await pluginHost.startAll();
  step('plugins');

  return {
    apiPort: api.port,
    get proxyPort() {
      return proxy.port;
    },
    caCertPath: ca.certPath,
    pluginStatuses: () => pluginHost.statuses(),
    exportHar,
    saveBody,
    importHar,
    searchesRunning: () => searches.size,
    bodyMemoSize: () => bodyMemo.size,
    agentBodiesKept: () => mcpReader.bodiesKept,
    // Each open window has one listener of its own (for openWindows); the rest are searches'.
    searchListeners: () =>
      [...openWindows].reduce((sum, signal) => sum + getEventListeners(signal, 'abort').length - 1, 0),
    listeners,
    async stopAndroid(timeoutMs = ANDROID_STOP_TIMEOUT_MS) {
      await android?.stopAll(timeoutMs);
    },
    async stop() {
      stopping = true;
      // Searches first, and waited for, so none is reading when the body store closes below.
      stopSearches('stopped');
      // Exports stop too: they'd be writing from a closing store.
      for (const running of exportsRunning) running.abort();
      // And their temporary files are gone before the process is.
      await Promise.all(exportsFinishing);
      await Promise.all(searches.values());
      // After the searches: one finishing could have asked for a nudge.
      nudges.stop();
      // First, and quickly, side by side: put capturing devices back before their listeners go (a
      // device left pointing at a closed port has no internet), well inside the time the app gives
      // the backend to stop; any it can't reach keep their records, and are offered Restore next
      // time. And tell Java agents to stop sending to the proxy before it closes; they read it
      // within a second, so a request or two may still be refused (Java 8 agents that miss it
      // stop when the heartbeat does).
      javaAttach?.stop();
      await Promise.all([android?.stopAll(ANDROID_STOP_TIMEOUT_MS), stopJavaAgent()]);
      android?.stop();
      composer.close();
      clearRefusals();
      for (const timer of completionTimers.values()) clearTimeout(timer);
      completionTimers.clear();
      await pluginHost.stopAll();
      updates.reset();
      clearTimeout(knownIdle);
      windowKnown.stop();
      await Promise.all([
        api.stop(),
        proxy.stop(),
        devices.stopAll(),
        formatter.close(),
        masker.close(),
        mcpServer.stop(),
        docker.stop(),
      ]);
      await bodies.close();
    },
  };
}
