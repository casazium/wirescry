import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { createRequire } from 'node:module';
import { expect } from 'vitest';
import { startBackend, type BackendOptions, type RunningBackend } from '../src/backend/backend';
import type { Mockttp } from 'mockttp';
import WebSocket from 'ws';
import {
  API_PROTOCOL,
  TOKEN_PROTOCOL_PREFIX,
  type ClientCommand,
  type ExchangeSummary,
  type ServerMessage,
} from '../src/shared/api';

export const TOKEN = 'test-token-0123456789';
export const UI_ORIGIN = 'http://localhost:5173';

/** Sends one HTTPS request through an HTTP proxy using CONNECT, trusting only `ca`. */
export function requestViaProxy(
  proxyPort: number,
  url: string,
  ca: string,
  options: { method?: string; body?: string | Buffer; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const connect = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${target.port}`,
    });
    connect.once('connect', (res, socket) => {
      if (res.statusCode !== 200) return reject(new Error(`CONNECT failed: ${res.statusCode}`));
      const req = https.request(
        {
          host: target.hostname,
          path: target.pathname + target.search,
          method: options.method ?? 'GET',
          headers: options.headers,
          ca,
          servername: target.hostname,
          // Run TLS over the CONNECT tunnel.
          createConnection: () => tls.connect({ socket, servername: target.hostname, ca }),
        },
        (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => (body += chunk));
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
        },
      );
      req.once('error', reject);
      req.end(options.body);
    });
    connect.once('error', reject);
    connect.end();
  });
}

export function connectApi(
  port: number,
  opts: { token?: string; origin?: string; host?: string } = {},
): WebSocket {
  const protocols = [API_PROTOCOL];
  if (opts.token !== undefined) protocols.push(`${TOKEN_PROTOCOL_PREFIX}${opts.token}`);
  return new WebSocket(`ws://127.0.0.1:${port}/`, protocols, {
    headers: {
      ...(opts.origin ? { Origin: opts.origin } : {}),
      ...(opts.host ? { Host: opts.host } : {}),
    },
  });
}

/**
 * Every copy of every exchange sent so far, oldest first: those the backend had when the client
 * connected (in its hello), then each update. Without the hello's, an exchange that finished before
 * the client connected was missed: on a slow Windows runner, its last update had already gone.
 */
export function exchangesIn(messages: ServerMessage[]): ExchangeSummary[] {
  return messages.flatMap((m) => (m.type === 'hello' || m.type === 'exchanges' ? m.exchanges : []));
}

/**
 * The newest copy of a matching exchange. The backend sends an exchange again each time it
 * changes, in batches, so the first copy can predate its status, failure or duration.
 */
export function latestExchange(
  messages: ServerMessage[],
  match: (exchange: ExchangeSummary) => boolean,
): ExchangeSummary | undefined {
  return exchangesIn(messages).findLast(match);
}

export type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

/** Opens an authorized API connection that can send commands and collects pushed messages. */
export async function apiClient(port: number) {
  const ws = connectApi(port, { token: TOKEN, origin: UI_ORIGIN });
  const messages: ServerMessage[] = [];
  const waiting = new Map<number, (m: Extract<ServerMessage, { type: 'result' }>) => void>();
  // The server's first message (its status) can arrive after 'open'. Callers read
  // messages[0] straight away, so wait for it; returning on 'open' made that a race.
  let gotFirst: () => void = () => {};
  const first = new Promise<void>((resolve) => (gotFirst = resolve));
  ws.on('message', (data) => {
    const message = JSON.parse(data.toString()) as ServerMessage;
    if (message.type === 'result') waiting.get(message.id)?.(message);
    else {
      messages.push(message);
      gotFirst();
    }
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  await first;
  let nextId = 1;
  return {
    messages,
    close: () => ws.close(),
    async send<T>(command: DistributiveOmit<ClientCommand, 'id'>): Promise<T> {
      const id = nextId++;
      const result = await new Promise<Extract<ServerMessage, { type: 'result' }>>((resolve) => {
        waiting.set(id, resolve);
        ws.send(JSON.stringify({ ...command, id }));
      });
      if (!result.ok) throw new Error(result.error);
      return result.value as T;
    },
    /** Waits for the exchange at `pathAndQuery` to finish, body included, and returns its id. */
    async completed(pathAndQuery: string): Promise<string> {
      let found: ExchangeSummary | undefined;
      await expect
        .poll(() => {
          found = exchangesIn(messages).find(
            (e) => e.path === pathAndQuery && e.status !== undefined && e.responseSize !== undefined,
          );
          return found;
        })
        .toBeTruthy();
      return found!.id;
    },
  };
}

export function rejectedStatus(ws: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.once('open', () => reject(new Error('Connection was accepted')));
    ws.once('error', () => undefined);
  });
}

/** Plain HTTP request through the proxy. */
export function httpViaProxy(
  proxyPort: number,
  url: string,
  headers?: Record<string, string>,
): Promise<{ status: number; type?: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: url, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'], body }));
      // A connection reset mid-body ends with 'error' or 'close', never 'end'.
      res.on('error', reject);
      res.on('close', () => {
        if (!res.complete) reject(new Error('Response cut off'));
      });
    });
    req.once('error', reject);
    req.end();
  });
}

/**
 * A free port the system picked (from the ephemeral range), for a test's proxy that must keep its
 * port across a restart: Mockttp's own choice is the lowest free port from 8000, which other test
 * files running at the same time also pick, so a port freed for a moment gets taken.
 */
export async function systemPickedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * A port nothing listens on: 1 (tcpmux), which nothing runs and no test listens on. A free port
 * picked and given back could be taken by another test file before it's used.
 */
export const NOTHING_LISTENS = 1;

