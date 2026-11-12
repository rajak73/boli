// Studio auto-advance: after a lot is sold or passes, count down a few seconds on screen, then start the
// next lot. One tap cancels that countdown. It never fires when the seller pulled the lot back (undo) or
// an admin cancelled it, and it waits ("paused") while the run sheet is empty.
import { useCallback, useEffect, useRef, useState } from 'react';

export const AUTO_ADVANCE_MS = 5_000;
const KEY = 'boli.studio.autoAdvance';

export function readAutoAdvance(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}
export function saveAutoAdvance(on: boolean) {
  try {
    if (on) localStorage.setItem(KEY, '1');
    else localStorage.removeItem(KEY);
  } catch {
    /* private mode: lasts for this visit */
  }
}

/** Results after which the show should roll on by itself. */
const ADVANCES_AFTER = new Set(['sold', 'unsold']);

export interface AutoAdvanceInput {
  enabled: boolean;
  /** The show is live (nothing auto-starts otherwise). */
  live: boolean;
  /** The latest lot:ended, with a counter that changes on every event. */
  result: { seq: number; result: string } | null;
  /** An auction is running right now (from any device). */
  running: boolean;
  /** Something is queued in Up next. */
  hasNext: boolean;
  /** Starts the next lot (the Studio's own start-next action). */
  onFire: () => void;
  delayMs?: number;
}

export function useAutoAdvance({ enabled, live, result, running, hasNext, onFire, delayMs = AUTO_ADVANCE_MS }: AutoAdvanceInput) {
  /** A sold/unsold result is waiting for its auto-start (kept while the run sheet is empty). */
  const [owed, setOwed] = useState(false);
  const [deadline, setDeadline] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const fire = useRef(onFire);
  fire.current = onFire;
  /** The result already handled (or present at mount): each lot:ended arms at most one countdown. */
  const handledSeq = useRef<number | null>(result?.seq ?? null);

  const seq = result?.seq ?? null;
  const kind = result?.result ?? null;
  useEffect(() => {
    if (seq === null || seq === handledSeq.current) return;
    handledSeq.current = seq;
    setOwed(enabled && live && !!kind && ADVANCES_AFTER.has(kind));
  }, [seq]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!owed) return;
    // Switched off, a lot started (here or on another device) or the show is over: nothing is owed any more.
    if (!enabled || !live || running) {
      setOwed(false);
      setDeadline(null);
      return;
    }
    // Run sheet empty: pause, and count down afresh once something is queued.
    if (!hasNext) {
      setDeadline(null);
      return;
    }
    if (deadline === null) {
      const n = Date.now();
      setNow(n);
      setDeadline(n + delayMs);
    }
  }, [owed, enabled, live, running, hasNext, delayMs, deadline]);

  // Tick for the on-screen seconds, and fire at zero.
  useEffect(() => {
    if (deadline === null) return;
    const t = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= deadline) {
        clearInterval(t);
        setDeadline(null);
        setOwed(false);
        fire.current();
      }
    }, 200);
    return () => clearInterval(t);
  }, [deadline]);

  const cancel = useCallback(() => {
    setOwed(false);
    setDeadline(null);
  }, []);
  const pending = deadline !== null;
  return {
    pending,
    secondsLeft: pending ? Math.max(1, Math.ceil((deadline - now) / 1000)) : 0,
    /** 0..1 of the countdown elapsed (for a progress bar). */
    progress: pending ? Math.min(1, Math.max(0, 1 - (deadline - now) / delayMs)) : 0,
    /** On, nothing running, but nothing queued: tell the seller why it isn't moving. */
    paused: enabled && live && !running && !hasNext,
    cancel,
  };
}
