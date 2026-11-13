import { memo, useLayoutEffect, useRef, useState } from 'react';
import type { ChatMsg } from '../../lib/useLiveShow';

const NEAR_BOTTOM_PX = 48;
const SHOWN = 40;

/**
 * Live chat over the video. Follows new messages only while the reader is at the bottom; if they
 * scrolled up to read, a "new messages" pill appears instead (REALTIME-13). Scrolls only its own
 * box, never the page.
 *
 * While the reader is scrolled up the rendered window is frozen at the first row they could see:
 * new messages are appended but no old row is dropped from the top, so the text they're reading
 * stays put. If a row above still has to go (the room's own history cap), the box is scrolled back
 * by the distance the row they were reading moved.
 */
export const ChatFeed = memo(function ChatFeed({ messages, meId }: { messages: ChatMsg[]; meId?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [unseen, setUnseen] = useState(0);
  /** Id of the first rendered message while frozen (scrolled up), else null. */
  const [frozenFrom, setFrozenFrom] = useState<string | null>(null);
  /** The message at the top of the view and its distance from the top edge, for scroll restoration. */
  const anchor = useRef<{ id: string; offset: number } | null>(null);
  const lastId = messages[messages.length - 1]?.id;

  let start = Math.max(0, messages.length - SHOWN);
  if (frozenFrom) {
    const i = messages.findIndex((m) => m.id === frozenFrom);
    if (i >= 0) start = Math.min(start, i);
  }
  const shown = messages.slice(start);
  const firstShown = shown[0]?.id ?? null;

  const rememberAnchor = () => {
    const el = box.current;
    if (!el) return;
    const rows = el.querySelectorAll<HTMLElement>('[data-msg]');
    let top: HTMLElement | null = null;
    for (const r of rows) {
      top = r;
      if (r.offsetTop + r.offsetHeight > el.scrollTop) break;
    }
    anchor.current = top ? { id: top.dataset.msg!, offset: top.offsetTop - el.scrollTop } : null;
  };

  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !lastId) return;
    if (atBottom.current) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    setUnseen((n) => n + 1);
    const a = anchor.current;
    if (!a) return;
    const row = [...el.querySelectorAll<HTMLElement>('[data-msg]')].find((r) => r.dataset.msg === a.id);
    if (row) {
      const moved = row.offsetTop - el.scrollTop - a.offset;
      if (moved !== 0) el.scrollTop += moved;
    }
  }, [lastId]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    if (atBottom.current) {
      setUnseen(0);
      setFrozenFrom(null);
      anchor.current = null;
    } else {
      setFrozenFrom((cur) => cur ?? firstShown);
      rememberAnchor();
    }
  };
  const jumpToEnd = () => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
    atBottom.current = true;
    anchor.current = null;
    setFrozenFrom(null);
    setUnseen(0);
  };

  return (
    <div className="relative">
      <div
        ref={box}
        onScroll={onScroll}
        role="log"
        aria-label="Chat"
        aria-live="off"
        className="no-scrollbar max-h-28 space-y-1 overflow-y-auto overflow-x-hidden [overflow-anchor:none] [mask-image:linear-gradient(to_bottom,transparent,black_30%)] min-[400px]:max-h-36"
      >
        {shown.map((m) => (
          <div key={m.id} data-msg={m.id} className="animate-chat-in text-sm leading-snug [overflow-wrap:anywhere] [text-shadow:0_1px_2px_rgb(0_0_0/0.8)]">
            {m.system ? (
              <span className="font-semibold text-gold">{m.text}</span>
            ) : (
              <>
                <span className={`font-bold ${m.user?.id === meId ? 'text-brand' : 'text-white/70'}`}>@{m.user?.handle}</span> <span>{m.text}</span>
              </>
            )}
          </div>
        ))}
      </div>
      {unseen > 0 && (
        <button
          type="button"
          onClick={jumpToEnd}
          className="absolute bottom-1 left-1/2 -translate-x-1/2 rounded-full bg-white px-3 py-1 text-xs font-bold text-black shadow-lg"
        >
          ↓ {unseen} new {unseen === 1 ? 'message' : 'messages'}
        </button>
      )}
    </div>
  );
});
