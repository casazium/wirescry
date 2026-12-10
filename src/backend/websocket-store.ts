import type { WebSocketMessage } from '../shared/api';

export interface WebSocketStoreOptions {
  /** Bytes of content kept per message; the rest is counted but dropped. */
  maxMessageBytes?: number;
  /** Total bytes of content kept across all connections; the oldest messages go first. */
  maxTotalBytes?: number;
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
}

/** Dropped messages a connection holds on to before they're removed in one go. */
const COMPACT_AFTER = 1024;

/**
 * WebSocket messages per connection, kept in memory within a byte budget. Each
 * message is numbered from 0 for its connection, so the UI can ask for the ones
 * after the last it has.
 */
export class WebSocketStore {
  private readonly connections = new Map<string, Connection>();
  /** All stored messages oldest first, for evicting across connections. */
  private readonly order: Array<{ id: string; message: StoredMessage }> = [];
  private orderStart = 0;
  private totalBytes = 0;
  private readonly maxMessageBytes: number;
  private readonly maxTotalBytes: number;

  constructor(options: WebSocketStoreOptions = {}) {
    this.maxMessageBytes = options.maxMessageBytes ?? 64 * 1024;
    this.maxTotalBytes = options.maxTotalBytes ?? 64 * 1024 * 1024;
  }

  add(
    exchangeId: string,
    message: { fromClient: boolean; content: Uint8Array; isBinary: boolean; time: number; cut?: boolean },
  ): WebSocketMessage {
    let connection = this.connections.get(exchangeId);
    if (!connection) {
      connection = { messages: [], start: 0, dropped: 0, next: 0 };
      this.connections.set(exchangeId, connection);
    }
    const kept = Buffer.from(message.content.subarray(0, this.maxMessageBytes));
    const stored: StoredMessage = {
      index: connection.next++,
      fromClient: message.fromClient,
      isBinary: message.isBinary,
      time: message.time,
      size: message.content.length,
      content: kept,
      // Cut here, or imported marked as cut: only its start is kept either way.
      ...(message.content.length > kept.length || message.cut === true ? { cut: true as const } : {}),
    };
    connection.messages.push(stored);
    this.order.push({ id: exchangeId, message: stored });
    this.totalBytes += kept.length;
    this.evict();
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
      this.totalBytes -= connection.messages[i]!.content.length;
    }
    this.connections.delete(exchangeId);
    // Entries in `order` for this connection are skipped when evicting.
  }

  clear(): void {
    this.connections.clear();
    this.order.length = 0;
    this.orderStart = 0;
    this.totalBytes = 0;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  /** Messages a connection still holds, dropped ones not yet removed included. For tests. */
  held(exchangeId: string): number {
    return this.connections.get(exchangeId)?.messages.length ?? 0;
  }

  private evict(): void {
    while (this.totalBytes > this.maxTotalBytes && this.orderStart < this.order.length) {
      const { id, message } = this.order[this.orderStart++]!;
      const connection = this.connections.get(id);
      if (!connection || connection.messages[connection.start] !== message) continue; // Already deleted.
      // Moved past rather than shifted off: shifting moves every message kept after it, and with
      // hundreds of thousands kept, each message added took milliseconds.
      connection.start++;
      connection.dropped++;
      this.totalBytes -= message.content.length;
      if (connection.start >= COMPACT_AFTER && connection.start * 2 >= connection.messages.length) {
        connection.messages.splice(0, connection.start);
        connection.start = 0;
      }
    }
    // Compact the order list now and then, so it doesn't grow forever.
    if (this.orderStart > 10_000 && this.orderStart > this.order.length / 2) {
      this.order.splice(0, this.orderStart);
      this.orderStart = 0;
    }
  }
}
