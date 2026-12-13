import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  BodyContent,
  FormattedBody,
  MaskedBody,
  WebSocketMessage,
  WebSocketMessages,
} from '../../shared/api';
import type { Command } from './api-client';
import { BodyView } from './BodyView';
import { Marked } from './hidden-marks';
import { previewOf } from './hidden-text';
import { base64ToBytes, bytesToText, formatBytes, looksLikeText } from './bytes';
import type { Asked } from './remask';
import { KnownSecrets, maskMessage, SecretsHidden } from './secrets';
import type { EntryText, StreamCovered } from './stream-remask';
import { useStreamRemask } from './useStreamRemask';
import { messageCut } from '../../shared/message-cut';

/** The UI keeps at most this many messages per connection; older ones are still in the backend. */
const MAX_SHOWN = 2000;

type Message = WebSocketMessage & {
  base64: string;
  text?: string;
  /** With Hide Secrets on: how the backend masked it (see BodyContent's `masked`). */
  masked?: MaskedBody;
};
type Direction = 'all' | 'sent' | 'received';

interface Props {
  exchangeId: string;
  /** Messages the backend has seen; a change means there are new ones to fetch. */
  messageCount: number;
  send(command: Command): Promise<unknown>;
}

function formatTime(ms: number): string {
  return ms < 1000 ? `+${ms} ms` : `+${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

/** Whether text is JSON (a message wholly redacted reads `[redacted]`, which isn't). */
function parsesAsJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

const NOT_FORMATTED: () => Promise<FormattedBody> = () =>
  Promise.resolve({ ok: false, reason: 'not available for WebSocket messages' });

/** A message from the backend as shown: masked (its text from the backend), or as it is. */
function shownMessage(m: WebSocketMessages['messages'][number], hideSecrets: boolean): Message {
  // Masked: its text from the backend, never the bytes (which have secrets overwritten).
  if (hideSecrets) {
    const masked = m.masked ?? { hidden: 'Couldn’t check this message for secrets.' };
    // Binary shows as binary, as it does with the switch off; BodyView has the text.
    const text =
      m.isBinary || 'hidden' in masked || masked.text === undefined
        ? undefined
        : looksLikeText(masked.text.replace(/^\uFEFF/, ''));
    return { ...m, masked, ...(text !== undefined ? { text } : {}) };
  }
  const text = m.isBinary ? undefined : bytesToText(base64ToBytes(m.base64));
  return { ...m, text };
}

/** Which of the stream's values an answer's messages were masked with (stream-remask.ts). */
function coveredBy(result: WebSocketMessages): StreamCovered | undefined {
  return result.learned && { id: result.learned.id, covered: result.learned.covered };
}

/** What of a masked message is shown, for looking a new value up in (stream-remask.ts). */
function shownText(m: Message): EntryText {
  const masked = m.masked;
  if (!masked || 'hidden' in masked) return { kind: 'none' };
  // Shown as text only when it reads as text; otherwise as bytes, in the Hex view.
  if (masked.text !== undefined) {
    // Text with NULs: the backend checked it byte for byte, and NULs break up what's looked for here.
    if (masked.text.includes('\0')) return { kind: 'unknown' };
    // The stored message's cut: m.base64 is the masked copy, which can be shorter or longer.
    return { kind: 'text', text: masked.text, cut: m.cut === true };
  }
  // One character per byte.
  const bytes = atob(m.base64);
  // Text the backend read in another encoding: UTF-16's NULs can't be read here.
  if (!masked.binary && bytes.includes('\0')) return { kind: 'unknown' };
  // The stored message's cut, as for text: an imported one marked cut keeps its whole size.
  return { kind: 'bytes', text: bytes, cut: m.cut === true };
}

/**
 * Whether an answer asked for again hides less than the message shown: a span hidden before that
 * isn't inside one hidden now. It happens when the worker lost what the stream's earlier messages
 * taught and couldn't be taught them all again.
 */
function hidesLess(shown: Message, answer: Message): boolean {
  const before = shown.masked;
  const now = answer.masked;
  if (!before || 'hidden' in before || !now || 'hidden' in now) return false;
  return before.ranges.some(([start, end]) => !now.ranges.some(([s, e]) => s <= start && end <= e));
}

/** Live list of a WebSocket connection's messages, with the selected message's content. */
export function WebSocketMessagesView({ exchangeId, messageCount, send }: Props): React.JSX.Element {
  // Read once: the view is mounted afresh when the switch changes (DetailPane keys it), so nothing
  // fetched one way is shown the other.
  const [hideSecrets] = useState(useContext(SecretsHidden));
  const masking = useContext(KnownSecrets);
  const [messages, setMessagesState] = useState<Message[]>([]);
  // The list as last set, for answers to read at once (an answer replaces only what's still there).
  const list = useRef<Message[]>([]);
  const setMessages = (next: Message[]): void => {
    list.current = next;
    setMessagesState(next);
  };
  const [error, setError] = useState<string>();
  const [direction, setDirection] = useState<Direction>('all');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<number>();
  const [fetches, setFetches] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const lastIndex = useRef(-1);
  const loading = useRef(false);

  // With the switch on: messages a value learned since they were masked may show in are held back
  // and asked for again by index (useStreamRemask).
  const again = async (indices: number[], asked: Asked): Promise<boolean> => {
    const remask = remasking.remask!;
    let result: WebSocketMessages;
    try {
      result = (await send({
        command: 'getWebSocketMessages',
        exchangeId,
        indices,
        mask: true,
        learnedSince: remask.learnAsk(),
      })) as WebSocketMessages;
    } catch {
      // Still held; asked for again later.
      remask.failed(indices);
      return false;
    }
    // What the stream taught, before the answers are put: they were masked with it.
    remask.learn(result.learned);
    const stream = coveredBy(result);
    // Messages go only from the start: one below `dropped` is gone for good.
    const gone = new Set(indices.filter((i) => i < result.dropped));
    const answers = new Map<number, Message>();
    for (const m of result.messages) {
      // Couldn't be checked this time: still held, asked for again.
      if (m.masked && 'hidden' in m.masked && m.masked.again) continue;
      answers.set(m.index, shownMessage(m, true));
    }
    const next = list.current.flatMap((m) => {
      if (gone.has(m.index)) return [];
      const answer = answers.get(m.index);
      if (!answer) return [m];
      // Hides less than what's shown: what's shown stays, held as left.
      if (hidesLess(m, answer)) {
        remask.keepLeft(m.index);
        return [m];
      }
      remask.put(m.index, shownText(answer), asked, stream, true);
      return [answer];
    });
    remask.drop(gone);
    remask.failed(indices.filter((i) => !gone.has(i) && !answers.has(i)));
    setMessages(next);
    remasking.changed();
    return answers.size > 0 || gone.size > 0;
  };
  const remasking = useStreamRemask({ hideSecrets, masking, again });
  const { remask, askedNow, changed } = remasking;

  // Fetch messages newer than the last one we have whenever the count goes up. A count that
  // rises while a fetch is out is fetched once that one's messages are in. (DetailPane gives
  // each connection its own view, so an answer is never for another connection.)
  useEffect(() => {
    if (loading.current || messageCount <= lastIndex.current + 1) return;
    loading.current = true;
    // The values known as it's sent: what its messages are masked with, at most.
    const asked = hideSecrets ? askedNow() : undefined;
    const learnedSince = remask?.learnAsk();
    send({
      command: 'getWebSocketMessages',
      exchangeId,
      after: lastIndex.current,
      ...(hideSecrets ? { mask: true } : {}),
      ...(learnedSince ? { learnedSince } : {}),
    }).then(
      (value) => {
        loading.current = false;
        const result = value as WebSocketMessages;
        const added: Message[] = result.messages.map((m) => shownMessage(m, hideSecrets));
        const last = added.at(-1);
        if (last) lastIndex.current = last.index;
        const all = [...list.current, ...added];
        const kept = all.slice(-MAX_SHOWN);
        if (remask && asked) {
          remask.drop(all.slice(0, all.length - kept.length).map((m) => m.index));
          // What the stream taught, before the new messages are put: they were masked with it.
          remask.learn(result.learned);
          const stream = coveredBy(result);
          const first = kept[0]?.index ?? 0;
          for (const m of added) if (m.index >= first) remask.put(m.index, shownText(m), asked, stream);
          // One may be held: asked for again.
          changed();
        }
        setMessages(kept);
        // Look again, for any that arrived meanwhile; only after new ones, so it can't loop.
        if (added.length > 0) setFetches((n) => n + 1);
      },
      (e: Error) => {
        loading.current = false;
        // Masked when shown, with the values known then.
        setError(e.message);
      },
    );
  }, [exchangeId, messageCount, send, fetches, hideSecrets, remask, askedNow, changed]);

  // Why a message isn't shown for now: held back while a value learned since it was masked may
  // show in it, or while the window doesn't have every value (as headers and bodies are).
  const heldAs = (m: Message): 'checking' | 'left' | 'unchecked' | undefined => {
    if (!remask || !m.masked || 'hidden' in m.masked) return undefined;
    return masking.covered ? remask.heldAs(m.index) : 'checking';
  };

  const shown = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return messages.filter((m) => {
      if (direction === 'sent' && !m.fromClient) return false;
      if (direction === 'received' && m.fromClient) return false;
      if (words.length === 0) return true;
      // A held message never matches: a search mustn't tell which one holds a secret.
      if (heldAs(m)) return false;
      const text = (m.text ?? '').toLowerCase();
      return words.every((w) => text.includes(w));
    });
    // heldAs reads the remask state, which its `changes` and `masking.covered` stand for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, direction, search, remask?.changes, masking.covered, remask]);

  // Follow the newest message, not the count: once the list is full, the count stays the same.
  const newest = shown.at(-1)?.index;
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [newest]);

  const current = messages.find((m) => m.index === selected);
  // One object per message, so the detail keeps its view while the list redraws.
  const content: BodyContent | undefined = useMemo(
    () =>
      current && {
        base64: current.base64,
        size: current.size,
        contentType: current.isBinary
          ? 'application/octet-stream'
          : current.text !== undefined && /^\s*[[{]/.test(current.text) && parsesAsJson(current.text)
            ? 'application/json'
            : 'text/plain',
        // Masked, base64 is the masked copy: only the stored message's cut says.
        truncated: current.masked
          ? current.cut === true
          : messageCut(current, base64ToBytes(current.base64).length),
        ...(current.masked ? { masked: current.masked } : {}),
      },
    [current],
  );
  const currentHeld = current && heldAs(current);
  // Those not in the list: dropped by the backend, trimmed here, or gone when asked for again.
  const hidden = Math.max(0, messageCount - messages.length);

  return (
    <section className="ws">
      <h2>Messages ({messageCount.toLocaleString()})</h2>
      <div className="ws-controls">
        {(['all', 'sent', 'received'] as const).map((d) => (
          <button
            key={d}
            type="button"
            className={`chip ${direction === d ? 'active' : ''}`}
            onClick={() => setDirection(d)}
          >
            {d === 'all' ? 'All' : d === 'sent' ? '↑ Sent' : '↓ Received'}
          </button>
        ))}
        <input
          type="search"
          className="search small"
          placeholder="Search messages"
          aria-label="Search messages"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {error && (
        <p className="note error" role="alert">
          {hideSecrets ? maskMessage(error, masking) : error}
        </p>
      )}
      {hidden > 0 && (
        <p className="note">
          {hidden.toLocaleString()} earlier {hidden === 1 ? 'message isn’t' : 'messages aren’t'} shown, to
          keep memory use down.
        </p>
      )}
      <div
        className="ws-list"
        ref={listRef}
        role="list"
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
        }}
      >
        {shown.map((m) => (
          <div
            key={m.index}
            role="listitem"
            data-testid="ws-message"
            className={`ws-row ${m.fromClient ? 'sent' : 'received'}${m.notPassedOn ? ' not-passed-on' : ''} ${m.index === selected ? 'selected' : ''}`}
            onClick={() => setSelected(m.index === selected ? undefined : m.index)}
          >
            <span
              className="ws-dir"
              title={
                m.notPassedOn
                  ? 'Sent by the client, but not passed on: the server had already closed'
                  : m.fromClient
                    ? 'Sent by the client'
                    : 'Received from the server'
              }
            >
              {m.fromClient ? '↑' : '↓'}
            </span>
            <span className="ws-preview">
              {m.notPassedOn && (
                <span
                  className="ws-not-passed-on"
                  title="The server had already closed, so this didn’t reach it."
                >
                  Not passed on
                </span>
              )}
              {m.masked && 'hidden' in m.masked ? (
                `Hidden: ${m.masked.hidden}`
              ) : heldAs(m) === 'checking' ? (
                'Hiding secrets…'
              ) : heldAs(m) === 'left' ? (
                'Hidden: it holds a value Wirescry knows but couldn’t hide in it.'
              ) : heldAs(m) === 'unchecked' ? (
                'Hidden: Couldn’t check this message for secrets.'
              ) : m.isBinary || m.text === undefined ? (
                `Binary, ${formatBytes(m.size)}`
              ) : (
                <Marked text={previewOf(m.text, 200)} />
              )}
            </span>
            <span className="ws-size">{formatBytes(m.size)}</span>
            <span className="ws-time">{formatTime(m.time)}</span>
          </div>
        ))}
        {messageCount === 0 && <p className="muted">No messages yet.</p>}
      </div>
      {content && (
        <div className="ws-detail">
          <BodyView
            key={current!.index}
            content={content}
            format={NOT_FORMATTED}
            held={currentHeld}
            noun="message"
          />
        </div>
      )}
    </section>
  );
}
