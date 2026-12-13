/**
 * What the MCP server's tools can read: captured traffic, masked. Every method returns plain
 * objects built field by field from an allowlist, with each string that can hold a secret masked
 * by the mask worker (the shared rules and the session's known values: see masker.ts). Nothing
 * unmasked is reachable from here, and nothing here changes anything.
 */
import type {
  BodySide,
  ExchangeDetail,
  ExchangeSummary,
  Header,
  SseEventsView,
  WebSocketMessages,
} from '../../shared/api';
import { compileQuery, MAX_QUERY_LENGTH, tokenize } from '../../shared/query';
import { visible } from '../../shared/visible';
import { isEventStream, type SseItem } from '../../shared/sse';
import { cutShort } from '../body-content';
import type { MaskField } from '../mask-body';
import type { FieldsAnswer, LearnAnswer } from '../masker';
import { collectResult, ResultError } from './plugin-result';
import { messageCut } from '../../shared/message-cut';

type Json = Record<string, unknown>;

/** What the backend gives the reader: raw reads, and the masking it must put them through. */
export interface ReaderBackend {
  /** Every exchange, oldest first. */
  summaries(): ExchangeSummary[];
  detail(id: string): ExchangeDetail | undefined;
  /** Fields masked as an agent's job, with the session's values (and `own`'s). */
  maskFields(fields: MaskField[], own: Json): Promise<FieldsAnswer>;
  /** An exchange's own URL, headers and trailers, as the worker learns them. */
  part(detail: ExchangeDetail): Json;
  /**
   * A body, read capped and masked as an agent's job (getBody with `mask`); null if none. `stamp`
   * is the session's when the mask worker masked it; none if the worker didn't (it failed).
   */
  body(detail: ExchangeDetail, side: BodySide): Promise<MaskedRead | null>;
  /** The session's stamp now, with every exchange changed so far taught; undefined if it can't be had. */
  stamp(): Promise<string | undefined>;
  /** Which stored body this is: it changes if the body is replaced. */
  bodySerial(id: string, side: BodySide): number | undefined;
  /** A page of a WebSocket's stored messages, as getWebSocketMessages gives them. */
  wsPage(id: string, after: number, limit: number): WebSocketMessages;
  /** A page masked as an agent's job, with the agent's stream key. */
  maskMessages(detail: ExchangeDetail, page: WebSocketMessages, fresh: boolean): Promise<WebSocketMessages>;
  /**
   * Teaches the agent's stream key what these messages name, showing nothing. Throws StreamLost if
   * the worker no longer knows the stream (unless `fresh`), and ReadError if it couldn't check them.
   */
  teachMessages(detail: ExchangeDetail, page: WebSocketMessages, fresh: boolean): Promise<void>;
  /** An event stream's kept items after `after`, as getSseEvents reads them. */
  sseRead(id: string, after: number): Promise<SseEventsView | null>;
  maskEvents(detail: ExchangeDetail, view: SseEventsView, fresh: boolean): Promise<SseEventsView>;
  /** As teachMessages, for an event stream's items. */
  teachEvents(detail: ExchangeDetail, view: SseEventsView, fresh: boolean): Promise<void>;
  /** Changes when the mask worker restarts, losing what streams had learned. */
  generation(): number;
}

/** A body as the mask worker masked it, with the session's stamp then (see ReaderBackend.body). */
export interface MaskedRead {
  content: import('../../shared/api').BodyContent;
  stamp?: string;
}

/** Why something can't be given: shown to the agent as the tool's error. */
export class ReadError extends Error {}

/** The mask worker no longer has what a stream taught it (restarted, or let it go for others). */
export class StreamLost extends Error {
  constructor() {
    super('The stream’s learned values were lost.');
  }
}

/**
 * What an agent's teaching job did, checked: a stream the worker lost is StreamLost (the reader
 * teaches it again from the start), and one it couldn't check is an error, never counted as taught.
 */
export function checkTaught(answer: LearnAnswer): void {
  if ('failed' in answer) throw new ReadError('Couldn’t check this stream for secrets. Try again.');
  if (answer.lost) throw new StreamLost();
}

/** A field term compared with = or != whose value has a wildcard. */
const WILDCARD_TERM = /^[a-z]+!?=.*[*?]/i;

/** A stream that changed while it was read, so what was read can't be checked against all of it. */
const CHANGED = 'That stream changed while it was read. Try again.';

