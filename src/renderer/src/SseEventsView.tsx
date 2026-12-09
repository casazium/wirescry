import { memo, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { SseEventsView as View, StreamLearned } from '../../shared/api';
import { REDACTED } from '../../shared/redact';
import type { SseItem } from '../../shared/sse';
import type { Command } from './api-client';
import { Marked } from './hidden-marks';
import { previewOf } from './hidden-text';
import type { Asked } from './remask';
import { KnownSecrets, maskMessage, SecretsHidden } from './secrets';
import type { EntryText, StreamCovered } from './stream-remask';
import { useStreamRemask } from './useStreamRemask';

/** Items kept in view: the newest. */
const MAX_SHOWN = 2000;
/** How often to look for more while the stream is going. */
const EVERY_MS = 1000;
/** Characters of an event's data shown at first; the rest with Show all. */
const PREVIEW_CHARS = 4096;

interface Props {
  exchangeId: string;
  /** Still arriving: look for more as it grows, and every second. */
  responding: boolean;
  /** Bytes so far; a change means there may be new events. */
  received: number | undefined;
  /** The finished body's size; a change means it has ended (look once more). */
  size: number | undefined;
  send(command: Command): Promise<unknown>;
}

/** Which of the stream's values an answer's items were masked with (stream-remask.ts). */
function coveredBy(learned: StreamLearned | undefined): StreamCovered | undefined {
  return learned && { id: learned.id, covered: learned.covered };
}

/** What of a masked item is shown, for looking a new value up in (stream-remask.ts). */
function itemText(item: SseItem): EntryText {
  if (item.kind === 'retry' || item.unchecked) return { kind: 'none' };
  if (item.kind === 'comment') return { kind: 'text', text: item.text, cut: false };
  // Its data last, so a cut end is the text's end.
  return { kind: 'text', text: `${item.type}\n${item.id ?? ''}\n${item.data}`, cut: item.cut === true };
}

/** An item's texts, each as it's shown. */
function textsOf(item: SseItem): string[] {
  if (item.kind === 'retry') return [];
  if (item.kind === 'comment') return [item.text];
  return [item.type, item.id ?? '', item.data];
}

/**
 * Whether an answer asked for again hides less than the item shown: a piece of one of its texts
 * left showing (between two `[redacted]`) that isn't one piece of what's shown, so it shows text
 * that was hidden. It happens when the worker lost what the stream's earlier items taught and
 * couldn't be taught them all again (only the newest are kept).
 */
function hidesLess(shown: SseItem, answer: SseItem): boolean {
  const before = textsOf(shown);
  return textsOf(answer).some((text, i) => {
    const pieces = (before[i] ?? '').split(REDACTED);
    return text.split(REDACTED).some((piece) => !pieces.some((p) => p.includes(piece)));
  });
}

/** A Server-Sent Events stream's events, as they arrive and after it ends. Mount one per exchange (key it by id). */
export function SseEventsView({ exchangeId, responding, received, size, send }: Props): React.JSX.Element {
  // Read once: the view is mounted afresh when the switch changes (DetailPane keys it).
  const [hideSecrets] = useState(useContext(SecretsHidden));
  const masking = useContext(KnownSecrets);
  const [shown, setShown] = useState<{ view: View; items: SseItem[] } | undefined>();
  const [error, setError] = useState<string>();
  const poll = useRef<() => void>(() => undefined);
  // Items asked for again by index (useStreamRemask), in turn with the looks.
  const again = useRef<(indices: number[], asked: Asked) => Promise<boolean>>(() => Promise.resolve(false));
  const remasking = useStreamRemask({
    hideSecrets,
    masking,
    again: (indices, asked) => again.current(indices, asked),
  });
  const { remask, revision, askedNow, changed } = remasking;
  const listRef = useRef<HTMLOListElement>(null);
  // Follow new items, as long as the list is scrolled to its end (it starts there).
  const atEnd = useRef(true);

  useEffect(() => {
    let active = true;
    let busy = false;
    let more = false;
    let serial: number | undefined;
    let items: SseItem[] = [];
    let last: View | undefined;
    let restarted = false;
    // One look or ask at a time, each after the one before.
    let lock: Promise<void> = Promise.resolve();
    const inTurn = <T,>(run: () => Promise<T>): Promise<T> => {
      const next = lock.then(run);
      lock = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };
    const read = async (): Promise<void> => {
      // The values known as it's sent: what its items are masked with, at most.
      const asked = remask ? askedNow() : undefined;
      // Read as it's sent, after any start over (below).
      const learnedSince = remask?.learnAsk();
      const answer = (await send({
        command: 'getSseEvents',
        exchangeId,
        after: items.at(-1)?.index ?? 0,
        ...(hideSecrets ? { mask: true } : {}),
        ...(learnedSince ? { learnedSince } : {}),
      })) as View | null;
      if (!active || !answer) return;
      // The stream's values aren't kept with the view: only taken, below.
      const { learned, ...view } = answer;
      if (serial !== undefined && view.serial !== serial && items.length > 0 && !restarted) {
        // The body was replaced: what's shown belongs to the old one (start over once per look).
        restarted = true;
        serial = view.serial;
        items = [];
        remask?.clear();
        return read();
      }
      restarted = false;
      serial = view.serial;
      // Nothing new: leave the list as it is rather than draw it again.
      const same =
        last !== undefined &&
        view.items.length === 0 &&
        view.total === last.total &&
        view.receiving === last.receiving &&
        view.problem === last.problem;
      last = view;
      if (!same) {
        const all = [...items, ...view.items];
        items = all.slice(-MAX_SHOWN);
        if (remask && asked) {
          remask.drop(all.slice(0, all.length - items.length).map((item) => item.index));
          // What the stream taught, before the new items are put: they were masked with it.
          remask.learn(learned);
          const stream = coveredBy(learned);
          const first = items[0]?.index ?? 0;
          for (const item of view.items)
            if (item.index >= first) remask.put(item.index, itemText(item), asked, stream);
          // One may be held: asked for again.
          changed();
        }
        setShown({ view, items });
        setError(undefined);
      }
      // Stopped at its limits before the end of what has arrived: read on now.
      if (view.more) more = true;
    };
    // Items shown asked for again, masked with what's known now; replaces only those still shown.
    again.current = (indices, asked) =>
      inTurn(async () => {
        if (!active || !remask) return false;
        let view: View | null;
        try {
          view = (await send({
            command: 'getSseEvents',
            exchangeId,
            indices,
            mask: true,
            learnedSince: remask.learnAsk(),
          })) as View | null;
        } catch {
          // Still held; asked for again later.
          remask.failed(indices);
          return false;
        }
        if (!active) return false;
        if (!view || !last) {
          remask.failed(indices);
          return false;
        }
        if (view.serial !== serial) {
          // Another body's items: start over from it.
          items = [];
          remask.clear();
          setShown({ view: last, items });
          changed();
          poll.current();
          return true;
        }
        // What the stream taught, before the answers are put: they were masked with it.
        remask.learn(view.learned);
        const stream = coveredBy(view.learned);
        const gone = new Set(view.gone ?? []);
        const answers = new Map(
          view.items
            .filter((item) => item.kind === 'retry' || !item.unchecked)
            .map((item) => [item.index, item]),
        );
        items = items.flatMap((item) => {
          if (gone.has(item.index)) return [];
          const answer = answers.get(item.index);
          if (!answer) return [item];
          // Hides less than what's shown: what's shown stays, held as left.
          if (hidesLess(item, answer)) {
            remask.keepLeft(item.index);
            return [item];
          }
          remask.put(item.index, itemText(answer), asked, stream, true);
          return [answer];
        });
        remask.drop(gone);
        remask.failed(indices.filter((i) => !gone.has(i) && !answers.has(i)));
        // The list being full is news to keep.
        if (view.full) last = { ...last, full: true };
        setShown({ view: last, items });
        changed();
        return answers.size > 0 || gone.size > 0;
      });
    poll.current = () => {
      if (!active) return;
      // One look at a time; one asked for meanwhile runs after it.
      if (busy) {
        more = true;
        return;
      }
      busy = true;
      inTurn(read)
        // Masked when shown, with the values known then.
        .catch((e: Error) => active && setError(e.message))
        .finally(() => {
          busy = false;
          if (more) {
            more = false;
            poll.current();
          }
        });
    };
    return () => {
      active = false;
    };
  }, [exchangeId, send, hideSecrets, remask, askedNow, changed]);

  // The first look, then again whenever more arrived or it ended.
  useEffect(() => poll.current(), [received, size]);
  // While it's going, look every second too: a stream can catch up over a few looks.
  useEffect(() => {
    if (!responding) return;
    const timer = setInterval(() => poll.current(), EVERY_MS);
    return () => clearInterval(timer);
  }, [responding]);

  const view = shown?.view;
  const items = shown?.items ?? [];
  // Why an item isn't shown for now: held back while a value learned since it was masked may show
  // in it, or while the window doesn't have every value (as headers and bodies are).
  void revision;
  const heldAs = (item: SseItem): 'checking' | 'left' | 'unchecked' | undefined => {
    if (!remask || item.kind === 'retry' || item.unchecked) return undefined;
    return masking.covered ? remask.heldAs(item.index) : 'checking';
  };
  const count = view?.total ?? 0;
  const newest = items.at(-1)?.index;
  const serial = view?.serial;
  // A replaced body is new content: follow it from its end.
  const shownSerial = useRef(serial);
  useLayoutEffect(() => {
    if (shownSerial.current !== serial) {
      shownSerial.current = serial;
      atEnd.current = true;
    }
    const el = listRef.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [newest, serial]);
  const headingId = useId();
  // Those not in the list: dropped to keep memory down, or gone when asked for again.
  const earlier = Math.max(0, count - items.length, (items[0]?.index ?? 1) - 1);
  return (
    <section className="sse" aria-labelledby={headingId}>
      <h2 id={headingId}>Events</h2>
      {view && (
        <p className="muted">
          {count.toLocaleString()} {count === 1 ? 'item' : 'items'}
          {view.receiving ? ' so far' : ''}
        </p>
      )}
      {error && (
        <p className="note error" role="alert">
          {hideSecrets ? maskMessage(error, masking) : error}
        </p>
      )}
      {earlier > 0 && (
        <p className="note">
          {earlier.toLocaleString()} earlier {earlier === 1 ? 'item isn’t' : 'items aren’t'} shown, to keep
          memory use down.
        </p>
      )}
      <ol
        className="sse-list"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
        }}
        // Show all makes an item taller without scrolling: whoever opened it is reading it now,
        // so new items mustn't jump the list past it.
        onClickCapture={(e) => {
          if ((e.target as HTMLElement).closest('button')) atEnd.current = false;
        }}
      >
        {items.map((item) => (
          <Item key={item.index} item={item} held={heldAs(item)} />
        ))}
      </ol>
      {view && items.length === 0 && !view.problem && (
        <p className="muted">{view.receiving ? 'No events yet.' : 'No events.'}</p>
      )}
      {view?.problem && <p className="note">{view.problem}</p>}
      {view?.full && (
        <p className="note">Some values seen earlier may not be hidden: Wirescry’s list of them is full.</p>
      )}
    </section>
  );
}

