import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';

export interface ToastAction {
  label: string;
  /** Navigate here when tapped… */
  to?: string;
  /** …or run this (e.g. open a sheet without leaving the page). */
  onClick?: () => void;
}

interface Toast {
  id: number;
  text: string;
  tone: 'info' | 'good' | 'bad';
  action?: ToastAction;
}

const Ctx = createContext<(t: Omit<Toast, 'id'>) => void>(() => undefined);
let next = 1;

/** How long a toast stays: longer with an action to tap, and for errors. */
export const toastMs = (t: Pick<Toast, 'action' | 'tone'>) => (t.action ? 5000 : t.tone === 'bad' ? 4500 : 3000);
/** After a pause (hover or focus) ends, at least this long is left to read or tap. */
export const RESUME_MIN_MS = 2000;

interface Timer {
  handle: ReturnType<typeof setTimeout> | null;
  deadline: number;
  remaining: number;
  hover: boolean;
  focus: boolean;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nav = useNavigate();
  const timers = useRef(new Map<number, Timer>());
  /** The list as of the latest push/dismiss (state lags until the next render): what is dropped is known at once. */
  const list = useRef<Toast[]>([]);

  const dropTimer = useCallback((id: number) => {
    const t = timers.current.get(id);
    if (t?.handle) clearTimeout(t.handle);
    timers.current.delete(id);
  }, []);

  const dismiss = useCallback(
    (id: number) => {
      dropTimer(id);
      list.current = list.current.filter((x) => x.id !== id);
      setToasts(list.current);
    },
    [dropTimer],
  );

  const arm = useCallback(
    (id: number, ms: number) => {
      const t = timers.current.get(id);
      if (!t) return;
      if (t.handle) clearTimeout(t.handle);
      t.remaining = ms;
      t.deadline = Date.now() + ms;
      t.handle = setTimeout(() => dismiss(id), ms);
    },
    [dismiss],
  );

  // WCAG 2.2.1: a toast doesn't disappear while the pointer is on it or its button has keyboard focus.
  const pause = useCallback((id: number, why: 'hover' | 'focus') => {
    const t = timers.current.get(id);
    if (!t) return;
    t[why] = true;
    if (t.handle) {
      clearTimeout(t.handle);
      t.handle = null;
      t.remaining = Math.max(0, t.deadline - Date.now());
    }
  }, []);
  const resume = useCallback(
    (id: number, why: 'hover' | 'focus') => {
      const t = timers.current.get(id);
      if (!t) return;
      t[why] = false;
      if (!t.hover && !t.focus && !t.handle) arm(id, Math.max(t.remaining, RESUME_MIN_MS));
    },
    [arm],
  );

  const push = useCallback(
    (t: Omit<Toast, 'id'>) => {
      const id = next++;
      const before = list.current;
      // The same message twice in a row (e.g. several failed retries) shows once; at most 3 at a time.
      const rest = before.filter((x) => !(x.text === t.text && x.tone === t.tone));
      const after = [...rest.slice(-2), { ...t, id }];
      // A toast pushed out this way leaves without dismiss(): its timer goes with it (a paused one has no pending
      // timeout, so nothing else would ever remove its entry).
      for (const x of before) if (!after.includes(x)) dropTimer(x.id);
      list.current = after;
      setToasts(after);
      timers.current.set(id, { handle: null, deadline: 0, remaining: 0, hover: false, focus: false });
      arm(id, toastMs(t));
    },
    [arm, dropTimer],
  );

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const t of map.values()) if (t.handle) clearTimeout(t.handle);
      map.clear();
    };
  }, []);

  const renderToast = (t: Toast) => (
    <div
      key={t.id}
      data-toast={t.tone}
      onClick={() => dismiss(t.id)}
      onMouseEnter={() => pause(t.id, 'hover')}
      onMouseLeave={() => resume(t.id, 'hover')}
      onFocus={() => pause(t.id, 'focus')}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) resume(t.id, 'focus');
      }}
      className={`animate-pop pointer-events-auto flex w-full max-w-md items-center gap-3 rounded-2xl border px-4 py-3 text-sm font-medium shadow-xl backdrop-blur ${
        t.tone === 'bad' ? 'border-bad/40 bg-[#3a1015]/95' : t.tone === 'good' ? 'border-good/40 bg-[#0f2d1b]/95' : 'border-line bg-panel/95'
      }`}
    >
      <span className="min-w-0 flex-1">{t.text}</span>
      {t.action && (
        <button
          type="button"
          className="tap-44 relative shrink-0 rounded-lg bg-white px-2.5 py-1.5 text-xs font-bold text-black"
          onClick={(e) => {
            e.stopPropagation();
            const a = t.action!;
            dismiss(t.id);
            if (a.onClick) a.onClick();
            else if (a.to) nav(a.to);
          }}
        >
          {t.action.label}
        </button>
      )}
    </div>
  );

  return (
    <Ctx.Provider value={push}>
      {children}
      {/* Two live regions that are always in the page (a region created together with its text is often not
          read): errors are assertive, everything else polite. The toasts inside have no role of their own, so
          screen readers announce each one once (a role="alert" inside a polite region was read twice). */}
      <div
        data-noprint
        className="pointer-events-none fixed inset-x-0 top-[max(env(safe-area-inset-top),0.75rem)] z-[60] flex flex-col items-center px-3"
      >
        <div aria-live="assertive" data-testid="toasts-assertive" className="flex w-full flex-col items-center gap-2">
          {toasts.filter((t) => t.tone === 'bad').map(renderToast)}
        </div>
        <div aria-live="polite" data-testid="toasts-polite" className={`flex w-full flex-col items-center gap-2 ${toasts.some((t) => t.tone === 'bad') ? 'mt-2' : ''}`}>
          {toasts.filter((t) => t.tone !== 'bad').map(renderToast)}
        </div>
      </div>
    </Ctx.Provider>
  );
}

export const useToast = () => useContext(Ctx);
