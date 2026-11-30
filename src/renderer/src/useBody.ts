/**
 * One side's body for the detail pane: fetched when its exchange, size or the Hide Secrets switch
 * changes. With the switch on it's fetched masked, and fetched again when the window learns more
 * values (remask.ts), so a secret named after the body was shown is hidden in it too:
 *
 * - The values known are read before each fetch is sent. Once the window's set has grown past them
 *   (and while covered), the body is fetched again, no sooner after the last fetch landed than
 *   about twice what it took (250 ms to 5 s), one at a time, so a large body under steady traffic
 *   can't keep the mask worker busy. A rise while one is out is fetched once it lands.
 * - Meanwhile, what's shown is judged in render against the values learned since its own fetch was
 *   sent, so it's held back ("Hiding secrets…") at once if one of them plainly shows in it, and an
 *   answer sent before a value was learned can't show that value.
 * - An answer the same as the one shown keeps the shown one, so nothing redraws or formats again.
 * - A body the backend hid, one that failed, and one with no body aren't fetched again on a rise.
 *   One that failed is fetched again once the window is covered again after not being (a
 *   reconnect).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { BodyContent, BodyInfo, BodySide } from '../../shared/api';
import type { Command } from './api-client';
import {
  againAfter,
  askedNow,
  behind,
  knownValueLeft,
  newValueShows,
  sameBody,
  shownCut,
  type Asked,
} from './remask';
import type { Masking } from './secrets';

export type BodyState = { content: BodyContent | null } | { error: string };

/**
 * Why a body loaded masked isn't shown now: `checking` until it's masked with what the window
 * knows (or the window has every value again), `left` when a value the window knows is still in it
 * as masked with everything the backend knows.
 */
export type Held = 'checking' | 'left';

export interface ShownBody {
  state: BodyState | undefined;
  held?: Held;
}

interface Loaded {
  key: string;
  state: BodyState;
  /** With Hide Secrets on, the window's values when it was asked for. */
  asked?: Asked;
  /** When it landed, and how long asking took. */
  at: number;
  took: number;
}

interface Options {
  send(command: Command): Promise<unknown>;
  exchangeId: string;
  side: BodySide;
  size: number | undefined;
  info: BodyInfo | undefined;
  stale: boolean;
  hideSecrets: boolean;
  masking: Masking;
  /** The clock, for tests. */
  now?: () => number;
}

export function useBody({
  send,
  exchangeId,
  side,
  size,
  info,
  stale,
  hideSecrets,
  masking,
  now = Date.now,
}: Options): ShownBody {
  const mode = hideSecrets ? 'masked' : 'real';
  const key = `${exchangeId}:${side}:${size}:${mode}`;
  const [loaded, setLoaded] = useState<Loaded>();
  // The values known as of the last render, read when a fetch is sent.
  const latest = useRef(masking);
  useLayoutEffect(() => {
    latest.current = masking;
  }, [masking]);
  // Bumped for each key: answers for an earlier one are dropped.
  const generation = useRef(0);
  // The generation with a fetch out, if any.
  const flight = useRef<number | undefined>(undefined);
  const clock = useRef(now);
  const ask = useRef<(gen: number) => void>(() => undefined);
  const askNow = (gen: number): void => {
    const asked = hideSecrets ? askedNow(latest.current) : undefined;
    const started = clock.current();
    flight.current = gen;
    const land = (state: BodyState): void => {
      if (gen !== generation.current) return;
      flight.current = undefined;
      const at = clock.current();
      setLoaded((previous) => ({
        key,
        // The same answer keeps the one shown, so nothing redraws or is formatted again.
        state:
          previous?.key === key &&
          'content' in previous.state &&
          'content' in state &&
          sameBody(previous.state.content, state.content)
            ? previous.state
            : state,
        ...(asked ? { asked } : {}),
        at,
        took: at - started,
      }));
    };
    send({ command: 'getBody', exchangeId, side, ...(hideSecrets ? { mask: true } : {}) }).then(
      (value) => land({ content: value as BodyContent | null }),
      (error: Error) => land({ error: error.message }),
    );
  };
  // Before the effects below run, so they ask with this render's key and switch.
  useLayoutEffect(() => {
    clock.current = now;
    ask.current = askNow;
  });

  // The first fetch, for each exchange, side, size and mode.
  useEffect(() => {
    generation.current += 1;
    flight.current = undefined;
    if (!size || stale) return;
    ask.current(generation.current);
    return () => {
      generation.current += 1;
      flight.current = undefined;
    };
  }, [send, key, size, stale]);

  const current = loaded?.key === key ? loaded : undefined;

  // Fetched again once the window knows more than it was masked with.
  useEffect(() => {
    if (!hideSecrets || stale || !masking.covered || flight.current !== undefined) return;
    if (!current?.asked || !('content' in current.state)) return;
    const masked = current.state.content?.masked;
    if (!masked || 'hidden' in masked) return;
    if (!behind(current.asked, masking)) return;
    const gen = generation.current;
    const wait = current.at + againAfter(current.took) - clock.current();
    if (wait <= 0) {
      ask.current(gen);
      return;
    }
    // From when the last one landed, so a rise meanwhile doesn't put it off.
    const timer = setTimeout(() => {
      if (flight.current === undefined && gen === generation.current) ask.current(gen);
    }, wait);
    return () => clearTimeout(timer);
  }, [current, masking, hideSecrets, stale]);

  // One that failed is fetched again once the window is covered again (a reconnect, say).
  const wasCovered = useRef(masking.covered);
  useEffect(() => {
    const was = wasCovered.current;
    wasCovered.current = masking.covered;
    if (!hideSecrets || stale || was || !masking.covered || flight.current !== undefined) return;
    if (current && 'error' in current.state) ask.current(generation.current);
  }, [masking.covered, current, hideSecrets, stale]);

  // Checked when a body lands, with the whole set: a value its masking missed.
  const known = masking.known;
  const left = useMemo(() => {
    const state = current?.state;
    if (!hideSecrets || stale || !current?.asked || !state || !('content' in state) || !state.content)
      return false;
    return knownValueLeft(state.content, known);
  }, [current, known, hideSecrets, stale]);

  return useMemo((): ShownBody => {
    if (!current) return { state: undefined };
    const { state, asked } = current;
    if (!hideSecrets || stale || !asked || !('content' in state) || !state.content) return { state };
    const content = state.content;
    // The window doesn't know what it's missed: held back, as the headers are.
    if (!masking.covered) return { state, held: 'checking' };
    if (newValueShows(content, asked, masking, shownCut(content, info))) return { state, held: 'checking' };
    // Said until an answer without it lands, though asked again meanwhile: it doesn't flap.
    if (left) return { state, held: 'left' };
    return { state };
  }, [current, hideSecrets, stale, masking, info, left]);
}
