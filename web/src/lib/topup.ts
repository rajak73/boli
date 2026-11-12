// Wallet top-up flow (Razorpay Checkout, or the dev provider that credits instantly).
// Shared by the Wallet page and any in-room "add money" sheet.
import { useEffect, useRef, useState } from 'react';
import { useToast } from '../components/toast';
import { friendlyError, get, post } from './api';
import { useAuth } from './auth';

declare global {
  interface Window {
    Razorpay?: any;
  }
}

export const TOPUP_MIN_PAISE = 100_00; // ₹100, same as the server
export const TOPUP_MAX_PAISE = 1_00_000_00; // ₹1,00,000

/** Rupees to suggest for a bid that needs `requiredPaise` when `availablePaise` is free (min ₹100). */
export function suggestTopUpRupees(requiredPaise: number, availablePaise: number): number {
  const shortfall = Math.max(0, requiredPaise - Math.max(0, availablePaise));
  return Math.max(TOPUP_MIN_PAISE / 100, Math.ceil(shortfall / 100));
}

let razorpayLoading: Promise<void> | null = null;
export function loadRazorpay(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  razorpayLoading ??= new Promise<void>((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.onload = () => res();
    s.onerror = () => {
      razorpayLoading = null;
      s.remove();
      rej(new Error('Couldn’t open the payment page. Check your connection and try again.'));
    };
    document.body.appendChild(s);
  });
  return razorpayLoading;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CONFIRM_POLL_MS = 3000;
const CONFIRM_POLLS = 10; // ~30 s

export function useTopUp(opts: { onCredited?: (amountPaise: number) => void } = {}) {
  const { me, refreshWallet } = useAuth();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const onCredited = useRef(opts.onCredited);
  onCredited.current = opts.onCredited;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const finish = () => {
    inFlight.current = false;
    if (alive.current) setBusy(false);
  };

  const credited = async (amountPaise: number) => {
    await refreshWallet();
    toast({ text: 'Money added to your wallet', tone: 'good' });
    onCredited.current?.(amountPaise);
  };

  /** /verify failed (often a weak signal after the UPI app): the webhook may still credit it, so watch for it. */
  const waitForCredit = async (topupId: string, amountPaise: number) => {
    if (alive.current) setConfirming(true);
    toast({ text: 'Payment received, confirming…', tone: 'info' });
    try {
      for (let i = 0; i < CONFIRM_POLLS; i++) {
        await sleep(CONFIRM_POLL_MS);
        try {
          const w = await get<{ history?: { kind: string; refId?: string }[] }>('/wallet');
          if (w.history?.some((h) => h.kind === 'topup' && h.refId === topupId)) {
            await credited(amountPaise);
            return;
          }
        } catch {
          /* still offline: keep waiting */
        }
      }
      toast({
        text: 'We couldn’t confirm the payment yet. If money left your account it will appear here within a few minutes. Please don’t pay again.',
        tone: 'bad',
      });
    } finally {
      if (alive.current) setConfirming(false);
    }
  };

  const topUp = async (amountPaise: number) => {
    if (inFlight.current) return;
    if (!Number.isInteger(amountPaise) || amountPaise < TOPUP_MIN_PAISE || amountPaise > TOPUP_MAX_PAISE) {
      toast({ text: 'Add between ₹100 and ₹1,00,000 at a time', tone: 'bad' });
      return;
    }
    inFlight.current = true;
    setBusy(true);
    let checkoutOpen = false;
    try {
      const r = await post<any>('/wallet/topups', { amountPaise });
      if (r.provider === 'dev') {
        await credited(amountPaise);
        return;
      }
      await loadRazorpay();
      const rzp = new window.Razorpay!({
        key: r.keyId,
        order_id: r.orderId,
        amount: r.amountPaise,
        currency: 'INR',
        name: 'Boli',
        description: 'Wallet top-up',
        prefill: { contact: me?.phone },
        theme: { color: '#ff5a1f' },
        modal: { ondismiss: finish },
        handler: async (resp: unknown) => {
          try {
            await post(`/wallet/topups/${r.topupId}/verify`, resp);
            await credited(amountPaise);
          } catch {
            await waitForCredit(r.topupId, amountPaise);
          } finally {
            finish();
          }
        },
      });
      rzp.on?.('payment.failed', (resp: any) => {
        toast({ text: resp?.error?.description ?? 'Payment failed. No money was taken.', tone: 'bad' });
      });
      rzp.open();
      checkoutOpen = true;
    } catch (e) {
      toast({ text: friendlyError(e), tone: 'bad' });
    } finally {
      // While Razorpay's sheet is open, the handler/ondismiss above end the busy state.
      if (!checkoutOpen) finish();
    }
  };

  return { topUp, busy: busy || confirming, confirming };
}
