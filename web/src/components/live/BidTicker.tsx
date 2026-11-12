import { rupees } from '../../lib/format';
import type { RecentBid } from '../../lib/useLiveShow';

/** One-line history of the latest bids on the running lot (newest first). */
export function BidTicker({ bids, meHandle, className = '' }: { bids: RecentBid[] | undefined; meHandle?: string; className?: string }) {
  if (!bids?.length) return null;
  return (
    <ol aria-label="Recent bids" className={`no-scrollbar flex min-w-0 items-center gap-1.5 overflow-x-auto whitespace-nowrap text-xs ${className}`}>
      {bids.slice(0, 6).map((b, i) => (
        <li
          key={`${b.handle}-${b.amount}-${i}`}
          className={`shrink-0 rounded-full px-2 py-0.5 ${i === 0 ? 'bg-white/15 font-bold text-white' : 'bg-white/5 text-white/60'}`}
        >
          {b.handle === meHandle ? 'You' : `@${b.handle}`} {rupees(b.amount)}
          {b.auto ? <span className="ml-1 text-[10px] text-gold" title="Placed by auto-bid">auto</span> : null}
        </li>
      ))}
    </ol>
  );
}
