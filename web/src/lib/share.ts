// Share a Boli link: the phone's native share sheet when there is one, otherwise WhatsApp
// (India's main channel for collector groups).

export type ShareResult = 'shared' | 'whatsapp' | 'cancelled';

export interface SharePayload {
  title: string;
  text: string;
  /** App path ("/show/123") or absolute URL. */
  url: string;
}

export function absoluteUrl(pathOrUrl: string): string {
  try {
    return new URL(pathOrUrl, window.location.origin).toString();
  } catch {
    return pathOrUrl;
  }
}

export const whatsappShareUrl = (text: string, url: string) =>
  `https://wa.me/?text=${encodeURIComponent(`${text}\n${url}`)}`;

type ShareNavigator = Navigator & {
  share?: (data: ShareData) => Promise<void>;
  canShare?: (data: ShareData) => boolean;
};

export async function shareLink({ title, text, url }: SharePayload): Promise<ShareResult> {
  const abs = absoluteUrl(url);
  const nav = navigator as ShareNavigator;
  const data: ShareData = { title, text, url: abs };
  if (typeof nav.share === 'function' && (typeof nav.canShare !== 'function' || nav.canShare(data))) {
    try {
      await nav.share(data);
      return 'shared';
    } catch (e) {
      // The person closed the share sheet: do nothing. Any other failure falls back to WhatsApp.
      if ((e as { name?: string } | null)?.name === 'AbortError') return 'cancelled';
    }
  }
  window.open(whatsappShareUrl(text, abs), '_blank', 'noopener,noreferrer');
  return 'whatsapp';
}