export const MAX_LIST = 200;
export const MAX_CHARS = 100_000;
export const MAX_MESSAGES = 200;
/** Messages or items taught at once when catching a stream up. */
const TEACH_PAGE = 500;
/** And at most about this many bytes of them, so one job never holds the worker long. */
const TEACH_BYTES = 4 * 1024 * 1024;

/** About how many bytes an event stream's item is, to teach a few megabytes at a time. */
function itemBytes(item: SseItem): number {
  if (item.kind === 'event') return item.data.length + item.type.length + (item.id?.length ?? 0);
  return item.kind === 'comment' ? item.text.length : 8;
}

/** The first of `list` up to TEACH_BYTES (by `bytes`), always at least one. */
function upToBytes<T>(list: T[], bytes: (item: T) => number): T[] {
  let total = 0;
  let n = 0;
  while (n < list.length) {
    total += bytes(list[n]!);
    if (n > 0 && total > TEACH_BYTES) break;
    n += 1;
  }
  return list.slice(0, n);
}

/** An exchange as an agent sees it. Only these fields, each masked where it can hold a secret. */
export interface AgentSummary {
  id: string;
  method: string;
  url: string;
  host: string;
  path: string;
  protocol: string;
  httpVersion: string;
  startedAt: string;
  status?: number;
  statusText?: string;
  contentType?: string;
  responseSize?: number;
  durationMs?: number;
  receiving?: true;
  failure?: { kind: string; code: string; message: string; detail?: string };
  websocket?: { messages: number; closeCode?: number; closeReason?: string };
  eventStream?: true;
  grpc?: { status?: number; message?: string };
  /** A rule handled it. Which one isn't said: a rule's label holds what the user typed in it. */
  handledByRule?: true;
  imported?: true;
  composed?: true;
  fromDevice?: true;
}

export interface AgentDetail extends AgentSummary {
  requestHeaders: Header[];
  responseHeaders?: Header[];
  requestTrailers?: Header[];
  responseTrailers?: Header[];
  query: Header[];
  requestBody?: { size: number; kept: number };
  responseBody?: { size: number; kept: number };
  timing?: Record<string, number>;
  /** FULL_NOTE, if Wirescry's list of values seen was full. */
  note?: string;
}

/** The fields of a summary to mask, in a fixed order, and how to put them back. */
function summaryFields(s: ExchangeSummary): { fields: MaskField[]; build(masked: string[]): AgentSummary } {
  const fields: MaskField[] = [
    { kind: 'url', value: s.url },
    { kind: 'url', value: s.path },
    { kind: 'host', value: s.host },
    // Not a secret by any rule, but the client chose it: a known value is hidden there too.
    { kind: 'host', value: s.method },
  ];
  const at = (field: MaskField | undefined): number | undefined => {
    if (!field) return undefined;
    fields.push(field);
    return fields.length - 1;
  };
  const text = (value: string | undefined): number | undefined =>
    value === undefined ? undefined : at({ kind: 'text', value });
  const statusText = text(s.statusMessage);
  const contentType =
    s.contentType === undefined
      ? undefined
      : at({ kind: 'header', name: 'content-type', value: s.contentType });
  const failureCode = text(s.failure?.code);
  // A rule's failure message quotes its label, which holds what the user typed in the rule.
  const failureMessage = text(s.failure?.kind === 'rule' ? RULE_ENDED : s.failure?.message);
  const failureDetail = text(s.failure?.detail);
  const closeReason = text(s.closeReason);
  const grpcMessage = text(s.grpcMessage);
  return {
    fields,
    build(m) {
      const get = (i: number | undefined): string | undefined => (i === undefined ? undefined : m[i]);
      return {
        id: s.id,
        method: m[3]!,
        url: m[0]!,
        path: m[1]!,
        host: m[2]!,
        protocol: s.protocol,
        httpVersion: s.httpVersion,
        startedAt: new Date(s.startedAt).toISOString(),
        ...(s.status !== undefined ? { status: s.status } : {}),
        ...(statusText !== undefined ? { statusText: get(statusText)! } : {}),
        ...(contentType !== undefined ? { contentType: get(contentType)! } : {}),
        ...(s.responseSize !== undefined ? { responseSize: s.responseSize } : {}),
        ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {}),
        ...(s.responding ? { receiving: true as const } : {}),
        ...(s.failure
          ? {
              failure: {
                kind: s.failure.kind,
                code: get(failureCode)!,
                message: get(failureMessage)!,
                ...(failureDetail !== undefined ? { detail: get(failureDetail)! } : {}),
              },
            }
          : {}),
        ...(s.websocket
          ? {
              websocket: {
                messages: s.messageCount ?? 0,
                ...(s.closeCode !== undefined ? { closeCode: s.closeCode } : {}),
                ...(closeReason !== undefined ? { closeReason: get(closeReason)! } : {}),
              },
            }
          : {}),
        ...(isEventStream(s.contentType) ? { eventStream: true as const } : {}),
        ...(s.grpc
          ? {
              grpc: {
                ...(s.grpcStatus !== undefined ? { status: s.grpcStatus } : {}),
                ...(grpcMessage !== undefined ? { message: get(grpcMessage)! } : {}),
              },
            }
          : {}),
        ...(s.handledBy ? { handledByRule: true as const } : {}),
        ...(s.imported ? { imported: true as const } : {}),
        ...(s.composed ? { composed: true as const } : {}),
        ...(s.source ? { fromDevice: true as const } : {}),
      };
    },
  };
}

