// The pre-permission sheet for web push, and the Me toggle.
//
// The browser's own permission prompt can be shown only a few times before Chrome mutes it, so we never
// ask on first load. The sheet appears right after a person showed interest (a successful "Remind me" or
// "Follow"), explains what they'd get, and only "Turn on" triggers the real prompt.
//
//   const offerPush = usePushPrompt();
//   await post(`/sellers/${id}/follow`); offerPush({ kind: 'follow', storeName });
//
// Without a PushPromptProvider (tests, isolated renders) usePushPrompt() is a no-op.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useAuth } from '../lib/auth';
import { friendlyError } from '../lib/api';
import { disablePush, enablePush, iosInstallOffer, isIos, isStandalone, pushKey, pushOffer, pushState, snoozePush, syncPushSubscription, type PushState } from '../lib/push';
import { useToast } from './toast';
import { Button, Sheet } from './ui';

export type PushReason = { kind: 'remind'; showTitle?: string; storeName?: string } | { kind: 'follow'; storeName?: string };

type Offer = (reason?: PushReason) => void;
const Ctx = createContext<Offer>(() => undefined);

/** Call after a successful "Remind me" or "Follow". Safe to call any number of times. */
export const usePushPrompt = () => useContext(Ctx);

function headline(r: PushReason | null) {
  if (r?.kind === 'follow') return r.storeName ? `Know when ${r.storeName} goes live` : 'Know when they go live';
  if (r?.kind === 'remind') return r.showTitle ? `Get a ping when “${r.showTitle}” starts` : 'Get a ping when the show starts';
  return 'Turn on notifications';
}

