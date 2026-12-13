import type { WebSocketMessage } from '../shared/api';

export interface WebSocketStoreOptions {
  /** Bytes of content kept per message; the rest is counted but dropped. */
  maxMessageBytes?: number;
  /** Total bytes of content kept across all connections; the oldest messages go first. */
  maxTotalBytes?: number;
  /**
   * Messages kept across all connections, however small; the oldest go first. Each costs a few
   * hundred bytes besides its content, so tiny or empty ones must be limited by number too.
   */
  maxMessages?: number;
}

interface StoredMessage extends WebSocketMessage {
  content: Buffer;
}

interface Connection {
  /** Kept messages from `start` on; those before it were dropped and wait to be compacted away. */
  messages: StoredMessage[];
  /** Where the kept messages start in `messages`. */
  start: number;
  /** Messages dropped from the start of this connection to stay under the budget. */
  dropped: number;
  /** Index the next message gets. */
  next: number;
  /** Deleted: its entries in `order` are dead. */
  gone: boolean;
}

/** Dropped messages a connection holds on to before they're removed in one go. */
const COMPACT_AFTER = 1024;
/** Dead entries the order list holds on to before they're removed in one go. */
const COMPACT_ORDER_AFTER = 10_000;
/**
 * The content of an empty message, and what a dropped or deleted message's content becomes:
 * entries in `order` and dropped messages not yet compacted away still point at the message, so
 * its content goes now rather than then. Shared, so never written to.
 */
const EMPTY = Buffer.alloc(0);

/**
 * WebSocket messages per connection, kept in memory within a byte budget. Each
 * message is numbered from 0 for its connection, so the UI can ask for the ones
 * after the last it has.
 */
export class WebSocketStore {
  private readonly connections = new Map<string, Connection>();
  /**
   * All stored messages oldest first, for evicting across connections. Entries before
   * `orderStart` were dropped; after it, those of deleted connections are dead too.
   */
  private readonly order: Array<{ connection: Connection; message: StoredMessage }> = [];
  private orderStart = 0;
  /** Entries from `orderStart` on whose connection was deleted. */
  private deadAfterStart = 0;
  private totalBytes = 0;
  /** Messages kept across all connections. */
  private totalMessages = 0;
  private readonly maxMessageBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxMessages: number;

  constructor(options: WebSocketStoreOptions = {}) {
    this.maxMessageBytes = options.maxMessageBytes ?? 64 * 1024;
    this.maxTotalBytes = options.maxTotalBytes ?? 64 * 1024 * 1024;
    // 300-byte messages fill the 64 MB at about 224,000: only those under about 270 bytes meet this first.
    this.maxMessages = options.maxMessages ?? 250_000;
  }

  add(
    exchangeId: string,
    message: {
      fromClient: boolean;
      content: Uint8Array;
      isBinary: boolean;
      time: number;
      cut?: boolean;
      notPassedOn?: boolean;
    },
  ): WebSocketMessage {
    let connection = this.connections.get(exchangeId);
    if (!connection) {
      connection = { messages: [], start: 0, dropped: 0, next: 0, gone: false };
      this.connections.set(exchangeId, connection);
    }
    // A copy of its own: Buffer.from puts small copies in a shared 8 KB slab, which one message
    // still kept would hold on to after all the others in it are dropped or deleted.
    const part = message.content.subarray(0, this.maxMessageBytes);
    const kept = part.length === 0 ? EMPTY : Buffer.allocUnsafeSlow(part.length);
    kept.set(part);
    const stored: StoredMessage = {
      index: connection.next++,
      fromClient: message.fromClient,
      isBinary: message.isBinary,
      time: message.time,
      size: message.content.length,
      content: kept,
      // Cut here, or imported marked as cut: only its start is kept either way.
      ...(message.content.length > kept.length || message.cut === true ? { cut: true as const } : {}),
      ...(message.fromClient && message.notPassedOn === true ? { notPassedOn: true as const } : {}),
    };
    connection.messages.push(stored);
    this.order.push({ connection, message: stored });
    this.totalBytes += kept.length;
    this.totalMessages++;
    this.evict();
    // As a WebSocketMessage: its content is the store's, emptied once dropped or deleted.
    return stored;
  }

  /** Messages after `afterIndex` (or from the start), up to `limit`, with their content. */
  get(
    exchangeId: string,
    afterIndex = -1,
    limit = 500,
  ): { messages: Array<WebSocketMessage & { base64: string }>; dropped: number; total: number } {
    const connection = this.connections.get(exchangeId);
    if (!connection) return { messages: [], dropped: 0, total: 0 };
    // Kept messages are numbered on from `dropped`, one after another, so the first one wanted
    // is found by its number rather than by looking through them all.
    const first = Math.max(connection.dropped, Math.floor(afterIndex) + 1);
    const from = Number.isNaN(first)
      ? connection.messages.length
      : connection.start + (first - connection.dropped);
    const wanted =
      limit >= 0
        ? connection.messages.slice(from, from + limit)
        : connection.messages.slice(from).slice(0, limit);
    const messages = wanted.map(({ content, ...m }) => ({ ...m, base64: content.toString('base64') }));
    return { messages, dropped: connection.dropped, total: connection.next };
  }

