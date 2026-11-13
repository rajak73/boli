// Live reactions (wave 2 H): a tray of five emoji, and the room's reactions floating up over the video.
//
// Cheap phones first: at most a handful of floats per 500 ms batch and a hard cap on screen, plain CSS
// animations, and no state updates per frame. With "reduce motion" on, nothing floats: a static chip counts the
// room's recent reactions instead (the global reduced-motion rule would otherwise just hide them).
// Taps always float right away; at most one per second is sent (the server's limit), and my own sent
// reactions are taken out of the next batches so they don't float twice.
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { REACTION_EMOJI, type ReactionBatch, type ReactionEmoji } from '../../lib/useLiveShow';

export const SEND_EVERY_MS = 1000;
const FLOAT_MS = 1800;
const MAX_ON_SCREEN = 16;
const MAX_PER_BATCH = 6;
const TRAY_IDLE_MS = 5000;
/** The reduced-motion chip clears this long after the last reaction. */
export const CHIP_MS = 4000;
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

/** The viewer asked the OS for less motion (kept up to date). */
export function useReducedMotion() {
  const read = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && !!window.matchMedia(REDUCED_MOTION)?.matches;
  const [reduced, setReduced] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(REDUCED_MOTION);
    if (!mq) return;
    const on = () => setReduced(!!mq.matches);
    on();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', on);
      return () => mq.removeEventListener('change', on);
    }
    mq.addListener?.(on);
    return () => mq.removeListener?.(on);
  }, []);
  return reduced;
}

/** "🔥 12 · 👏 3": the chip's text, biggest first, at most 3 emoji, counts capped at 99+. */
export function chipText(counts: Partial<Record<ReactionEmoji, number>>): string {
  return REACTION_EMOJI.map((e) => [e, counts[e] ?? 0] as const)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([e, n]) => `${e} ${n > 99 ? '99+' : n}`)
    .join(' · ');
}

interface Float {
  id: number;
  emoji: ReactionEmoji;
  x: number; // px offset from the column's centre
  delay: number; // ms
}

/**
 * Which emoji to float for a batch, after taking out the ones I sent myself (`mine` is updated in place).
 * Large batches are thinned to `max`, keeping each emoji's share.
 */
export function floatsForBatch(counts: Partial<Record<ReactionEmoji, number>>, mine: Partial<Record<ReactionEmoji, number>>, max = MAX_PER_BATCH): ReactionEmoji[] {
  const left = othersInBatch(counts, mine);
  const total = left.reduce((s, [, n]) => s + n, 0);
  if (total <= max) return left.flatMap(([e, n]) => Array<ReactionEmoji>(n).fill(e));
  const out: ReactionEmoji[] = [];
  for (const [e, n] of left) out.push(...Array<ReactionEmoji>(Math.max(1, Math.round((n / total) * max))).fill(e));
  return out.slice(0, max);
}

/** A batch's counts without the reactions I sent myself (`mine` is updated in place). */
export function othersInBatch(counts: Partial<Record<ReactionEmoji, number>>, mine: Partial<Record<ReactionEmoji, number>>): [ReactionEmoji, number][] {
  const left: [ReactionEmoji, number][] = [];
  for (const e of REACTION_EMOJI) {
    let n = counts[e] ?? 0;
    const own = Math.min(n, mine[e] ?? 0);
    if (own > 0) {
      n -= own;
      mine[e] = (mine[e] ?? 0) - own;
    }
    if (n > 0) left.push([e, n]);
  }
  return left;
}

const STYLE = `
@keyframes boli-float-up {
  0% { transform: translate(var(--x), 0) scale(0.6); opacity: 0; }
  12% { opacity: 1; transform: translate(var(--x), -12px) scale(1.1); }
  100% { transform: translate(calc(var(--x) * 1.6), -200px) scale(0.9); opacity: 0; }
}
.boli-float { animation: boli-float-up ${FLOAT_MS}ms ease-out both; }
`;

/**
 * Memoised, and fed by a subscription rather than a prop: reaction batches re-render only this layer, never the
 * live room around it.
 */
