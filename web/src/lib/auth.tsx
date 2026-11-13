import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useToast } from '../components/toast';
import { ApiError, get, tokenStore, UNAUTHORIZED_EVENT } from './api';
import { safeInternalPath } from './links';
import { disablePush } from './push';
import { ensureSocketToken, reconnectSocket, SESSION_CHECK_EVENT, SOCKET_REFUSED_EVENT, subscribe } from './socket';

export interface Address {
  name: string;
  phone: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  pincode: string;
}

export interface Me {
  id: string;
  phone: string;
  handle: string;
  name: string;
  interests: string[];
  isAdult: boolean;
  onboarded: boolean;
  address: Address | null;
  isAdmin: boolean;
  strikes: number;
  /**
   * Suspended by Boli (a restricted session: orders, wallet, withdrawals and the data download only). Absent from
   * older servers.
   */
  banned?: boolean;
  sellerStatus: 'pending' | 'approved' | 'rejected' | 'suspended' | null;
  storeName: string | null;
  /**
   * Exposure limit (paise): open bid holds plus unshipped orders may not go above it. ₹25,000 for new
   * accounts, ₹1,00,000 after 3 delivered orders, or an admin override. Absent from older servers.
   */
  bidLimitPaise?: number | null;
  /** What currently counts against bidLimitPaise (paise): active holds + paid/packed/shipped/disputed orders. */
  exposurePaise?: number | null;
}

export interface WalletSummary {
  balance: number;
  held: number;
  available: number;
}

interface AuthState {
  me: Me | null;
  loading: boolean;
  /** The last /me check failed for a network or server reason (the session itself is still valid). */
  authError: boolean;
  wallet: WalletSummary | null;
  unread: number;
  setUnread: (n: number) => void;
  refresh: () => Promise<Me | null>;
  refreshWallet: () => Promise<void>;
  login: (token: string) => Promise<Me | null>;
  logout: () => void;
}

interface NotifyPayload {
  kind: string;
  title: string;
  link?: string | null;
  showId?: string;
}

const AuthCtx = createContext<AuthState>(null as unknown as AuthState);
const TOKEN_STORAGE_KEY = 'boli.token'; // same key as tokenStore in api.ts
const RETRY_MS = [2_000, 5_000, 10_000, 30_000];

