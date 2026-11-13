// The live screens' view of the socket flooding penalty (lib/socket.ts, round 5): "Too many requests. Reconnecting
// in N s", counting down once a second while it lasts.
import { useEffect, useState } from 'react';
import { onSocketPenalty, penaltyText, socketPenalty, type SocketPenalty } from './socket';

export interface PenaltyView {
  /** "Too many requests. Reconnecting in 25 s" (ticks every second; keep it out of live regions). */
  text: string;
  /** The same with the whole wait the server gave, for a live region: it doesn't change while the penalty lasts. */
  announce: string;
  /** Seconds left. */
  secondsLeft: number;
}

/** null while there is no penalty. */
export function useSocketPenalty(): PenaltyView | null {
  const [p, setP] = useState<SocketPenalty | null>(() => socketPenalty());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const sync = () => {
      setP(socketPenalty());
      setNow(Date.now());
    };
    sync();
    return onSocketPenalty(sync);
  }, []);

  useEffect(() => {
    if (!p) return;
    const t = setInterval(() => {
      const t2 = Date.now();
      setNow(t2);
      if (t2 >= p.until) setP(socketPenalty());
    }, 1000);
    return () => clearInterval(t);
  }, [p]);

  if (!p || p.until <= now) return null;
  return {
    text: penaltyText(p, now)!,
    announce: `Too many requests. Reconnecting in ${p.seconds} seconds.`,
    secondsLeft: Math.max(1, Math.ceil((p.until - now) / 1000)),
  };
}
