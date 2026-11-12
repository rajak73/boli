// Chat auto-scroll that only moves the chat box itself (never the page) and only when the reader
// is already at the bottom. Keyed on the newest message id, so it keeps working after the client's
// chat buffer is capped (its length stops changing at the cap).
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

const NEAR_BOTTOM_PX = 80;

export function useStickToBottom<T extends HTMLElement>(lastKey: string | undefined) {
  const ref = useRef<T>(null);
  const nearBottom = useRef(true);
  const [unseen, setUnseen] = useState(0);

  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    if (nearBottom.current) setUnseen(0);
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || lastKey === undefined) return;
    if (nearBottom.current) el.scrollTop = el.scrollHeight;
    else setUnseen((n) => n + 1);
  }, [lastKey]);

  const jumpToBottom = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    nearBottom.current = true;
    setUnseen(0);
  }, []);

  return { ref, onScroll, unseen, jumpToBottom };
}
