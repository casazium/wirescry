/**
 * Masks bodies for the window while View › Hide Secrets is on, in a worker thread, so a large body
 * never stalls the proxy (see src/backend/masker.ts).
 *
 * It keeps the session's known values: those in every exchange's URL, headers and trailers, taught
 * as they arrive. Each body is masked with a set of its own over the session's: its own exchange's
 * values and what its bodies teach go in it, with room the session's values can't take, and one
 * job never adds to what the next finds.
 *
 * Its imports carry `.ts` and are pure, so Node runs it from source in tests.
 */
import { randomUUID } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import { KnownValues, OWN_URL_SHARE, REQUEST_BODY_SHARE, SHARED_URL_SHARE } from '../shared/redact-body.ts';
import { collectKnown } from './har-redact.ts';
import {
  learnFrom,
  learnMessages,
  learnSseItems,
  maskBytes,
  maskFields,
  maskFormatted,
  maskMessages,
  maskSseItems,
  type MaskedBytes,
  type MaskedMessage,
  type MaskField,
  type MessageBytes,
} from './mask-body.ts';
import type { LearnedSince, StreamLearned as Learned } from '../shared/api.ts';
import type { SseItem } from '../shared/sse.ts';

type Json = Record<string, unknown>;

export interface BodyBytes {
  bytes: Uint8Array;
  mediaType: string;
  /** Only its start was kept. */
  cut: boolean;
}

export type MaskJob =
  /** Exchanges' URLs, headers and trailers, as HAR entries' parts (har-redact's knownPart). */
  | { op: 'teach'; parts: Json[] }
  | {
      op: 'mask';
      /** The exchange's own URL, headers and trailers. */
      own: Json;
      /** For a response: its request's body, whose values are learned first. */
      request?: BodyBytes;
      body: BodyBytes;
      /** The body formatted, to mask the same way. */
      formatted?: string;
    }
  /** A page of a WebSocket's messages, in order. */
  | { op: 'messages'; own: Json; stream: Stream; messages: MessageBytes[]; learnedSince?: LearnedSince }
  /** A page of a Server-Sent Events stream's items, in order. */
  | { op: 'events'; own: Json; stream: Stream; items: SseItem[]; learnedSince?: LearnedSince }
  /**
   * A page of a stream taught to its set and not masked: the stream is being taught again, from
   * the start, and none of it is shown. Answered `learnedOnly`, with nothing to show.
   */
  | { op: 'learnMessages'; own: Json; stream: Stream; messages: MessageBytes[] }
  | { op: 'learnEvents'; own: Json; stream: Stream; items: SseItem[] }
  /** Summary and header fields of one exchange, with its own values and the session's. */
  | { op: 'fields'; own: Json; fields: MaskField[] }
  /** The session's stamp as it is now (see `stamp`), after everything taught before it. */
  | { op: 'stamp' };

/**
 * Which stream a page is from, so what's learned in one page is hidden in the next. `fresh` when
 * it's read from the start: nothing earlier to have learned from.
 */
export interface Stream {
  key: string;
  fresh: boolean;
}
export type MaskRequest = MaskJob & { id: number };

export type MaskResponse =
  | { id: number; ok: true; taught: true }
  | {
      id: number;
      ok: true;
      masked:
        | Exclude<MaskedBytes, { literals: string[] }>
        | Omit<Extract<MaskedBytes, { literals: string[] }>, 'literals'>;
      /** The formatted text masked; null if it can't be shown. */
      formatted?: string | null;
      /** A value was turned away for want of room, so one seen earlier may not be hidden. */
      full: boolean;
      /** The session's stamp when it was masked: the same stamp later means the same values. */
      stamp: string;
    }
  /**
   * `lost`: nothing was learned from this stream's earlier pages (see streamKnown). `learned` only
   * if the job asked (`learnedSince`).
   */
  | { id: number; ok: true; messages: MaskedMessage[]; full: boolean; lost: boolean; learned?: Learned }
  | { id: number; ok: true; items: SseItem[]; full: boolean; lost: boolean; learned?: Learned }
  /** A page taught (learnMessages, learnEvents); `lost` as above. */
  | { id: number; ok: true; learnedOnly: true; full: boolean; lost: boolean }
  | { id: number; ok: true; fields: string[]; full: boolean }
  | { id: number; ok: true; stamp: string }
  | { id: number; ok: false; error: string };

const session = new KnownValues();

/** This worker's own: another worker can reach the same count with other values. */
const epoch = randomUUID();

/**
 * Which session values a body was masked with. The session only ever gains values (teach), and
 * `full` only ever turns on, so an equal stamp means the same values and the same `full`.
 */
function stamp(): string {
  return `${epoch}:${session.size}:${session.full}`;
}

interface StreamEntry {
  known: KnownValues;
  /** Names this set: one made again has other positions. */
  id: string;
}

/**
 * What each stream has learned, over the session's values, for the streams read most recently: the
 * window's and agents' apart, so an agent reading many streams can't push out the window's.
 */
const streams = { window: new Map<string, StreamEntry>(), agent: new Map<string, StreamEntry>() };
const MAX_STREAMS = 20;
/** Values listed in one answer, at most (at least one, if there is one). */
const MAX_LEARNED_CHARS = 256 * 1024;
let made = 0;

