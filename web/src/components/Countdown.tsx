import { useEffect, useState } from 'react';
import { latencyMs, serverNow } from '../lib/socket';

/**
 * Milliseconds a bid sent now still has before the lot closes on the server: the server clock
 * offset and the one-way network delay are both taken into account (BUYER_UX-6).
 */
export function timeLeft(endsAt: number): number {
  return Math.max(0, endsAt - serverNow() - latencyMs());
}

/** Time left in ms, re-rendering every `everyMs` until it reaches 0. */
export function useTimeLeft(endsAt: number, everyMs = 200): number {
  const [left, setLeft] = useState(() => timeLeft(endsAt));
  useEffect(() => {
    const first = timeLeft(endsAt);
    setLeft(first);
    if (first <= 0) return;
    const t = setInterval(() => {
      const l = timeLeft(endsAt);
      setLeft(l);
      if (l <= 0) clearInterval(t);
    }, everyMs);
    return () => clearInterval(t);
  }, [endsAt, everyMs]);
  return left;
}

/** Circular countdown that follows the server clock. Turns red in the last 5 seconds. */
export function Countdown({ endsAt, total, size = 56 }: { endsAt: number; total: number; size?: number }) {
  const remaining = useTimeLeft(endsAt);
  const secs = Math.ceil(remaining / 1000);
  const frac = total > 0 ? Math.min(1, remaining / (total * 1000)) : 0;
  const r = (size - 6) / 2;
  const c = 2 * Math.PI * r;
  const urgent = remaining <= 5000;
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }} role="timer" aria-label={`${secs} second${secs === 1 ? '' : 's'} left`}>
      <svg width={size} height={size} className="-rotate-90" aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} stroke="rgba(255,255,255,0.15)" strokeWidth={5} fill="none" />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          stroke={urgent ? 'var(--color-bad)' : 'var(--color-brand)'}
          strokeWidth={5}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - frac)}
          style={{ transition: 'stroke-dashoffset 200ms linear' }}
        />
      </svg>
      <div
        aria-hidden="true"
        className={`absolute inset-0 flex items-center justify-center font-black tabular-nums ${urgent ? 'text-bad' : ''}`}
        style={{ fontSize: size * 0.34 }}
      >
        {secs}
      </div>
    </div>
  );
}
