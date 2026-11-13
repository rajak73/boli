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

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nav = useNavigate();
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    const t = timers.current.get(id);
    if (t) clearTimeout(t);
    timers.current.delete(id);
    setToasts((xs) => xs.filter((x) => x.id !== id));
  }, []);

  const push = useCallback(
    (t: Omit<Toast, 'id'>) => {
      const id = next++;
      setToasts((xs) => {
        // The same message twice in a row (e.g. several failed retries) shows once.
        const rest = xs.filter((x) => !(x.text === t.text && x.tone === t.tone));
        return [...rest.slice(-2), { ...t, id }];
      });
      const ms = t.action ? 5000 : t.tone === 'bad' ? 4500 : 3000;
      timers.current.set(id, setTimeout(() => dismiss(id), ms));
    },
    [dismiss],
  );

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const t of map.values()) clearTimeout(t);
      map.clear();
    };
  }, []);

  return (
    <Ctx.Provider value={push}>
      {children}
      <div
        aria-live="polite"
        data-noprint
        className="pointer-events-none fixed inset-x-0 top-[max(env(safe-area-inset-top),0.75rem)] z-[60] flex flex-col items-center gap-2 px-3"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            role={t.tone === 'bad' ? 'alert' : 'status'}
            onClick={() => dismiss(t.id)}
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
        ))}
      </div>
    </Ctx.Provider>
  );
}

export const useToast = () => useContext(Ctx);