export function PushPromptProvider({ children }: { children: ReactNode }) {
  const { me } = useAuth();
  const toast = useToast();
  const [reason, setReason] = useState<PushReason | null>(null);
  const [open, setOpen] = useState(false);
  /** 'ios': Safari on iPhone/iPad, where push needs Boli on the Home Screen first. */
  const [mode, setMode] = useState<'ask' | 'ios'>('ask');
  const [busy, setBusy] = useState(false);
  /** One sheet per page load at most, however many follows happen. */
  const askedThisVisit = useRef(false);
  const meId = me?.id ?? null;

  // A device that is already allowed re-registers for whoever is logged in now.
  useEffect(() => {
    if (meId) void syncPushSubscription();
  }, [meId]);

  const offer = useCallback<Offer>(
    (r) => {
      if (!meId || askedThisVisit.current) return;
      void (async () => {
        const kind = await pushOffer();
        const ios = !kind && (await iosInstallOffer());
        if ((!kind && !ios) || askedThisVisit.current) return;
        askedThisVisit.current = true;
        if (kind === 'silent') {
          void enablePush().catch(() => undefined);
          return;
        }
        setMode(ios ? 'ios' : 'ask');
        setReason(r ?? null);
        setOpen(true);
      })();
    },
    [meId],
  );

  const notNow = () => {
    snoozePush();
    setOpen(false);
  };
  const turnOn = async () => {
    setBusy(true);
    try {
      const st = await enablePush();
      setOpen(false);
      if (st === 'on') toast({ text: 'Notifications are on. We’ll ping you here.', tone: 'good' });
      else if (st === 'denied') toast({ text: 'Notifications are blocked. You can allow them in your browser’s site settings.', tone: 'info' });
      else if (st === 'off') snoozePush(); // they closed the browser prompt: don't nag
    } catch (e) {
      toast({ text: friendlyError(e), tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Ctx.Provider value={offer}>
      {children}
      <Sheet open={open} onClose={() => !busy && notNow()} title={headline(reason)}>
        {mode === 'ios' ? (
          <div className="space-y-4">
            <p className="text-sm text-muted">On iPhone and iPad, Boli can send notifications once it’s on your Home Screen:</p>
            <ol className="list-decimal space-y-1.5 rounded-xl bg-panel-2 p-3 pl-8 text-sm">
              <li>Tap the Share button in Safari’s toolbar.</li>
              <li>Choose “Add to Home Screen”.</li>
              <li>Open Boli from your Home Screen and turn on notifications in Me.</li>
            </ol>
            <Button size="lg" className="w-full" onClick={notNow}>Got it</Button>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex items-start gap-3 rounded-xl bg-panel-2 p-3 text-sm">
              <span className="text-2xl" aria-hidden="true">🔔</span>
              <ul className="space-y-1 text-muted">
                <li>Shows you follow going live, and 15 minutes before ones you set a reminder for</li>
                <li>When you win, and when your order ships</li>
                <li>When you’re outbid while you’re away from the app</li>
              </ul>
            </div>
            <p className="text-xs text-muted">Your browser asks next. You can turn them off any time in Me.</p>
            <div className="flex flex-col gap-2">
              <Button size="lg" className="w-full" loading={busy} onClick={turnOn}>Turn on notifications</Button>
              <Button variant="ghost" className="w-full" disabled={busy} onClick={notNow}>Not now</Button>
            </div>
          </div>
        )}
      </Sheet>
    </Ctx.Provider>
  );
}

/** Why push can't work in this browser, and what to do about it. */
export function unsupportedHint(ios = isIos(), standalone = isStandalone()): string {
  // iOS only allows web push for apps added to the Home Screen (iOS 16.4+).
  if (ios && !standalone) return 'On iPhone or iPad: tap Share, then “Add to Home Screen”, and open Boli from there to turn on notifications.';
  if (ios) return 'Update to iOS 16.4 or later to get notifications from Boli.';
  return 'This browser can’t show notifications. Open Boli in Chrome, Edge or Firefox to get them.';
}

const STATE_HINT: Record<PushState, string> = {
  unsupported: '',
  disabled: '',
  denied: 'Blocked in your browser. Allow notifications for this site in its settings, then come back.',
  off: 'Live shows, wins, shipping and outbids, even when Boli is closed.',
  on: 'On for this device.',
};

/** The Me page row: shows where push stands on this device and turns it on or off. Hidden when the server has push off. */
export function PushToggle() {
  const toast = useToast();
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  useEffect(() => {
    let alive = true;
    const check = async () => {
      let s = await pushState();
      // Only worth explaining "can't on this browser" when the server could push at all.
      if (s === 'unsupported' && !(await pushKey())) s = 'disabled';
      if (alive && !busyRef.current) setState(s);
    };
    void check();
    // Permission can change in the browser's site settings while Boli stays open: re-read it on return.
    const onVisible = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      alive = false;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);
  if (state === null || state === 'disabled') return null;
  const on = state === 'on';
  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (on) {
        await disablePush({ optOut: true });
        setState('off');
        toast({ text: 'Notifications turned off on this device', tone: 'info' });
      } else {
        const st = await enablePush();
        setState(st);
        if (st === 'on') toast({ text: 'Notifications are on', tone: 'good' });
        else if (st === 'denied') toast({ text: 'Notifications are blocked in your browser settings', tone: 'bad' });
      }
    } catch (e) {
      toast({ text: friendlyError(e), tone: 'bad' });
      setState(await pushState());
    } finally {
      setBusy(false);
    }
  };
  const canToggle = state === 'on' || state === 'off';
  return (
    <div className="flex items-center gap-3 px-4 py-3.5">
      <span className="text-lg" aria-hidden="true">📲</span>
      <div className="min-w-0 flex-1">
        <div className="font-medium" id="push-toggle-label">Push notifications</div>
        <div className="text-xs text-muted">{state === 'unsupported' ? unsupportedHint() : STATE_HINT[state]}</div>
      </div>
      {canToggle && (
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby="push-toggle-label"
          disabled={busy}
          onClick={toggle}
          className={`tap-44 relative h-7 w-12 shrink-0 rounded-full transition disabled:opacity-50 ${on ? 'bg-good' : 'bg-white/15'}`}
        >
          <span className={`absolute top-0.5 size-6 rounded-full bg-white shadow transition-all ${on ? 'left-[22px]' : 'left-0.5'}`} />
        </button>
      )}
    </div>
  );
}
