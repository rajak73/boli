// The login challenge (round 6): Cloudflare Turnstile, shown only when the server answers a code request with
// CAPTCHA_REQUIRED (one phone asked for codes from several networks in an hour). Usually it passes by itself
// in a second or two; sometimes it asks for a tap. The page's CSP allows its script only while the server has it on.
import { useEffect, useRef, useState } from 'react';

interface TurnstileOptions {
  sitekey: string;
  action?: string;
  theme?: 'auto' | 'light' | 'dark';
  size?: 'normal' | 'flexible' | 'compact';
  callback: (token: string) => void;
  'error-callback'?: () => void;
  'expired-callback'?: () => void;
}

export interface TurnstileApi {
  render(el: HTMLElement, opts: TurnstileOptions): string | undefined;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

export const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

let loading: Promise<TurnstileApi> | null = null;

/** Loads Cloudflare's script once (later calls share it); a failed load can be retried. */
export function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  loading ??= new Promise<TurnstileApi>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = TURNSTILE_SCRIPT;
    s.async = true;
    s.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error('Turnstile did not start')));
    s.onerror = () => reject(new Error('Turnstile did not load'));
    document.head.appendChild(s);
  }).catch((err) => {
    loading = null;
    throw err;
  });
  return loading;
}

/** For tests: forget the cached script load. */
export function resetTurnstileLoader() {
  loading = null;
}

export function Challenge({ siteKey, onToken }: { siteKey: string; onToken: (token: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const tokenCb = useRef(onToken);
  tokenCb.current = onToken;
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let widget: string | undefined;
    let gone = false;
    setProblem(null);
    loadTurnstile().then(
      (t) => {
        if (gone || !box.current) return;
        widget = t.render(box.current, {
          sitekey: siteKey,
          action: 'otp',
          theme: 'dark',
          size: 'flexible',
          callback: (token) => {
            if (!gone) tokenCb.current(token);
          },
          'error-callback': () => {
            if (!gone) setProblem("The check couldn't run. Check your connection and try again.");
          },
          'expired-callback': () => {
            if (!gone) setProblem('The check expired. Try again.');
          },
        });
      },
      () => {
        if (!gone) setProblem("The check couldn't load. Check your connection and try again.");
      },
    );
    return () => {
      gone = true;
      if (widget !== undefined) {
        try {
          window.turnstile?.remove(widget);
        } catch {
          // already gone
        }
      }
    };
  }, [siteKey, attempt]);

  return (
    <section aria-label="Security check" className="space-y-2 rounded-xl border border-line bg-panel-2 p-3">
      <p className="text-sm">One quick check before we text you a code.</p>
      <div ref={box} className="min-h-[65px]" />
      {problem && (
        <div className="flex items-center justify-between gap-3 text-sm">
          <p role="alert" className="text-bad">{problem}</p>
          <button type="button" className="shrink-0 py-1 font-semibold text-brand" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        </div>
      )}
    </section>
  );
}