/** The masked strings, or an error saying they couldn't be checked: never the originals. */
async function masked(
  backend: ReaderBackend,
  fields: MaskField[],
  own: Json,
  full?: { full: boolean },
): Promise<string[]> {
  if (fields.length === 0) return [];
  let answer: FieldsAnswer;
  try {
    answer = await backend.maskFields(fields, own);
  } catch {
    throw new ReadError('Couldn’t check this for secrets. Try again.');
  }
  if ('failed' in answer) throw new ReadError(`${answer.failed} Try again.`);
  if (answer.fields.length !== fields.length || answer.fields.some((f) => typeof f !== 'string')) {
    throw new ReadError('Couldn’t check this for secrets. Try again.');
  }
  if (full && answer.full === true) full.full = true;
  return answer.fields;
}

/** Summaries masked, in one worker job. */
async function maskSummaries(
  backend: ReaderBackend,
  list: ExchangeSummary[],
  full?: { full: boolean },
): Promise<AgentSummary[]> {
  const parts = list.map(summaryFields);
  const all = parts.flatMap((p) => p.fields);
  const out = await masked(backend, all, {}, full);
  let at = 0;
  return parts.map((p) => {
    const mine = out.slice(at, at + p.fields.length);
    at += p.fields.length;
    return p.build(mine);
  });
}

/** Summaries masked in batches, so a long list never makes one huge job. */
const LIST_BATCH = 500;

export interface ListResult {
  exchanges: AgentSummary[];
  /** Pass back to get the next page. */
  nextCursor?: string;
  total: number;
  /** Set when some values seen earlier may not be hidden: Wirescry's list of them is full. */
  note?: string;
}

const RULE_ENDED = 'A rule ended this request without a response.';

/** The longest plugin error that's masked. Cutting one first could split a secret from its name. */
export const MAX_ERROR_CHARS = 64_000;
/** How much of a plugin's error an agent gets. */
const MAX_ERROR_SHOWN = 2_000;

export const FULL_NOTE = 'Some values seen earlier may not be hidden: Wirescry’s list of them is full.';

export class Reader {
  /** For each agent stream key, the last index taught and the worker generation it was taught in. */
  private readonly taught = new Map<string, { index: number; generation: number }>();
  /** For each stream being read, when the reads of it so far are done. */
  private readonly reading = new Map<string, Promise<void>>();
  /**
   * Masked bodies, so paging through one masks it once while nothing it was masked with changes:
   * the session's values (the stamp), the exchange's own, and the bodies themselves (the key).
   */
  private readonly bodies = new Map<string, CachedBody>();

  constructor(private readonly backend: ReaderBackend) {}

  /**
   * A plugin tool's result, masked string by string (plugin-result.ts), with the session's known
   * values. Throws ReadError if it isn't plain JSON, is too large, or couldn't be masked.
   */
  async pluginResult(result: unknown): Promise<{ value: unknown; full: boolean }> {
    let collected: ReturnType<typeof collectResult>;
    try {
      collected = collectResult(result);
    } catch (error) {
      if (error instanceof ResultError) throw new ReadError(error.message);
      throw error;
    }
    const full = { full: false };
    const fields = await masked(this.backend, collected.fields, {}, full);
    let value: unknown;
    try {
      value = collected.build(fields);
    } catch (error) {
      if (error instanceof ResultError) throw new ReadError(error.message);
      throw error;
    }
    // Counted as the agent gets it, hidden characters escaped.
    if (visible(JSON.stringify(value)).length > MAX_CHARS) {
      throw new ReadError('The result is too large. Ask for less at a time.');
    }
    return { value, full: full.full };
  }

