// Audit log: who did what to whom (refunds, bans, suspensions, bank reveals, payouts…).
import { useCallback, useEffect, useState } from 'react';
import { Input, PageSpinner } from '../../components/ui';
import { get } from '../../lib/api';
import { AuditList, ErrorLine, type AuditRow } from './shared';

export function Audit() {
  const [rows, setRows] = useState<AuditRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const load = useCallback(async () => {
    try {
      setRows(await get<AuditRow[]>('/admin/audit'));
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const needle = q.trim().toLowerCase().replace(/^[#@]/, '');
  const shown = (rows ?? []).filter((a) =>
    !needle ||
    a.action.toLowerCase().includes(needle) ||
    a.targetId.toLowerCase().startsWith(needle) ||
    a.targetType.toLowerCase().includes(needle) ||
    (a.actorHandle ?? '').toLowerCase().includes(needle) ||
    JSON.stringify(a.details ?? {}).toLowerCase().includes(needle),
  );

  return (
    <div className="space-y-3">
      <Input placeholder="Filter by action, target #, admin or detail" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter audit log" />
      {error && <ErrorLine text={error} onRetry={load} />}
      {!rows ? (error ? null : <PageSpinner />) : <AuditList rows={shown} empty={needle ? 'No matching entries.' : 'No admin actions yet.'} />}
    </div>
  );
}
