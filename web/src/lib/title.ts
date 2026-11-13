// The browser tab / app switcher title for each page: "My orders · Boli".
import { useEffect } from 'react';

/** Matches index.html; shown on Home and whenever a page sets no title of its own. */
export const DEFAULT_TITLE = 'Boli · Live Auctions';

export const pageTitle = (title: string | null) => {
  const t = title?.trim();
  return t ? `${t} · Boli` : DEFAULT_TITLE;
};

/**
 * Sets document.title while the calling component is mounted. `undefined` leaves the title alone (e.g. a
 * TopBar whose page sets its own), `null` means the default title. The default comes back on unmount.
 */
export function usePageTitle(title: string | null | undefined) {
  useEffect(() => {
    if (title === undefined || typeof document === 'undefined') return;
    document.title = pageTitle(title);
    return () => {
      document.title = DEFAULT_TITLE;
    };
  }, [title]);
}