  /** A plugin tool's error message, masked as text, then cut; a general message if that fails. */
  async pluginError(message: string): Promise<string> {
    if (typeof message !== 'string' || message.length > MAX_ERROR_CHARS) return 'The tool failed.';
    try {
      const full = { full: false };
      const [whole] = await masked(this.backend, [{ kind: 'text', value: message }], {}, full);
      const text = whole!.slice(0, MAX_ERROR_SHOWN);
      return full.full ? `${text} ${FULL_NOTE}` : text;
    } catch {
      return 'The tool failed.';
    }
  }

  /** Whether `id` names a captured exchange. */
  knows(id: string): boolean {
    return typeof id === 'string' && this.backend.detail(id) !== undefined;
  }

  /** Exchanges, newest first, that match `query` as masked. */
  async list(query: string | undefined, limit: number, cursor: string | undefined): Promise<ListResult> {
    const q = (query ?? '').trim();
    if (q.length > MAX_QUERY_LENGTH)
      throw new ReadError(`The query is longer than ${MAX_QUERY_LENGTH} characters.`);
    // A wildcard in an = or != term (`url=*a*a*b`) becomes a pattern that can take minutes on one
    // long URL, on the proxy's own thread. ~ terms and plain words take * and ? as they are.
    if (tokenize(q).some((token) => WILDCARD_TERM.test(token.replace(/^-/, '')))) {
      throw new ReadError(
        'Wildcards (* and ?) can’t be used with = or != here: use ~ to match part of a value, as in path~/users.',
      );
    }
    const compiled = q ? compileQuery(q) : undefined;
    if (compiled && compiled.errors.length > 0) throw new ReadError(compiled.errors.join(' '));
    if (compiled?.needsDetail) {
      throw new ReadError(
        'Header and body terms can’t be used here: searching real values could confirm a hidden secret. Use the summary terms (method, status, host, path, url, type, size, time, protocol, failure, grpc) and plain words.',
      );
    }
    const all = this.backend.summaries().slice().reverse();
    let start = 0;
    if (cursor !== undefined && cursor !== '') {
      const at = all.findIndex((s) => s.id === cursor);
      if (at === -1)
        throw new ReadError('That cursor is no longer valid: the list changed. Start again without one.');
      start = at + 1;
    }
    const n = Math.max(1, Math.min(MAX_LIST, Math.floor(limit)));
    const full = { full: false };
    const note = (): { note?: string } => (full.full ? { note: FULL_NOTE } : {});
    if (!compiled) {
      const page = all.slice(start, start + n);
      const exchanges = await maskSummaries(this.backend, page, full);
      const next = start + n < all.length ? page.at(-1)?.id : undefined;
      return { exchanges, total: all.length, ...(next ? { nextCursor: next } : {}), ...note() };
    }
    // Matched over what the agent would see: masked.
    const found: AgentSummary[] = [];
    let i = start;
    let more = false;
    while (i < all.length) {
      const batch = all.slice(i, i + LIST_BATCH);
      const shown = await maskSummaries(this.backend, batch, full);
      for (let j = 0; j < shown.length; j++) {
        if (!compiled.matches(asSummary(batch[j]!, shown[j]!))) continue;
        if (found.length === n) {
          more = true;
          break;
        }
        found.push(shown[j]!);
      }
      if (more) break;
      i += batch.length;
    }
    return {
      exchanges: found,
      total: all.length,
      ...(more && found.length > 0 ? { nextCursor: found.at(-1)!.id } : {}),
      ...note(),
    };
  }

  /** One exchange's details, headers and all, masked. */
  async get(id: string): Promise<AgentDetail> {
    const detail = this.exchange(id);
    const { fields, build } = summaryFields(detail.summary);
    const lists: Array<Header[] | undefined> = [
      detail.requestHeaders,
      detail.responseHeaders,
      detail.requestTrailers,
      detail.responseTrailers,
    ];
    const starts: number[] = [];
    for (const list of lists) {
      starts.push(fields.length);
      for (const [name, value] of list ?? []) {
        fields.push({ kind: 'header', name, value });
        // The name too: a known value can turn up as one.
        fields.push({ kind: 'host', value: name });
      }
    }
    const full = { full: false };
    const out = await masked(this.backend, fields, this.backend.part(detail), full);
    const headers = (k: number): Header[] | undefined =>
      lists[k]?.map((_, j): Header => [out[starts[k]! + 2 * j + 1]!, out[starts[k]! + 2 * j]!]);
    const summary = build(out);
    let query: Header[] = [];
    try {
      query = [...new URL(summary.url).searchParams];
    } catch {
      // Not a URL that parses: no query to show.
    }
    return {
      ...summary,
      requestHeaders: headers(0) ?? [],
      ...(detail.responseHeaders ? { responseHeaders: headers(1) } : {}),
      ...(detail.requestTrailers ? { requestTrailers: headers(2) } : {}),
      ...(detail.responseTrailers ? { responseTrailers: headers(3) } : {}),
      query,
      ...(detail.requestBody
        ? { requestBody: { size: detail.requestBody.size, kept: detail.requestBody.stored } }
        : {}),
      ...(detail.responseBody
        ? { responseBody: { size: detail.responseBody.size, kept: detail.responseBody.stored } }
        : {}),
      ...(detail.timing ? { timing: numbersOf(detail.timing) } : {}),
      ...(full.full ? { note: FULL_NOTE } : {}),
    };
  }