/** One item, drawn again only if it changes. */
const Item = memo(function Item({
  item,
  held,
}: {
  item: SseItem;
  /** With Hide Secrets on: not shown for now (see SseEventsView's heldAs). */
  held?: 'checking' | 'left' | 'unchecked';
}): React.JSX.Element {
  const [all, setAll] = useState(false);
  if (held) {
    return (
      <li className="sse-event" data-testid="sse-held">
        {held === 'unchecked' ? (
          <p className="note">Couldn’t check this item for secrets.</p>
        ) : held === 'left' ? (
          <p className="note">
            This item holds a value Wirescry knows but couldn’t hide in it. Turn off View › Hide Secrets to
            see it.
          </p>
        ) : (
          <p className="muted">Hiding secrets…</p>
        )}
      </li>
    );
  }
  if (item.kind === 'comment') {
    return (
      <li className="sse-comment muted" data-testid="sse-comment">
        Comment: <Marked text={item.text} />
      </li>
    );
  }
  if (item.kind === 'retry') {
    return (
      <li className="sse-retry muted" data-testid="sse-retry">
        Retry after {item.ms.toLocaleString()} ms if the connection drops
      </li>
    );
  }
  const long = item.data.length > PREVIEW_CHARS;
  return (
    <li className="sse-event" data-testid="sse-event">
      <div className="sse-meta">
        <span className="sse-type">
          <Marked text={item.type} />
        </span>
        {item.id !== undefined && (
          <span className="muted">
            id <Marked text={item.id} />
          </span>
        )}
      </div>
      <pre className="sse-data">
        <Marked text={long && !all ? `${previewOf(item.data, PREVIEW_CHARS)}…` : item.data} />
      </pre>
      {long && (
        <button type="button" className="link" onClick={() => setAll((a) => !a)}>
          {all ? 'Show less' : `Show all ${item.data.length.toLocaleString()} characters`}
        </button>
      )}
      {item.cut && <p className="muted">Only the first 65,536 characters of its data were kept.</p>}
    </li>
  );
});
