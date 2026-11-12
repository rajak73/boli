import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { registerServiceWorker } from './lib/push';
import './index.css';

const RELOAD_AT_KEY = 'boli.chunkReloadAt';
const RELOAD_GAP_MS = 10_000;

/**
 * After a deploy, a tab opened earlier asks for chunk files that no longer exist (PROD-6).
 * Reload once to pick up the new build. If we already reloaded in the last 10 s (or can't
 * remember whether we did), let the error screen offer a manual reload instead of looping.
 * Returns true when it reloads.
 */
export function handlePreloadError(event: Event, now = Date.now()): boolean {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_AT_KEY) || 0);
    if (now - last < RELOAD_GAP_MS) return false;
    sessionStorage.setItem(RELOAD_AT_KEY, String(now));
  } catch {
    return false; // storage blocked: no way to prevent a reload loop
  }
  event.preventDefault();
  window.location.reload();
  return true;
}

window.addEventListener('vite:preloadError', (e) => handlePreloadError(e));

// Web push needs the service worker (https or localhost only; a no-op elsewhere and in old browsers).
registerServiceWorker();

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