  /** Part of a body's masked text. */
  async body(id: string, side: BodySide, offset: number, maxChars: number): Promise<BodySlice> {
    const body = await this.freshBody(id, side);
    if (body.kind !== 'text') return body;
    const note = body.full ? { note: FULL_NOTE } : {};
    const from = Math.max(0, Math.floor(offset));
    const n = Math.max(1, Math.min(MAX_CHARS, Math.floor(maxChars)));
    const text = body.text.slice(from, from + n);
    return {
      kind: 'text',
      contentType: body.contentType,
      size: body.size,
      totalChars: body.text.length,
      offset: from,
      text,
      ...(from + text.length < body.text.length ? { more: true as const } : {}),
      ...(body.cut ? { cut: true as const } : {}),
      ...note,
    };
  }

  /** WebSocket messages after `after`, masked, text only. */
  async messages(id: string, after: number, limit: number): Promise<AgentMessages> {
    if (!this.exchange(id).summary.websocket) throw new ReadError('That exchange isn’t a WebSocket.');
    const n = Math.max(1, Math.min(MAX_MESSAGES, Math.floor(limit)));
    const from = Math.max(-1, Math.floor(after));
    const key = `ws:${id}`;
    const { page, shown } = await this.oneAtATime(key, async () => {
      // As it is now, after any read before it: its headers can have changed meanwhile.
      const detail = this.exchange(id);
      const page = this.backend.wsPage(id, from, n);
      const shown = await this.afresh(key, async () => {
        // Every kept message first, the page's and those after it too: a value any of them names is
        // hidden in all of them, whichever is read first.
        const reached = await this.catchUp(key, page.total - 1, async (taughtTo, fresh) => {
          const chunk = this.backend.wsPage(id, taughtTo, TEACH_PAGE);
          const some = upToBytes(chunk.messages, (m) => (m.base64.length * 3) / 4);
          if (some.length === 0) return undefined;
          await this.backend.teachMessages(detail, { ...chunk, messages: some }, fresh);
          return some.at(-1)!.index;
        });
        // Messages are let go only from the front: short of the end, the stream was cleared meanwhile.
        if (page.messages.length > 0 && reached < page.total - 1) {
          this.taught.delete(key);
          throw new ReadError(CHANGED);
        }
        // Never fresh: the worker must know the whole stream already, or it's lost, and taught again.
        return this.backend.maskMessages(detail, page, false);
      });
      return { page, shown };
    });
    return {
      total: page.total,
      dropped: page.dropped,
      messages: shown.messages.map((m, i) => ({
        index: m.index,
        fromClient: m.fromClient,
        time: m.time,
        size: m.size,
        ...(m.masked && 'hidden' in m.masked
          ? { hidden: m.masked.hidden }
          : m.isBinary || !m.masked || m.masked.text === undefined
            ? { binary: true as const }
            : { text: m.masked.text }),
        // From the stored bytes: a hidden message's masked copy has none.
        ...(page.messages[i] &&
        (page.messages[i].cut === true ||
          messageCut(page.messages[i], Buffer.from(page.messages[i].base64, 'base64').length))
          ? { cut: true as const }
          : {}),
        ...(page.messages[i]?.notPassedOn === true ? { notPassedOn: true as const } : {}),
      })),
      ...(shown.messages.some((m) => m.masked && !('hidden' in m.masked) && m.masked.full)
        ? { note: FULL_NOTE }
        : {}),
    };
  }

