import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { useNavigate } from 'react-router';
import { friendlyError } from '../lib/api';
import { catEmoji } from '../lib/format';
import { shareLink } from '../lib/share';
import { usePageTitle } from '../lib/title';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'good';
// Filled buttons use the darker brand/red so white text stays readable (WCAG AA, 4.5:1).
const VARIANT: Record<Variant, string> = {
  primary: 'bg-brand-strong text-white hover:bg-brand-deep active:scale-[0.98]',
  secondary: 'bg-panel-2 text-white border border-line hover:border-muted/50',
  ghost: 'bg-transparent text-white hover:bg-white/5',
  danger: 'bg-bad-strong text-white hover:brightness-110',
  good: 'bg-good text-black hover:brightness-110',
};

export function Button({
  variant = 'primary',
  size = 'md',
  loading,
  className = '',
  children,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: 'sm' | 'md' | 'lg'; loading?: boolean }) {
  const sz = size === 'sm' ? 'h-9 px-3 text-sm' : size === 'lg' ? 'h-14 px-6 text-lg' : 'h-11 px-4';
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={`inline-flex items-center justify-center gap-2 rounded-xl font-semibold transition disabled:opacity-50 disabled:pointer-events-none ${sz} ${VARIANT[variant]} ${className}`}
    >
      {loading ? <Spinner small /> : children}
    </button>
  );
}

/** Said after the name of a link that opens a new tab (WCAG G201), so screen-reader users aren't lost. */
export const NEW_TAB = 'opens in a new tab';
/**
 * Visually hidden ", opens in a new tab" for inside a link that opens a new tab. (A comma rather than a leading space:
 * accessible-name computations trim each part, which would glue "Terms of Use(opens…" together.)
 */
export const NewTabNote = () => <span className="sr-only">, {NEW_TAB}</span>;

export function Spinner({ small }: { small?: boolean }) {
  return (
    <span
      role="status"
      className={`inline-block animate-spin rounded-full border-2 border-current border-t-transparent ${small ? 'size-4' : 'size-7 text-brand'}`}
      aria-label="Loading"
    />
  );
}

export function PageSpinner() {
  return (
    <div className="flex min-h-[50vh] items-center justify-center">
      <Spinner />
    </div>
  );
}

export function Card({ className = '', children, onClick }: { className?: string; children: ReactNode; onClick?: () => void }) {
  const onKeyDown = onClick
    ? (e: ReactKeyboardEvent<HTMLDivElement>) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          onClick();
        }
      }
    : undefined;
  return (
    <div
      onClick={onClick}
      onKeyDown={onKeyDown}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      className={`rounded-2xl border border-line bg-panel ${onClick ? 'cursor-pointer active:scale-[0.99] transition' : ''} ${className}`}
    >
      {children}
    </div>
  );
}

/** The id of the Field's hint or error, for the Input / Textarea / Select inside it. */
const FieldMessage = createContext<string | undefined>(undefined);
const joinIds = (...ids: (string | undefined)[]) => ids.filter(Boolean).join(' ') || undefined;

/**
 * A labelled form control. The hint or error sits outside the <label> (so it isn't read as part of the field's
 * name) and is linked to the Input / Textarea / Select inside with aria-describedby.
 */
export function Field({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string; children: ReactNode }) {
  const msgId = useId();
  const message = error ? (
    <span id={msgId} role="alert" className="block text-xs text-bad">
      {error}
    </span>
  ) : hint ? (
    <span id={msgId} className="block text-xs text-muted">
      {hint}
    </span>
  ) : null;
  return (
    <div className="space-y-1.5">
      <label className="block space-y-1.5">
        <span className="text-sm font-medium text-muted">{label}</span>
        <FieldMessage.Provider value={message ? msgId : undefined}>{children}</FieldMessage.Provider>
      </label>
      {message}
    </div>
  );
}

/** An error under a form, read out as soon as it shows. */
export function InlineError({ id, text }: { id?: string; text: string | null }) {
  if (!text) return null;
  return (
    <p id={id} role="alert" className="text-sm text-bad">
      {text}
    </p>
  );
}

