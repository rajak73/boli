import { useEffect } from 'react';
import { isRouteErrorResponse, useLocation, useNavigate, useRouteError } from 'react-router';

/** A lazy chunk from an older build is gone after a deploy (or the network dropped mid-load). */
export function isChunkLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err ?? '');
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError|Unable to preload CSS|Loading chunk .* failed/i.test(msg);
}

/**
 * The screen for errors thrown while rendering. Needs no providers.
 *
 * `page`: rendered inside the app's providers (App.tsx wraps every page in it), so the session, toasts and the
 * live connection survive a crash in one screen, and "Try again" re-mounts that screen without reloading Boli.
 * Without it, it is the last-resort root screen, which can only reload.
 */
export function AppError({ page = false }: { page?: boolean }) {
  const err = useRouteError();
  const nav = useNavigate();
  const loc = useLocation();
  const chunk = isChunkLoadError(err);
  useEffect(() => {
    console.error(page ? '[app] page error' : '[app] route error', err);
  }, [err, page]);
  const detail = isRouteErrorResponse(err) ? `${err.status} ${err.statusText}` : null;
  // Navigating to the same place clears the router's error state and mounts the page afresh.
  const retry = () => nav(`${loc.pathname}${loc.search}${loc.hash}`, { replace: true, state: loc.state });
  const canRetry = page && !chunk;
  return (
    <div className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center px-6 text-center">
      <div className="mb-3 text-5xl" aria-hidden="true">{chunk ? '✨' : '😵'}</div>
      <h1 className="text-xl font-bold">{chunk ? 'A new version of Boli is available' : 'Something went wrong'}</h1>
      <p className="mt-2 max-w-xs text-sm text-muted">
        {chunk
          ? 'Tap below to load the latest version. You stay logged in.'
          : canRetry
            ? 'Sorry about that. Your wallet and bids are safe. Try again, or reload Boli if it keeps happening.'
            : 'Sorry about that. Reloading usually fixes it; your wallet and bids are safe.'}
      </p>
      {detail && <p className="mt-1 text-xs text-muted">{detail}</p>}
      {canRetry && (
        <button type="button" onClick={retry} className="mt-6 h-12 w-full max-w-xs rounded-xl bg-brand-strong font-semibold text-white">
          Try again
        </button>
      )}
      <button
        type="button"
        onClick={() => window.location.reload()}
        className={
          canRetry
            ? 'mt-3 h-12 w-full max-w-xs rounded-xl border border-line font-semibold text-white'
            : 'mt-6 h-12 w-full max-w-xs rounded-xl bg-brand-strong font-semibold text-white'
        }
      >
        {chunk ? 'Tap to reload' : 'Reload'}
      </button>
      <a href="/" className="mt-4 text-sm font-semibold text-muted underline">
        Go to home
      </a>
    </div>
  );
}