/** Whether a stream key is an agent's (masker.ts's AGENT_GROUP). */
function agentKey(key: string): boolean {
  return key.startsWith('mcp:');
}

/**
 * A stream's known values: its exchange's and the session's, and what its pages taught. Never
 * forgotten while the worker runs (learning again from the start changes nothing); `lost` when a
 * page from partway through finds nothing learned (the worker restarted, or too many streams
 * since), so the caller can teach it the earlier pages. A lost stream isn't kept: what that one
 * page teaches isn't the stream's, so it stays lost until it's taught from the start.
 */
function streamKnown(stream: Stream, own: Json): StreamEntry & { lost: boolean } {
  const map = agentKey(stream.key) ? streams.agent : streams.window;
  let entry = map.get(stream.key);
  map.delete(stream.key);
  const lost = !entry && !stream.fresh;
  // Over the session's values, so it finds what the session learns later too.
  entry ??= { known: new KnownValues(session), id: `${epoch}:${++made}` };
  // Its exchange's own values each time: response headers and trailers can arrive later. The URL's
  // share is counted for the stream's life.
  try {
    collectKnown(own, entry.known, OWN_URL_SHARE);
  } catch {
    // Nothing learned from them.
  }
  if (!lost) {
    map.set(stream.key, entry);
    if (map.size > MAX_STREAMS) map.delete(map.keys().next().value!);
  }
  return { ...entry, lost };
}

/**
 * The stream's own values past what the window has, if it asked; never for an agent's stream,
 * whatever the job says.
 */
function learnedFor(
  stream: Stream,
  entry: StreamEntry,
  since: LearnedSince | undefined,
  covered: number,
): { learned?: Learned } {
  if (!since || agentKey(stream.key)) return {};
  const from = since.id === entry.id ? Math.max(0, since.since) : 0;
  const values = entry.known.list(from, MAX_LEARNED_CHARS);
  return { learned: { id: entry.id, from, values, size: entry.known.size, covered } };
}

function handle(message: MaskRequest): MaskResponse {
  if (message.op === 'teach') {
    for (const part of message.parts) {
      try {
        collectKnown(part, session, SHARED_URL_SHARE);
      } catch {
        // A part that can't be read teaches nothing.
      }
    }
    return { id: message.id, ok: true, taught: true };
  }
  if (message.op === 'stamp') return { id: message.id, ok: true, stamp: stamp() };
  if (message.op === 'messages') {
    const entry = streamKnown(message.stream, message.own);
    const { known, lost } = entry;
    let covered = 0;
    const messages = maskMessages(message.messages, known, undefined, () => (covered = known.size));
    const learned = learnedFor(message.stream, entry, message.learnedSince, covered);
    return { id: message.id, ok: true, messages, full: known.full, lost, ...learned };
  }
  if (message.op === 'learnMessages' || message.op === 'learnEvents') {
    const { known, lost } = streamKnown(message.stream, message.own);
    if (message.op === 'learnMessages') learnMessages(message.messages, known);
    else learnSseItems(message.items, known);
    return { id: message.id, ok: true, learnedOnly: true, full: known.full, lost };
  }
  if (message.op === 'events') {
    const entry = streamKnown(message.stream, message.own);
    const { known, lost } = entry;
    let covered = 0;
    const items = maskSseItems(message.items, known, undefined, () => (covered = known.size));
    const learned = learnedFor(message.stream, entry, message.learnedSince, covered);
    return { id: message.id, ok: true, items, full: known.full, lost, ...learned };
  }
  // The exchange's own values, in a set over the session's, so the session's can't crowd them out.
  const known = new KnownValues(session);
  // Headers or a request body that can't be read teach nothing; the body is still masked.
  try {
    collectKnown(message.own, known, OWN_URL_SHARE);
  } catch {
    // Nothing learned from them.
  }
  if (message.op === 'mask' && message.request) {
    const { bytes, mediaType, cut } = message.request;
    try {
      // A share of the room: the rest is for what the body being masked teaches.
      known.share('request body', REQUEST_BODY_SHARE, () => learnFrom(bytes, mediaType, cut, known));
    } catch {
      // Nothing learned from it.
    }
  }
  if (message.op === 'fields') {
    return { id: message.id, ok: true, fields: maskFields(message.fields, known), full: known.full };
  }
  const { bytes, mediaType, cut } = message.body;
  const result = maskBytes(bytes, mediaType, cut, known);
  let formatted: string | null | undefined;
  if (message.formatted !== undefined) {
    formatted =
      'hidden' in result
        ? null
        : (maskFormatted(message.formatted, mediaType, result.literals, known) ?? null);
  }
  if ('hidden' in result)
    return { id: message.id, ok: true, masked: result, formatted, full: known.full, stamp: stamp() };
  const { literals: _literals, ...masked } = result;
  void _literals;
  return {
    id: message.id,
    ok: true,
    masked,
    ...(formatted !== undefined ? { formatted } : {}),
    full: known.full,
    stamp: stamp(),
  };
}

parentPort?.on('message', (message: MaskRequest) => {
  let response: MaskResponse;
  try {
    response = handle(message);
  } catch (error) {
    response = { id: message.id, ok: false, error: (error as Error).message };
  }
  parentPort!.postMessage(response);
});