const inputCls = 'w-full rounded-xl border border-line bg-panel-2 px-3.5 py-3 outline-none focus:border-brand placeholder:text-muted/60 aria-[invalid=true]:border-bad';
export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => {
  const msg = useContext(FieldMessage);
  return <input {...p} aria-describedby={joinIds(p['aria-describedby'], msg)} className={`${inputCls} ${p.className ?? ''}`} />;
};
export const Textarea = (p: TextareaHTMLAttributes<HTMLTextAreaElement>) => {
  const msg = useContext(FieldMessage);
  return <textarea {...p} aria-describedby={joinIds(p['aria-describedby'], msg)} className={`${inputCls} min-h-24 ${p.className ?? ''}`} />;
};
export const Select = (p: SelectHTMLAttributes<HTMLSelectElement>) => {
  const msg = useContext(FieldMessage);
  return <select {...p} aria-describedby={joinIds(p['aria-describedby'], msg)} className={`${inputCls} ${p.className ?? ''}`} />;
};

export function Badge({ children, tone = 'default' }: { children: ReactNode; tone?: 'default' | 'live' | 'good' | 'bad' | 'gold' | 'brand' }) {
  const t = {
    default: 'bg-white/10 text-white',
    live: 'bg-bad-strong text-white',
    good: 'bg-good/15 text-good',
    bad: 'bg-bad/15 text-bad',
    gold: 'bg-gold/15 text-gold',
    brand: 'bg-brand-soft text-brand',
  }[tone];
  return <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide ${t}`}>{children}</span>;
}

export function LiveBadge() {
  return (
    <Badge tone="live">
      <span className="size-1.5 animate-pulse rounded-full bg-white" /> Live
    </Badge>
  );
}

export function Empty({ icon = '🫙', title, body, action }: { icon?: string; title: string; body?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-14 text-center">
      <div className="mb-3 text-5xl" aria-hidden="true">{icon}</div>
      <div className="font-semibold">{title}</div>
      {body && <p className="mt-1 max-w-xs text-sm text-muted">{body}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

/** Calls fn; while the returned promise is pending, `busy` is true. Ignores taps while busy. */
function useAsyncAction(fn?: () => unknown) {
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const run = () => {
    if (inFlight.current || !fn) return;
    const r = fn();
    if (r && typeof (r as Promise<unknown>).then === 'function') {
      inFlight.current = true;
      setBusy(true);
      const done = () => {
        inFlight.current = false;
        if (alive.current) setBusy(false);
      };
      (r as Promise<unknown>).then(done, done);
    }
  };
  return [busy, run] as const;
}

/**
 * A load failed. Says what happened in plain words and offers Retry.
 * `compact` renders a one-line row for use inside a section.
 */
export function ErrorState({
  title,
  body,
  error,
  onRetry,
  retryLabel = 'Try again',
  compact,
  action,
}: {
  title?: string;
  body?: ReactNode;
  /** The thrown error; its message is used when no body is given. */
  error?: unknown;
  onRetry?: () => unknown;
  retryLabel?: string;
  compact?: boolean;
  action?: ReactNode;
}) {
  const [retrying, retry] = useAsyncAction(onRetry);
  const text = body ?? (error !== undefined ? friendlyError(error) : 'Check your internet connection and try again.');
  if (compact) {
    return (
      <div role="alert" className="flex items-center justify-between gap-3 rounded-xl border border-line bg-panel px-3 py-2.5 text-sm">
        <span className="min-w-0 text-muted">{title ?? text}</span>
        {onRetry && (
          <Button size="sm" variant="secondary" loading={retrying} onClick={retry}>
            {retryLabel}
          </Button>
        )}
      </div>
    );
  }
  return (
    <div role="alert" className="flex flex-col items-center px-6 py-14 text-center">
      <div className="mb-3 text-5xl" aria-hidden="true">📡</div>
      <div className="font-semibold">{title ?? 'Couldn’t load this'}</div>
      <p className="mt-1 max-w-xs text-sm text-muted">{text}</p>
      {(onRetry || action) && (
        <div className="mt-5 flex flex-col items-center gap-3">
          {onRetry && (
            <Button variant="secondary" loading={retrying} onClick={retry}>
              {retryLabel}
            </Button>
          )}
          {action}
        </div>
      )}
    </div>
  );
}

/** Item / show image with a friendly placeholder when no photo was uploaded (or it fails to load). */
export function Thumb({ src, category, title, className = '' }: { src?: string | null; category?: string | null; title?: string; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (src && failed !== src) {
    return <img src={src} alt={title ?? ''} className={`object-cover ${className}`} loading="lazy" decoding="async" onError={() => setFailed(src)} />;
  }
  const hue = [...(title ?? 'x')].reduce((h, c) => h + c.charCodeAt(0), 0) % 360;
  return (
    <div
      role={title ? 'img' : undefined}
      aria-label={title || undefined}
      className={`flex items-center justify-center ${className}`}
      style={{ background: `linear-gradient(135deg, hsl(${hue} 70% 28%), hsl(${(hue + 40) % 360} 70% 14%))` }}
    >
      <span className="text-3xl drop-shadow" aria-hidden="true">{catEmoji(category)}</span>
    </div>
  );
}

export function Avatar({ name, size = 36 }: { name: string; size?: number }) {
  const hue = [...name].reduce((h, c) => h + c.charCodeAt(0), 0) % 360;
  return (
    <div
      aria-hidden="true"
      className="flex shrink-0 items-center justify-center rounded-full font-bold text-white"
      style={{ width: size, height: size, fontSize: size * 0.42, background: `hsl(${hue} 60% 40%)` }}
    >
      {name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 1).toUpperCase() || '?'}
    </div>
  );
}

// ---------------------------------------------------------------- sheets (dialogs)
// Open sheets form a stack: Escape and the Tab trap only act on the top one, and the page behind
// doesn't scroll while any sheet is open.
const openSheets: number[] = [];
let sheetSeq = 0;
let scrollLocks = 0;
let savedOverflow = '';
const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

function lockScroll() {
  if (scrollLocks++ === 0) {
    savedOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
}
function unlockScroll() {
  scrollLocks = Math.max(0, scrollLocks - 1);
  if (scrollLocks === 0) document.body.style.overflow = savedOverflow;
}

export function Sheet({
  open,
  onClose,
  title,
  label,
  children,
  layer = 50,
}: {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  /** Accessible name when there is no visible title. */
  label?: string;
  children: ReactNode;
  /** z-index; confirm sheets sit above ordinary sheets. */
  layer?: number;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const id = ++sheetSeq;
    openSheets.push(id);
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = panel.current;
    lockScroll();
    // Focus the dialog itself rather than its first input, so phones don't pop the keyboard.
    // An autoFocus field inside keeps its focus.
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (openSheets[openSheets.length - 1] !== id) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab' || !el) return;
      const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (items.length === 0) {
        e.preventDefault();
        el.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!el.contains(active)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && (active === first || active === el)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      const i = openSheets.indexOf(id);
      if (i >= 0) openSheets.splice(i, 1);
      unlockScroll();
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 flex items-end justify-center bg-black/60 sm:items-center" style={{ zIndex: layer }} onClick={() => onCloseRef.current()}>
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-label={title ? undefined : label}
        tabIndex={-1}
        className="animate-slide-up safe-bottom max-h-[85dvh] w-full max-w-lg overflow-y-auto overscroll-contain rounded-t-3xl border border-line bg-panel p-5 outline-none sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-line sm:hidden" aria-hidden="true" />
        {title && (
          <h3 id={titleId} className="mb-4 text-lg font-bold">
            {title}
          </h3>
        )}
        {children}
      </div>
    </div>
  );
}

/**
 * "Are you sure?" for anything that moves money or can't be undone.
 * If onConfirm returns a promise, the button shows a spinner and ignores further taps until it settles.
 */
export function ConfirmSheet({
  open,
  title,
  body,
  confirmLabel,
  cancelLabel = 'Cancel',
  tone = 'primary',
  busy,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  body?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: 'primary' | 'danger' | 'good';
  busy?: boolean;
  onConfirm: () => unknown;
  onClose: () => void;
}) {
  const [pending, run] = useAsyncAction(onConfirm);
  const working = !!busy || pending;
  return (
    <Sheet open={open} onClose={() => !working && onClose()} title={title} layer={55}>
      {body ? <div className="space-y-2 text-sm leading-relaxed text-white/80">{body}</div> : null}
      <div className="mt-5 flex flex-col gap-2">
        <Button size="lg" variant={tone} loading={working} onClick={run}>
          {confirmLabel}
        </Button>
        <Button variant="ghost" disabled={working} onClick={onClose}>
          {cancelLabel}
        </Button>
      </div>
    </Sheet>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: { id: T; label: string; count?: number }[]; value: T; onChange: (v: T) => void }) {
  return (
    <div className="no-scrollbar flex gap-2 overflow-x-auto">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          aria-pressed={value === t.id}
          onClick={() => onChange(t.id)}
          className={`shrink-0 rounded-full px-4 py-2 text-sm font-semibold transition ${value === t.id ? 'bg-white text-black' : 'bg-panel-2 text-muted'}`}
        >
          {t.label}
          {t.count ? <span className="ml-1.5 rounded-full bg-brand-strong px-1.5 text-xs text-white">{t.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

/** True when this tab was reached by in-app navigation, so "back" has somewhere to go. */
export const canGoBack = () => ((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0;

export function TopBar({
  title,
  back,
  right,
  pageTitle,
}: {
  title: ReactNode;
  back?: boolean | string;
  right?: ReactNode;
  /** The browser tab title; defaults to `title` when that is plain text. */
  pageTitle?: string;
}) {
  const nav = useNavigate();
  usePageTitle(pageTitle ?? (typeof title === 'string' ? title : undefined));
  return (
    // safe-top: an installed iPhone app draws under the status bar (viewport-fit=cover).
    <header className="safe-top sticky top-0 z-30 border-b border-line bg-ink/90 backdrop-blur">
      <div className="flex h-14 items-center gap-2 px-3">
        {back && (
          <button
            type="button"
            onClick={() => (typeof back === 'string' ? nav(back) : canGoBack() ? nav(-1) : nav('/'))}
            className="tap-44 relative flex size-10 shrink-0 items-center justify-center rounded-full hover:bg-white/10"
            aria-label="Back"
          >
            ←
          </button>
        )}
        <h1 className="min-w-0 flex-1 truncate text-lg font-bold">{title}</h1>
        {right}
      </div>
    </header>
  );
}

// ---------------------------------------------------------------- connectivity
/** navigator.onLine, kept up to date. */
export function useOnline() {
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine !== false);
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    setOnline(navigator.onLine !== false);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);
  return online;
}

/** Slim notice at the top while the phone is offline. Rendered once for the whole app (App.tsx). */
export function OfflineBanner() {
  const online = useOnline();
  if (online) return null;
  return (
    <div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 top-0 z-[59] flex justify-center px-3 pt-[max(env(safe-area-inset-top),0.5rem)]">
      <div className="rounded-full bg-bad-strong px-3 py-1 text-xs font-semibold text-white shadow-lg">You’re offline · bids and payments are paused</div>
    </div>
  );
}

// ---------------------------------------------------------------- share
export function ShareIcon({ className = 'size-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4" />
    </svg>
  );
}

/**
 * Native share sheet on phones, WhatsApp link elsewhere.
 * variant "icon": round translucent button for use on images; "tile": square button the height of a
 * Button (sits next to one); "button": full Button with a label.
 */
export function ShareButton({
  title,
  text,
  url,
  label = 'Share',
  variant = 'icon',
  className = '',
}: {
  title: string;
  text?: string;
  url: string;
  label?: string;
  variant?: 'icon' | 'tile' | 'button';
  className?: string;
}) {
  const onClick = (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    void shareLink({ title, text: text ?? title, url });
  };
  if (variant === 'button') {
    return (
      <Button type="button" variant="secondary" className={className} onClick={onClick} aria-label={label}>
        <ShareIcon /> Share
      </Button>
    );
  }
  // The 44px touch area needs a positioned button; a caller placing it absolutely already provides that.
  const positioned = /(^|\s)(absolute|fixed|sticky)(\s|$)/.test(className) ? '' : 'relative ';
  const look =
    variant === 'tile'
      ? 'size-11 rounded-xl border border-line bg-panel-2 hover:border-muted/50'
      : `tap-44 ${positioned}size-9 rounded-full bg-black/55 backdrop-blur`;
  return (
    <button type="button" onClick={onClick} aria-label={label} className={`flex shrink-0 items-center justify-center text-white transition active:scale-95 ${look} ${className}`}>
      <ShareIcon className={variant === 'tile' ? 'size-5' : 'size-4'} />
    </button>
  );
}
