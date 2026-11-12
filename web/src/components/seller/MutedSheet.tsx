// The host's muted list for one show, with Unmute (a mute made by mistake is not permanent).
// GET /seller/shows/:id/mutes -> [{ userId, handle, mutedAt }], DELETE /seller/shows/:id/mute/:userId.
import { useCallback, useEffect, useState } from 'react';
import { del, get } from '../../lib/api';
import { timeAgo } from '../../lib/format';
import { useToast } from '../toast';
import { Button, Sheet, Spinner } from '../ui';

export interface MutedUser {
  userId: string;
  handle: string;
  mutedAt?: string | null;
}

/** Accepts {userId|id, handle, mutedAt|createdAt}, whichever the server sends. */
export function mutedRows(v: unknown): MutedUser[] {
  const list = Array.isArray(v) ? v : Array.isArray((v as { items?: unknown })?.items) ? (v as { items: unknown[] }).items : [];
  return list
    .map((x) => {
      const r = (x ?? {}) as Record<string, unknown>;
      const userId = String(r.userId ?? r.id ?? '');
      return { userId, handle: String(r.handle ?? userId.slice(0, 8)), mutedAt: (r.mutedAt ?? r.createdAt ?? null) as string | null };
    })
    .filter((r) => r.userId);
}

export function MutedSheet({ showId, open, version, onClose }: { showId: string; open: boolean; version: number; onClose: () => void }) {
  const toast = useToast();
  const [rows, setRows] = useState<MutedUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows(mutedRows(await get(`/seller/shows/${showId}/mutes`)));
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [showId]);
  useEffect(() => {
    if (open) void load();
  }, [open, load, version]);

  const unmute = async (u: MutedUser) => {
    if (busy) return;
    setBusy(u.userId);
    try {
      await del(`/seller/shows/${showId}/mute/${encodeURIComponent(u.userId)}`);
      setRows((cur) => (cur ? cur.filter((r) => r.userId !== u.userId) : cur));
      toast({ text: `@${u.handle} can chat again`, tone: 'good' });
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
      void load();
    } finally {
      setBusy(null);
    }
  };

  return (
    <Sheet open={open} onClose={onClose} title="Muted in this show">
      {rows === null ? (
        error ? (
          <div className="space-y-2 text-center text-sm">
            <p className="text-bad">Couldn’t load the muted list: {error}</p>
            <Button size="sm" variant="secondary" onClick={load}>Try again</Button>
          </div>
        ) : (
          <div className="flex justify-center py-6 text-muted"><Spinner small /></div>
        )
      ) : rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted">Nobody is muted. Tap a chat message to mute its sender.</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((u) => (
            <li key={u.userId} className="flex items-center gap-3 rounded-xl bg-panel-2 px-3 py-2 text-sm">
              <div className="min-w-0 flex-1">
                <div className="truncate font-semibold">@{u.handle}</div>
                {u.mutedAt && <div className="text-xs text-muted">muted {timeAgo(u.mutedAt)}</div>}
              </div>
              <Button size="sm" variant="secondary" loading={busy === u.userId} disabled={!!busy && busy !== u.userId} onClick={() => unmute(u)}>
                Unmute
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Sheet>
  );
}