  /**
   * The messages with these indices that are still kept, in order, with their content. Messages
   * go only from the start, so one below `dropped` is gone for good.
   */
  pick(
    exchangeId: string,
    indices: readonly number[],
  ): { messages: Array<WebSocketMessage & { base64: string }>; dropped: number; total: number } {
    const connection = this.connections.get(exchangeId);
    if (!connection) return { messages: [], dropped: 0, total: 0 };
    const messages: Array<WebSocketMessage & { base64: string }> = [];
    for (const index of indices) {
      // Kept messages are numbered on from `dropped`, one after another.
      const at = index - connection.dropped;
      const stored = at >= 0 ? connection.messages[connection.start + at] : undefined;
      if (stored?.index !== index) continue;
      const { content, ...m } = stored;
      messages.push({ ...m, base64: content.toString('base64') });
    }
    return { messages, dropped: connection.dropped, total: connection.next };
  }

  count(exchangeId: string): number {
    return this.connections.get(exchangeId)?.next ?? 0;
  }

  delete(exchangeId: string): void {
    const connection = this.connections.get(exchangeId);
    if (!connection) return;
    for (let i = connection.start; i < connection.messages.length; i++) {
      const message = connection.messages[i]!;
      this.totalBytes -= message.content.length;
      message.content = EMPTY;
    }
    // Its kept messages' entries in `order` are dead now: skipped when evicting, removed when
    // compacting. Those of messages it dropped are before `orderStart` already.
    this.deadAfterStart += connection.messages.length - connection.start;
    this.totalMessages -= connection.messages.length - connection.start;
    connection.gone = true;
    connection.messages = [];
    this.connections.delete(exchangeId);
    this.compactOrder();
  }

  clear(): void {
    this.connections.clear();
    this.order.length = 0;
    this.orderStart = 0;
    this.deadAfterStart = 0;
    this.totalBytes = 0;
    this.totalMessages = 0;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  /** Messages a connection still holds, dropped ones not yet removed included. For tests. */
  held(exchangeId: string): number {
    return this.connections.get(exchangeId)?.messages.length ?? 0;
  }

  /**
   * What the store as a whole still holds, for tests: entries in the order list, bytes of content
   * reachable from it or from any connection, and dead entries after `orderStart`, both as
   * counted and as found. Walks everything.
   */
  holding(): {
    entries: number;
    contentBytes: number;
    /** Contents in a buffer bigger than themselves, as Buffer.from's shared slabs are. */
    inSharedBuffers: number;
    deadCounted: number;
    deadFound: number;
  } {
    const contents = new Set<Buffer>();
    let deadFound = 0;
    for (let i = 0; i < this.order.length; i++) {
      const { connection, message } = this.order[i]!;
      contents.add(message.content);
      if (i >= this.orderStart && connection.gone) deadFound++;
    }
    for (const connection of this.connections.values()) {
      for (const message of connection.messages) contents.add(message.content);
    }
    let contentBytes = 0;
    let inSharedBuffers = 0;
    for (const content of contents) {
      contentBytes += content.length;
      if (content.buffer.byteLength > content.length) inSharedBuffers++;
    }
    return {
      entries: this.order.length,
      contentBytes,
      inSharedBuffers,
      deadCounted: this.deadAfterStart,
      deadFound,
    };
  }

  private evict(): void {
    while (
      (this.totalBytes > this.maxTotalBytes || this.totalMessages > this.maxMessages) &&
      this.orderStart < this.order.length
    ) {
      const { connection, message } = this.order[this.orderStart++]!;
      if (connection.gone) {
        this.deadAfterStart--;
        continue;
      }
      // Moved past rather than shifted off: shifting moves every message kept after it, and with
      // hundreds of thousands kept, each message added took milliseconds.
      connection.start++;
      connection.dropped++;
      this.totalBytes -= message.content.length;
      this.totalMessages--;
      message.content = EMPTY;
      if (connection.start >= COMPACT_AFTER && connection.start * 2 >= connection.messages.length) {
        connection.messages.splice(0, connection.start);
        connection.start = 0;
      }
    }
    this.compactOrder();
  }

  /**
   * Removes the order list's dead entries in one go once there are enough of them and they're half
   * or more, so it doesn't grow forever, even with connections deleted while under the budget.
   * Each entry dies once and is then removed once, so the cost per message stays constant on average.
   */
  private compactOrder(): void {
    const dead = this.orderStart + this.deadAfterStart;
    if (dead <= COMPACT_ORDER_AFTER || dead * 2 < this.order.length) return;
    let kept = 0;
    for (let i = this.orderStart; i < this.order.length; i++) {
      const entry = this.order[i]!;
      if (!entry.connection.gone) this.order[kept++] = entry;
    }
    this.order.length = kept;
    this.orderStart = 0;
    this.deadAfterStart = 0;
  }
}
