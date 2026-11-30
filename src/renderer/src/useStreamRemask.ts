/**
 * A stream view's part in masking again (stream-remask.ts), with View › Hide Secrets on: its
 * StreamRemask, moved on as the window learns values; slices of lookups run off the render path;
 * and held entries asked for again by index, one ask at a time, the next no sooner after the last
 * landed than about twice what it took (250 ms to 5 s), so a large stream under steady traffic can't
 * keep the mask worker busy. What to ask for is worked out from the entries each time. An ask that
 * fails leaves its entries held, to be asked for again, each time twice as long after (up to a
 * minute); an entry still not checked after MAX_TRIES asks says so.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MAX_INDICES } from '../../shared/api';
import { againAfter, askedNow, type Asked } from './remask';
import type { Masking } from './secrets';
import { StreamRemask } from './stream-remask';

/** The longest wait between asks that keep failing. */
const MAX_WAIT_MS = 60_000;

export interface StreamRemasking {
  /** Undefined with the switch off. */
  remask: StreamRemask | undefined;
  /** Rises when what's held changes: a render shows it. */
  revision: number;
  /** Call after changing what's held from outside a render (an answer landing). */
  changed(): void;
  /** The window's values now, read before an ask is sent. */
  askedNow(): Asked;
}

interface Options {
  hideSecrets: boolean;
  masking: Masking;
  /**
   * Asks for these entries again; resolves once their answer is in, with whether it checked any of
   * them (it calls `failed` for those it couldn't).
   */
  again(indices: number[], asked: Asked): Promise<boolean>;
  /** The clock, for tests. */
  now?: () => number;
}

export function useStreamRemask({ hideSecrets, masking, again, now = Date.now }: Options): StreamRemasking {
  const [remask] = useState(() => (hideSecrets ? new StreamRemask(masking) : undefined));
  const [revision, setRevision] = useState(0);
  const changed = useCallback((): void => setRevision((n) => n + 1), []);
  const latest = useRef(masking);
  const ask = useRef(again);
  const clock = useRef(now);
  useLayoutEffect(() => {
    latest.current = masking;
    ask.current = again;
    clock.current = now;
  });

  // Moved on as this render draws, so an entry a new value shows in is never drawn with it. Done
  // once per change of the values (it only ever holds more), then remembered. Also while not
  // covered: every entry is held then anyway, and the mark keeps up.
  useMemo(() => {
    remask?.advance(masking);
  }, [remask, masking]);

  // Lookups too many to do at once: in slices, each entry held until its turn.
  useEffect(() => {
    if (!remask?.working) return;
    const timer = setTimeout(() => {
      remask.work();
      setRevision((n) => n + 1);
    }, 0);
    return () => clearTimeout(timer);
    // `masking` too: a change of the values may have put entries in line (advance, above).
  }, [remask, revision, masking]);

  // Held entries asked for again, one ask at a time, spaced from when the last one landed.
  const flight = useRef(false);
  /** When the last ask landed, how long it took, and how many in a row checked nothing. */
  const last = useRef<{ at: number; took: number; failures: number } | undefined>(undefined);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!remask || !masking.covered || flight.current) return;
    if (remask.due(1).length === 0) return;
    const send = (): void => {
      const indices = remask.due(MAX_INDICES);
      if (indices.length === 0 || flight.current) return;
      flight.current = true;
      const asked = askedNow(latest.current);
      const started = clock.current();
      void ask.current(indices, asked).then(
        (checked) => landed(checked),
        () => landed(false),
      );
      function landed(checked: boolean): void {
        if (!alive.current) return;
        flight.current = false;
        const at = clock.current();
        last.current = { at, took: at - started, failures: checked ? 0 : (last.current?.failures ?? 0) + 1 };
        setRevision((n) => n + 1);
      }
    };
    const wait = last.current
      ? last.current.at +
        Math.min(MAX_WAIT_MS, againAfter(last.current.took) * 2 ** last.current.failures) -
        clock.current()
      : 0;
    if (wait <= 0) {
      send();
      return;
    }
    const timer = setTimeout(send, wait);
    return () => clearTimeout(timer);
    // `masking` too: a change of the values may have held more (advance, above).
  }, [remask, revision, masking]);

  const askNow = useCallback((): Asked => askedNow(latest.current), []);
  return { remask, revision, changed, askedNow: askNow };
}