  /** An event stream's kept items after `after`, masked. */
  async events(id: string, after: number): Promise<AgentEvents> {
    if (!isEventStream(this.exchange(id).summary.contentType))
      throw new ReadError('That exchange isn’t an event stream.');
    const from = Math.max(0, Math.floor(after));
    const shown = await this.oneAtATime(`sse:${id}`, async () => {
      // As it is now, after any read before it.
      const detail = this.exchange(id);
      const first = await this.backend.sseRead(id, from);
      if (!first) throw new ReadError('That event stream can’t be read.');
      const key = `sse:${id}:${first.serial}`;
      return this.afresh(key, async () => {
        // Every kept item first, the page's too (as for WebSocket messages).
        const last = first.items.at(-1)?.index;
        const reached = await this.catchUp(key, last ?? from, async (taughtTo, fresh) => {
          const kept = await this.backend.sseRead(id, Math.max(0, taughtTo));
          if (!kept || kept.serial !== first.serial) return undefined;
          const some = upToBytes(kept.items.slice(0, TEACH_PAGE), itemBytes);
          if (some.length === 0) return undefined;
          await this.backend.teachEvents(detail, { ...kept, items: some }, fresh);
          return some.at(-1)!.index;
        });
        // Short of the page's end: the body was replaced (or cleared) meanwhile.
        if (last !== undefined && reached < last) {
          this.taught.delete(key);
          throw new ReadError(CHANGED);
        }
        // Never fresh: the worker must know the whole stream already, or it's lost, and taught again.
        return this.backend.maskEvents(detail, first, false);
      });
    });
    return {
      total: shown.total,
      receiving: shown.receiving,
      items: shown.items.map(itemOf),
      // The stream's problem and the full list in one note.
      ...(shown.problem || shown.full
        ? { note: [shown.problem, shown.full ? FULL_NOTE : undefined].filter(Boolean).join(' ') }
        : {}),
      ...(shown.full ? { full: true as const } : {}),
    };
  }

  /**
   * Teaches a stream everything up to `upTo` it hasn't been taught, a page at a time, so a value
   * found in its last message is hidden in its first: from the start again if the worker restarted
   * since. Returns how far it's taught: short of `upTo` only if the stream changed meanwhile.
   */
  private async catchUp(
    key: string,
    upTo: number,
    teach: (from: number, fresh: boolean) => Promise<number | undefined>,
  ): Promise<number> {
    if (upTo < 0) return upTo;
    let state = this.taught.get(key);
    if (state && state.generation !== this.backend.generation()) state = undefined;
    let at = state?.index ?? -1;
    while (at < upTo) {
      // Before the job: a restart during it means what it taught is gone.
      const generation = this.backend.generation();
      const last = await teach(at, at === -1);
      if (last === undefined || last <= at) break;
      at = last;
      this.remember(key, { index: at, generation });
    }
    return at;
  }

  /**
   * Runs `read` after any read of the same stream still running: two at once could each find the
   * other's half-taught stream and take it for taught.
   */
  private async oneAtATime<T>(key: string, read: () => Promise<T>): Promise<T> {
    const before = this.reading.get(key) ?? Promise.resolve();
    const run = before.then(read, read);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.reading.set(key, settled);
    try {
      return await run;
    } finally {
      if (this.reading.get(key) === settled) this.reading.delete(key);
    }
  }

  /** Records how far a stream was taught: for the 100 streams read most recently. */
  private remember(key: string, state: { index: number; generation: number }): void {
    this.taught.delete(key);
    this.taught.set(key, state);
    while (this.taught.size > 100) this.taught.delete(this.taught.keys().next().value!);
  }