export const LiveReactions = memo(function LiveReactions({
  subscribe,
  onSend,
  canSend,
}: {
  /** Calls the listener for every reaction batch of this show; returns the unsubscribe function. */
  subscribe: (fn: (b: ReactionBatch) => void) => () => void;
  /** Sends one reaction; false when it couldn't be sent (offline). */
  onSend: (emoji: ReactionEmoji) => boolean;
  /** Logged in and in the room; guests' taps only float on their own screen. */
  canSend: boolean;
}) {
  const [floats, setFloats] = useState<Float[]>([]);
  const [open, setOpen] = useState(false);
  const reduced = useReducedMotion();
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;
  // Reduced motion: recent counts shown in a static chip instead of floats.
  const [chip, setChip] = useState<Partial<Record<ReactionEmoji, number>>>({});
  const chipTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextId = useRef(0);
  const lastSent = useRef(-Infinity);
  const mine = useRef<Partial<Record<ReactionEmoji, number>>>({});
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const idle = useRef<ReturnType<typeof setTimeout> | null>(null);

  const later = (fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      timers.current.delete(t);
      fn();
    }, ms);
    timers.current.add(t);
  };

  const spawn = useCallback((emojis: ReactionEmoji[]) => {
    if (!emojis.length) return;
    const made: Float[] = emojis.map((emoji, i) => ({
      id: ++nextId.current,
      emoji,
      x: Math.round((Math.random() - 0.5) * 36),
      delay: i * 70 + Math.round(Math.random() * 60),
    }));
    setFloats((cur) => [...cur, ...made].slice(-MAX_ON_SCREEN));
    const ids = new Set(made.map((f) => f.id));
    later(() => setFloats((cur) => cur.filter((f) => !ids.has(f.id))), FLOAT_MS + 600);
  }, []);

  const count = useCallback((pairs: [ReactionEmoji, number][]) => {
    if (!pairs.length) return;
    setChip((c) => {
      const next = { ...c };
      for (const [e, n] of pairs) next[e] = (next[e] ?? 0) + n;
      return next;
    });
    if (chipTimer.current) clearTimeout(chipTimer.current);
    chipTimer.current = setTimeout(() => setChip({}), CHIP_MS);
  }, []);

  useEffect(
    () =>
      subscribe((b) => {
        if (reducedRef.current) count(othersInBatch(b.counts, mine.current));
        else spawn(floatsForBatch(b.counts, mine.current));
      }),
    [subscribe, spawn, count],
  );

  const armIdle = () => {
    if (idle.current) clearTimeout(idle.current);
    idle.current = setTimeout(() => setOpen(false), TRAY_IDLE_MS);
  };

  useEffect(() => {
    const t = timers.current;
    return () => {
      t.forEach(clearTimeout);
      t.clear();
      if (idle.current) clearTimeout(idle.current);
      if (chipTimer.current) clearTimeout(chipTimer.current);
    };
  }, []);

  const tap = (emoji: ReactionEmoji) => {
    armIdle();
    if (reducedRef.current) count([[emoji, 1]]);
    else spawn([emoji]);
    navigator.vibrate?.(8);
    const now = Date.now();
    if (!canSend || now - lastSent.current < SEND_EVERY_MS) return;
    if (onSend(emoji)) {
      lastSent.current = now;
      mine.current[emoji] = (mine.current[emoji] ?? 0) + 1;
    }
  };

  return (
    <div className="pointer-events-none absolute bottom-full right-3 mb-2 flex flex-col items-end">
      <style>{STYLE}</style>
      {reduced ? (
        chipText(chip) ? (
          // Visual only: a live region here would read out every batch.
          <div data-testid="reaction-chip" aria-hidden="true" className="mb-1.5 whitespace-nowrap rounded-full bg-black/60 px-2.5 py-1 text-sm font-semibold text-white backdrop-blur">
            {chipText(chip)}
          </div>
        ) : null
      ) : (
      <div className="relative h-0 w-10" aria-hidden="true">
        {floats.map((f) => (
          <span
            key={f.id}
            className="boli-float absolute bottom-0 left-1/2 -ml-3 text-2xl"
            style={{ ['--x' as string]: `${f.x}px`, animationDelay: `${f.delay}ms` }}
          >
            {f.emoji}
          </span>
        ))}
      </div>
      )}
      <div className="pointer-events-auto flex items-center gap-1">
        {open && (
          <div role="group" aria-label="Reactions" className="animate-pop flex items-center gap-0.5 rounded-full bg-black/60 px-1 py-0.5 backdrop-blur">
            {REACTION_EMOJI.map((e) => (
              <button key={e} type="button" onClick={() => tap(e)} className="flex size-11 items-center justify-center rounded-full text-xl active:scale-90" aria-label={`React ${e}`}>
                {e}
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          onClick={() => {
            if (open) setOpen(false);
            else {
              setOpen(true);
              armIdle();
            }
          }}
          aria-expanded={open}
          aria-label={open ? 'Close reactions' : 'Send a reaction'}
          className="flex size-11 items-center justify-center rounded-full bg-black/50 text-xl backdrop-blur active:scale-95"
        >
          {open ? '✕' : '🔥'}
        </button>
      </div>
    </div>
  );
});