/** Whether something listens on `port` on 127.0.0.1 right now. */
export async function portTaken(port: number): Promise<boolean> {
  const server = net.createServer();
  try {
    await new Promise<void>((resolve, reject) =>
      server.once('error', reject).listen(port, '127.0.0.1', resolve),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return true;
    throw error;
  }
  await new Promise((resolve) => server.close(resolve));
  return false;
}

/** What an onPickedPort attempt returns when its port was taken before it could use it. */
export const PORT_TAKEN = Symbol('port taken');

/**
 * Runs `attempt` on a system-picked port (see systemPickedPort). The port is closed again before
 * `attempt` uses it, and another test file running at the same time can take it in between: then
 * `attempt` returns PORT_TAKEN, after undoing what it did, and runs again on another port.
 * Anything else it returns, or throws, is final. Taken every time means something's wrong, so
 * that fails too.
 */
export async function onPickedPort<T>(
  attempt: (port: number) => Promise<T | typeof PORT_TAKEN>,
  { attempts = 5, pickPort = systemPickedPort }: { attempts?: number; pickPort?: () => Promise<number> } = {},
): Promise<T> {
  for (let tries = 0; tries < attempts; tries += 1) {
    const result = await attempt(await pickPort());
    if (result !== PORT_TAKEN) return result;
  }
  throw new Error(`The picked port was taken ${attempts} times in a row`);
}

/**
 * Starts a test's Mockttp server (an upstream) on a system-picked port, and returns the port.
 * Mockttp's own choice is the lowest free port from 8000, where other test files' proxies listen
 * too, on 127.0.0.1 only. Mockttp listens on every address, and on macOS and Windows both can
 * listen on one port at once: requests to 127.0.0.1 on that port then reach the proxy, not the
 * upstream (seen as TLS handshake failures in test/mcp-backend.test.ts). The system doesn't hand
 * out a port that something holds on every address, so a system-picked port is away from 8000 and
 * stays the upstream's. In case another process takes 127.0.0.1 on it while Mockttp starts, that's
 * checked once it listens (on Linux, Mockttp's listening fails instead), and another port picked.
 * Add rules after this: picking again stops the server, and Mockttp's stop drops its rules.
 */
export function startUpstreamOnPickedPort(
  server: Pick<Mockttp, 'start' | 'stop'>,
  options?: { attempts?: number; pickPort?: () => Promise<number> },
): Promise<number> {
  return onPickedPort(async (port) => {
    try {
      await server.start(port);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return PORT_TAKEN;
      throw error;
    }
    if (process.platform !== 'linux' && (await portTaken(port))) {
      await server.stop();
      return PORT_TAKEN;
    }
    return port;
  }, options);
}

/** Moves the proxy to a system-picked port, as Setup's “Always use port” does, and returns it. */
export function moveProxyToPickedPort(
  api: Pick<Awaited<ReturnType<typeof apiClient>>, 'send'>,
  options?: { pickPort?: () => Promise<number> },
): Promise<number> {
  return onPickedPort(async (port) => {
    try {
      await api.send({ command: 'setProxyPort', port });
      return port;
    } catch (error) {
      if ((error as Error).message === `Port ${port} is already in use.`) return PORT_TAKEN;
      throw error;
    }
  }, options);
}

/**
 * Starts a backend whose proxy keeps a system-picked port across certificate resets (see
 * systemPickedPort). The port is free when picked, but it's closed again before the backend
 * listens on it, and another test file running at the same time can take it in between: then the
 * backend can't start (EADDRINUSE on that port), so another port is picked. The proxy is the
 * first thing that listens, so a failure there leaves nothing running; any other failure, an
 * EADDRINUSE on another port included, is a real one.
 */
export async function startBackendOnPickedPort(
  options: Omit<BackendOptions, 'proxyPort'>,
  {
    attempts = 5,
    pickPort = systemPickedPort,
    start = startBackend,
  }: {
    attempts?: number;
    pickPort?: () => Promise<number>;
    /** Tests of this helper. */
    start?: typeof startBackend;
  } = {},
): Promise<RunningBackend> {
  for (let attempt = 1; ; attempt += 1) {
    const proxyPort = await pickPort();
    try {
      return await start({ ...options, proxyPort });
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { port?: number };
      const taken = failure.code === 'EADDRINUSE' && failure.port === proxyPort;
      if (!taken || attempt >= attempts) throw error;
    }
  }
}

/** Opens a CONNECT tunnel through the proxy to `target` (host:port). */
export function tunnelThroughProxy(proxyPort: number, target: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: target });
    req.once('connect', (res, socket) => {
      if (res.statusCode === 200) resolve(socket);
      else reject(new Error(`CONNECT failed: ${res.statusCode}`));
    });
    req.once('error', reject);
    req.end();
  });
}

/** A key and certificate for `localhost`, signed by the given CA (e.g. one passed as upstreamCAs). */
export async function localhostCertificate(ca: {
  key: string;
  cert: string;
}): Promise<{ key: string; cert: string }> {
  const require = createRequire(import.meta.url);
  const { getCA } = require('mockttp/dist/util/certificates') as {
    getCA(options: { key: string; cert: string }): Promise<{
      generateCertificate(domain: string): Promise<{ key: string; cert: string }>;
    }>;
  };
  return (await getCA(ca)).generateCertificate('localhost');
}

/**
 * Runs `task`, and again after each wait in `waitsMs` while it fails; the last failure is thrown.
 * For what a short outage elsewhere can fail, such as pulling an image from Docker Hub.
 */
export async function retried<T>(
  task: () => Promise<T>,
  waitsMs: readonly number[],
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  for (const wait of waitsMs) {
    try {
      return await task();
    } catch {
      await sleep(wait);
    }
  }
  return task();
}
