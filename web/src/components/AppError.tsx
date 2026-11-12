import { useEffect } from 'react';
import { isRouteErrorResponse, useRouteError } from 'react-router';

/** A lazy chunk from an older build is gone after a deploy (or the network dropped mid-load). */
export function isChunkLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err ?? '');
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError|Unable to preload CSS|Loading chunk .* failed/i.test(msg);
}

/** Last-resort screen for errors thrown while rendering (root errorElement). Needs no providers. */
export function AppError() {
  const err = useRouteError();
  const chunk = isChunkLoadError(err);
  useEffect(() => {
    console.error('[app] route error', err);
  }, [err]);
  const detail = isRouteErrorResponse(err) ? `${err.status} ${err.statusText}` : null;
  return (
    <div className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center px-6 text-center">
      <div className="mb-3 text-5xl" aria-hidden="true">{chunk ? '✨' : '😵'}</div>
      <h1 className="text-xl font-bold">{chunk ? 'A new version of Boli is available' : 'Something went wrong'}</h1>
      <p className="mt-2 max-w-xs text-sm text-muted">
        {chunk ? 'Tap below to load the latest version. You stay logged in.' : 'Sorry about that. Reloading usually fixes it; your wallet and bids are safe.'}
      </p>
      {detail && <p className="mt-1 text-xs text-muted">{detail}</p>}
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="mt-6 h-12 w-full max-w-xs rounded-xl bg-brand-strong font-semibold text-white"
      >
        {chunk ? 'Tap to reload' : 'Reload'}
      </button>
      <a href="/" className="mt-4 text-sm font-semibold text-muted underline">
        Go to home
      </a>
    </div>
  );
}
