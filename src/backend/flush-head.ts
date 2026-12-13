import http from 'node:http';

/** Node's own parts of an HTTP/1 message that flushHeaders() uses. */
interface NodeOutgoing {
  _header?: string | null;
  outputData?: Array<{ data: unknown; encoding?: BufferEncoding | null }>;
  _implicitHeader(): void;
  _send(data: string, encoding: BufferEncoding): boolean;
}

/**
 * Has a head Node queued as it built a request (with Expect: 100-continue, Node sends the head at
 * once, as UTF-8) sent one byte to a character instead, if it's still waiting for a socket.
 */
export function keepQueuedHeadAsSent(message: http.OutgoingMessage): void {
  const node = message as unknown as Partial<NodeOutgoing>;
  for (const queued of node.outputData ?? []) {
    if (queued.data === node._header && !queued.encoding) queued.encoding = 'latin1';
  }
}

/**
 * Sends an HTTP/1 head now, as `flushHeaders()` does, but one byte to a character (latin1), as Node
 * sends a head with `end()` or a body. Node reads each header byte in as one character, and
 * `flushHeaders()` sends the head as UTF-8, so every byte from 0x80 to 0xFF it passed on went out as
 * two. The Mockttp patch part "early heads as latin1" does the same inside Mockttp.
 */
export function flushHeadAsSent(message: http.OutgoingMessage): void {
  const node = message as unknown as Partial<NodeOutgoing>;
  if (typeof node._implicitHeader !== 'function' || typeof node._send !== 'function') {
    message.flushHeaders();
    return;
  }
  if (!node._header) node._implicitHeader();
  keepQueuedHeadAsSent(message);
  node._send('', 'latin1');
}