  /**
   * Runs `read`, and if the worker lost the stream partway, forgets what it was taught and runs it
   * once more, teaching it from the start. Lost twice: an error, never what wasn't checked.
   */
  private async afresh<T>(key: string, read: () => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await read();
      } catch (error) {
        if (!(error instanceof StreamLost)) throw error;
        this.taught.delete(key);
      }
    }
    throw new ReadError('Couldn’t check this stream for secrets: Wirescry is busy. Try again.');
  }

  /** How many masked bodies are kept. For tests. */
  get bodiesKept(): number {
    return this.bodies.size;
  }

  /**
   * Forgets agents' masked bodies: one exchange's (it went), or all of them (Clear). A read under
   * way when they're forgotten never puts its body back.
   */
  forget(id?: string): void {
    if (id === undefined) {
      this.bodies.clear();
      return;
    }
    for (const [key, entry] of this.bodies) if (entry.id === id) this.bodies.delete(key);
  }

  /**
   * A body masked with everything the session knows now (security review 2, F11). A cached one is
   * used only if the session's stamp is still the one it was masked with, and the exchange's own
   * values and bodies are unchanged; otherwise it's masked again. Checked after the last wait.
   */
  private async freshBody(id: string, side: BodySide): Promise<MaskedBodyText> {
    let last: { body: MaskedBodyText; stamp?: string } | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const detail = this.exchange(id);
      const { key, own, request, early } = this.cacheKey(detail, side);
      let entry = this.bodies.get(key);
      // Joining or reusing another read's mask: checked against the stamp once it's done.
      const joined = entry !== undefined && entry.own === own;
      if (!joined) entry = this.startMask(key, own, detail, side);
      const { body, stamp } = (last = await entry!.pending);
      if (joined && (stamp === undefined || (await this.stampNow()) !== stamp)) {
        this.drop(key, entry!);
        continue;
      }
      // After the last wait: the exchange's own values or a response's request body may have changed
      // meanwhile, the body may have been marked as ended early (so masked as cut), or it may have
      // gone (Clear). The body itself may have grown: what was read of it was masked with all there
      // was.
      const now = this.cacheKey(this.exchange(id), side);
      if (now.own !== own || now.request !== request || now.early !== early) {
        this.drop(key, entry!);
        continue;
      }
      return body;
    }
    // Reads joining masks that couldn't be checked (no body, or one that can't be read or checked):
    // that answer shows nothing of the body, so it's given rather than an error.
    if (last && last.stamp === undefined && last.body.kind !== 'text') return last.body;
    throw new ReadError('That body kept changing while it was read. Try again.');
  }

  /**
   * The cache key of one side's body, the exchange's own values it's masked with, and for a
   * response, which request body (its values are learned first).
   */
  private cacheKey(
    detail: ExchangeDetail,
    side: BodySide,
  ): { key: string; own: string; request: string; early: boolean } {
    const id = detail.summary.id;
    const info = side === 'request' ? detail.requestBody : detail.responseBody;
    // A response's request body: its values are learned first, as cut if it ended early.
    const request =
      side === 'response'
        ? `${detail.requestBody?.size ?? 0}:${detail.requestBody?.incomplete === true ? 'early' : ''}:${this.backend.bodySerial(id, 'request') ?? ''}`
        : '';
    // Whether its connection closed before it ended, which makes it masked as cut: over HTTP/2 a
    // body can be recorded whole, then marked as ended early a moment later.
    const early = info?.incomplete === true;
    const key = `${id}:${side}:${info?.size ?? 0}:${early ? 'early' : ''}:${this.backend.bodySerial(id, side) ?? ''}:${request}`;
    return { key, own: JSON.stringify(this.backend.part(detail)), request, early };
  }

  private startMask(key: string, own: string, detail: ExchangeDetail, side: BodySide): CachedBody {
    const entry: CachedBody = { id: detail.summary.id, own, pending: this.maskBody(detail, side) };
    // Replacing: the newest last, so the oldest goes first.
    this.bodies.delete(key);
    this.bodies.set(key, entry);
    // A few at a time: they can be megabytes each.
    while (this.bodies.size > 4) this.bodies.delete(this.bodies.keys().next().value!);
    // One that can't be used again isn't kept.
    entry.pending.then(
      ({ stamp }) => {
        if (stamp === undefined) this.drop(key, entry);
      },
      () => this.drop(key, entry),
    );
    return entry;
  }

  /** Drops a cached body, unless another read has replaced it already. */
  private drop(key: string, entry: CachedBody): void {
    if (this.bodies.get(key) === entry) this.bodies.delete(key);
  }

  private async stampNow(): Promise<string | undefined> {
    try {
      return await this.backend.stamp();
    } catch {
      return undefined;
    }
  }

  private async maskBody(
    detail: ExchangeDetail,
    side: BodySide,
  ): Promise<{ body: MaskedBodyText; stamp?: string }> {
    // Whether it's cut short, besides being read only in part: kept only in part, its connection
    // closed before it ended, or an imported file says so. From the detail the body is masked with. If it's marked as ended early
    // meanwhile, freshBody masks it again.
    const info = side === 'request' ? detail.requestBody : detail.responseBody;
    const short = cutShort(info);
    let read;
    try {
      read = await this.backend.body(detail, side);
    } catch (error) {
      if (error instanceof ReadError) throw error;
      throw new ReadError('Couldn’t read that body.');
    }
    if (!read) return { body: { kind: 'none' } };
    return {
      body: this.shownBody(read.content, short),
      ...(read.stamp !== undefined ? { stamp: read.stamp } : {}),
    };
  }

  private shownBody(content: import('../../shared/api').BodyContent, short: boolean): MaskedBodyText {
    const m = content.masked;
    if (!m) throw new ReadError('Couldn’t check that body for secrets.');
    if ('hidden' in m) return { kind: 'hidden', reason: m.hidden, size: content.size };
    if (m.text === undefined)
      return {
        kind: 'binary',
        size: content.size,
        ...(content.contentType ? { contentType: content.contentType } : {}),
        ...(m.full ? { note: FULL_NOTE } : {}),
      };
    return {
      kind: 'text',
      text: m.text.replace(/^\uFEFF/, ''),
      size: content.size,
      cut: content.truncated || short,
      ...(content.contentType ? { contentType: content.contentType } : {}),
      ...(m.full ? { full: true as const } : {}),
    };
  }

  private exchange(id: string): ExchangeDetail {
    const detail = typeof id === 'string' ? this.backend.detail(id) : undefined;
    if (!detail) throw new ReadError('No such exchange: it may have been cleared, or the id is wrong.');
    return detail;
  }
}

