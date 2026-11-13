// Studio chat: a few lines over the camera (like the buyer room) and a full, self-scrolling panel.
// Tapping a viewer's line asks before muting them; nothing here scrolls the page.
import { useStickToBottom } from './useStickToBottom';

export interface StudioChatMsg {
  id: string;
  text: string;
  system: boolean;
  user: { id: string; handle: string } | null;
}

const canMute = (m: StudioChatMsg, hostId: string) => !m.system && !!m.user && m.user.id !== hostId;

/** Last few messages, overlaid on the video. */
export function ChatOverlay({ chat, hostId, onPick, lines = 6 }: { chat: StudioChatMsg[]; hostId: string; onPick: (m: StudioChatMsg) => void; lines?: number }) {
  const recent = chat.slice(-lines);
  if (recent.length === 0) return null;
  return (
    <div className="pointer-events-none space-y-0.5 [mask-image:linear-gradient(to_bottom,transparent,black_30%)]" aria-label="Recent chat">
      {recent.map((m) => (
        <div key={m.id} className="animate-chat-in text-[13px] leading-snug [overflow-wrap:anywhere] [text-shadow:0_1px_2px_rgb(0_0_0/0.9)]">
          {m.system ? (
            <span className="font-semibold text-gold">{m.text}</span>
          ) : canMute(m, hostId) ? (
            <button type="button" onClick={() => onPick(m)} className="pointer-events-auto text-left">
              <b className="text-white/75">@{m.user!.handle}</b> {m.text}
            </button>
          ) : (
            <span><b className="text-white/75">@{m.user?.handle}</b> {m.text}</span>
          )}
        </div>
      ))}
    </div>
  );
}

/** Full chat history. Follows new messages only while the seller is at the bottom. */
export function ChatPanel({ chat, hostId, onPick, className = '' }: { chat: StudioChatMsg[]; hostId: string; onPick: (m: StudioChatMsg) => void; className?: string }) {
  const { ref, onScroll, unseen, jumpToBottom } = useStickToBottom<HTMLDivElement>(chat.at(-1)?.id);
  return (
    <div className={`relative ${className}`}>
      <div ref={ref} onScroll={onScroll} data-testid="studio-chat" className="h-full space-y-1.5 overflow-y-auto overflow-x-hidden pr-1 text-sm [overflow-anchor:none] [overflow-wrap:anywhere]">
        {chat.length === 0 && <p className="py-6 text-center text-muted">No messages yet.</p>}
        {chat.map((m) => (
          <div key={m.id}>
            {m.system ? (
              <span className="text-gold">{m.text}</span>
            ) : canMute(m, hostId) ? (
              <button type="button" onClick={() => onPick(m)} className="w-full rounded-lg px-1 py-0.5 text-left hover:bg-white/5 active:bg-white/10">
                <b className="text-white/70">@{m.user!.handle}</b> {m.text}
              </button>
            ) : (
              <span className="px-1"><b className="text-white/70">@{m.user?.handle}</b> {m.text}</span>
            )}
          </div>
        ))}
      </div>
      {unseen > 0 && (
        <button type="button" onClick={jumpToBottom} className="absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full bg-brand px-3 py-1 text-xs font-bold shadow-lg">
          {unseen === 1 ? '1 new message' : `${unseen} new messages`} ↓
        </button>
      )}
    </div>
  );
}