const inShowRoom = (showId?: string) => !!showId && window.location.pathname === `/show/${showId}`;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState(false);
  const [wallet, setWallet] = useState<WalletSummary | null>(null);
  const [unread, setUnread] = useState(0);
  const toast = useToast();
  const meRef = useRef<Me | null>(null);
  meRef.current = me;
  const retry = useRef<{ timer: ReturnType<typeof setTimeout> | null; attempt: number }>({ timer: null, attempt: 0 });

  const signedOut = useCallback(() => {
    setMe(null);
    setWallet(null);
    setUnread(0);
    setAuthError(false);
  }, []);

  const refreshWallet = useCallback(async () => {
    if (!tokenStore.get()) {
      setWallet(null);
      return;
    }
    try {
      const w = await get<WalletSummary>('/wallet');
      setWallet({ balance: w.balance, held: w.held, available: w.available });
    } catch {
      /* keep the last known balance; a 401 arrives through UNAUTHORIZED_EVENT */
    }
  }, []);

  const refreshUnread = useCallback(() => {
    if (!tokenStore.get()) return;
    get<{ unread: number }>('/me/notifications')
      .then((n) => setUnread(n.unread))
      .catch(() => undefined);
  }, []);

  const refresh = useCallback(async (): Promise<Me | null> => {
    if (retry.current.timer) clearTimeout(retry.current.timer);
    retry.current.timer = null;
    // Live events must come as the account we're about to show (the token may have changed underneath).
    ensureSocketToken();
    const used = tokenStore.get();
    if (!used) {
      signedOut();
      setLoading(false);
      return null;
    }
    try {
      const m = await get<Me>('/me');
      // Logged in as someone else meanwhile: the refresh started by that login shows the new account.
      if (tokenStore.get() !== used) return meRef.current;
      setMe(m);
      setAuthError(false);
      retry.current.attempt = 0;
      refreshUnread();
      void refreshWallet();
      return m;
    } catch (e) {
      // A newer token was stored while this request was in flight: its own refresh decides.
      if (tokenStore.get() !== used) return meRef.current;
      const status = e instanceof ApiError ? e.status : 0;
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        // The token is no good (expired, revoked, banned, user gone): sign out cleanly.
        if (status !== 401) tokenStore.clear(); // api.ts already cleared it on 401
        signedOut();
        reconnectSocket();
        return null;
      }
      // Offline, timeout or a server error: the session is fine. Keep what we have and retry.
      setAuthError(true);
      const delay = RETRY_MS[Math.min(retry.current.attempt++, RETRY_MS.length - 1)];
      retry.current.timer = setTimeout(() => {
        retry.current.timer = null;
        void refresh();
      }, delay);
      return meRef.current;
    } finally {
      setLoading(false);
    }
  }, [refreshUnread, refreshWallet, signedOut]);

  useEffect(() => {
    void refresh();
    const r = retry.current;
    return () => {
      if (r.timer) clearTimeout(r.timer);
      r.timer = null;
    };
  }, [refresh]);

  // Session changes from outside this provider.
  useEffect(() => {
    const onUnauthorized = () => {
      signedOut();
      reconnectSocket();
    };
    // Another tab logged in or out (localStorage is shared).
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== TOKEN_STORAGE_KEY) return;
      reconnectSocket();
      void refresh();
    };
    // The socket handshake was refused: re-check the session (a bad token gets cleared by /me's 401).
    const onRefused = () => void refresh();
    // The socket said the session has ended (round 4): ask /me like any 401 would. A revoked token gets 401 there,
    // which clears it and signs out (onUnauthorized re-handshakes as a guest, so a live room stays open and offers
    // its own log-in sheet; other screens send the person to Log in with ?next=). A valid session just re-handshakes
    // (the socket predated a login, or the server closed it for another reason).
    let checking = false;
    const onSessionCheck = async () => {
      if (checking) return;
      checking = true;
      try {
        if (!tokenStore.get()) return reconnectSocket();
        const m = await refresh();
        if (m && tokenStore.get()) reconnectSocket();
      } finally {
        checking = false;
      }
    };
    const onSessionCheckEvent = () => void onSessionCheck();
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    window.addEventListener('storage', onStorage);
    window.addEventListener(SOCKET_REFUSED_EVENT, onRefused);
    window.addEventListener(SESSION_CHECK_EVENT, onSessionCheckEvent);
    return () => {
      window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(SOCKET_REFUSED_EVENT, onRefused);
      window.removeEventListener(SESSION_CHECK_EVENT, onSessionCheckEvent);
    };
  }, [refresh, signedOut]);

  // Personal live events. subscribe() keeps them attached across reconnects and token changes.
  useEffect(() => {
    let seenConnect = false;
    const offs = [
      subscribe('wallet:changed', () => {
        if (meRef.current) void refreshWallet();
      }),
      subscribe('notify', (n: NotifyPayload) => {
        if (!meRef.current) return;
        setUnread((u) => u + 1);
        const here = window.location.pathname;
        // Server data: only in-app paths become a toast action.
        const link = safeInternalPath(n.link);
        if (n.kind === 'won') {
          // In that show's live room the "You won!" moment is shown instead.
          if (n.showId ? inShowRoom(n.showId) : here.startsWith('/show/')) return;
          toast({ text: n.title, tone: 'good', action: link ? { label: 'View order', to: link } : undefined });
          return;
        }
        if (link && link === here) return; // already looking at it
        toast({ text: n.title, tone: 'info', action: link ? { label: 'View', to: link } : undefined });
      }),
      subscribe('outbid', (o: { title: string; showId: string }) => {
        if (!meRef.current || inShowRoom(o.showId)) return; // the live room has its own outbid alert
        toast({ text: `You were outbid on ${o.title}`, tone: 'bad', action: { label: 'Bid again', to: `/show/${o.showId}` } });
      }),
      // Back online: wallet changes and notifications sent meanwhile were missed.
      subscribe('connect', () => {
        if (!seenConnect) {
          seenConnect = true;
          return;
        }
        if (!meRef.current) return;
        void refreshWallet();
        refreshUnread();
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [refreshUnread, refreshWallet, toast]);

  const login = useCallback(
    async (token: string) => {
      tokenStore.set(token);
      reconnectSocket();
      return refresh();
    },
    [refresh],
  );

  const logout = useCallback(() => {
    // This device stops getting the account's pushes (a shared phone must not show them to the next person).
    void disablePush({ token: tokenStore.get() }).catch(() => undefined);
    tokenStore.clear();
    reconnectSocket();
    signedOut();
  }, [signedOut]);

  const value = useMemo<AuthState>(
    () => ({ me, loading, authError, wallet, unread, setUnread, refresh, refreshWallet, login, logout }),
    [me, loading, authError, wallet, unread, refresh, refreshWallet, login, logout],
  );
  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

export const useAuth = () => useContext(AuthCtx);