/** A body masked for agents, and what it was masked with. */
interface CachedBody {
  id: string;
  /** The exchange's own values (JSON), as the worker was given them. */
  own: string;
  pending: Promise<{ body: MaskedBodyText; stamp?: string }>;
}

type MaskedBodyText =
  | { kind: 'none' }
  | { kind: 'hidden'; reason: string; size: number }
  | { kind: 'binary'; size: number; contentType?: string; note?: string }
  | { kind: 'text'; text: string; size: number; cut: boolean; contentType?: string; full?: true };

export type BodySlice =
  | Exclude<MaskedBodyText, { kind: 'text' }>
  | {
      kind: 'text';
      contentType?: string;
      /** Bytes on the wire. */
      size: number;
      totalChars: number;
      offset: number;
      text: string;
      more?: true;
      /** Only the start of this body is here: it was too large, or its connection closed before it ended. */
      cut?: true;
      /** FULL_NOTE, if Wirescry's list of values seen was full. */
      note?: string;
    };

export interface AgentMessages {
  total: number;
  dropped: number;
  messages: Array<{
    index: number;
    fromClient: boolean;
    time: number;
    size: number;
    text?: string;
    binary?: true;
    hidden?: string;
    cut?: true;
    /** A client's message sent after the server had closed, so the server never got it. */
    notPassedOn?: true;
  }>;
  /** FULL_NOTE, if Wirescry's list of values seen was full. */
  note?: string;
}

export interface AgentEvents {
  total: number;
  receiving: boolean;
  items: Array<Record<string, unknown>>;
  note?: string;
  full?: true;
}

function itemOf(item: SseItem): Record<string, unknown> {
  if (item.kind === 'comment') return { index: item.index, comment: item.text };
  if (item.kind === 'retry') return { index: item.index, retryMs: item.ms };
  return {
    index: item.index,
    type: item.type,
    data: item.data,
    ...(item.id !== undefined ? { id: item.id } : {}),
    ...(item.cut ? { cut: true } : {}),
  };
}

function numbersOf(timing: object): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(timing)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  return out;
}

/** A summary carrying the masked strings, for the query to match what the agent would see. */
function asSummary(raw: ExchangeSummary, shown: AgentSummary): ExchangeSummary {
  return {
    id: raw.id,
    // As shown: a method can hold a known value, and search mustn't confirm one.
    method: shown.method,
    protocol: raw.protocol,
    httpVersion: raw.httpVersion,
    host: shown.host,
    path: shown.path,
    url: shown.url,
    startedAt: raw.startedAt,
    ...(raw.status !== undefined ? { status: raw.status } : {}),
    ...(shown.statusText !== undefined ? { statusMessage: shown.statusText } : {}),
    ...(shown.contentType !== undefined ? { contentType: shown.contentType } : {}),
    ...(raw.responseSize !== undefined ? { responseSize: raw.responseSize } : {}),
    ...(raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {}),
    ...(raw.failure && shown.failure
      ? {
          failure: {
            kind: raw.failure.kind,
            code: shown.failure.code,
            message: shown.failure.message,
            ...(shown.failure.detail !== undefined ? { detail: shown.failure.detail } : {}),
          } as ExchangeSummary['failure'],
        }
      : {}),
    ...(raw.websocket ? { websocket: true } : {}),
    ...(raw.grpc ? { grpc: true as const } : {}),
    ...(raw.grpcStatus !== undefined ? { grpcStatus: raw.grpcStatus } : {}),
    ...(raw.grpcDeadlineExceeded ? { grpcDeadlineExceeded: true as const } : {}),
    // No label, so a search can't test what a rule's label says.
    ...(shown.handledByRule ? { handledBy: { ...raw.handledBy!, label: '' } } : {}),
  };
}
