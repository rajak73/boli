// Operations & Trust and Safety console. Every consequential action goes through a sheet that
// states exactly what will happen; nothing uses window.prompt/confirm.
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { Card, PageSpinner, Tabs, TopBar } from '../../components/ui';
import { get } from '../../lib/api';
import { rupees } from '../../lib/format';
import { Audit } from './Audit';
import { Disputes } from './Disputes';
import { Growth } from './Growth';
import { LiveShows } from './LiveShows';
import { Payouts, Withdrawals } from './Money';
import { Late, Orders } from './Orders';
import { Reports } from './Reports';
import { Sellers } from './Sellers';
import { ErrorLine } from './shared';
import { Users } from './Users';

const TABS = ['overview', 'growth', 'sellers', 'live', 'reports', 'disputes', 'orders', 'late', 'withdrawals', 'payouts', 'users', 'audit'] as const;
type Tab = (typeof TABS)[number];
const isTab = (v: string | null): v is Tab => v !== null && (TABS as readonly string[]).includes(v);

interface Overview {
  gmv: number;
  orders: number;
  users: number;
  sellers: number;
  pendingSellers?: number;
  liveShows?: number;
  openDisputes?: number;
  lateOrders?: number;
  pendingWithdrawals?: number;
  openReports?: number;
  commission: number;
  gstOutput: number;
  tdsPayable: number;
  escrowTotal: number;
}

export function AdminPage() {
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  const tab: Tab = isTab(tabParam) ? tabParam : 'overview';
  const [ov, setOv] = useState<Overview | null>(null);
  const [ovError, setOvError] = useState<string | null>(null);
  const loadOverview = useCallback(async () => {
    try {
      setOv(await get<Overview>('/admin/overview'));
      setOvError(null);
    } catch (e: any) {
      setOvError(e.message);
    }
  }, []);
  useEffect(() => {
    loadOverview();
  }, [loadOverview, tab]);
  const setTab = (t: Tab) => setParams(t === 'overview' ? {} : { tab: t }, { replace: true });

  return (
    <div className="mx-auto min-h-dvh max-w-4xl">
      <TopBar title="🛡️ Boli Admin" pageTitle="Admin" back="/me" />
      <div className="p-4">
        <Tabs value={tab} onChange={setTab} tabs={[
          { id: 'overview', label: 'Overview' },
          { id: 'growth', label: 'Growth' },
          { id: 'sellers', label: 'Sellers', count: ov?.pendingSellers },
          { id: 'live', label: 'Live', count: ov?.liveShows },
          { id: 'reports', label: 'Reports', count: ov?.openReports },
          { id: 'disputes', label: 'Disputes', count: ov?.openDisputes },
          { id: 'orders', label: 'Orders' },
          { id: 'late', label: 'Late', count: ov?.lateOrders },
          { id: 'withdrawals', label: 'Withdrawals', count: ov?.pendingWithdrawals },
          { id: 'payouts', label: 'Payouts' },
          { id: 'users', label: 'Users' },
          { id: 'audit', label: 'Audit log' },
        ]} />
        <div className="mt-5">
          {tab === 'overview' && (ov ? <OverviewTiles ov={ov} /> : ovError ? <ErrorLine text={ovError} onRetry={loadOverview} /> : <PageSpinner />)}
          {tab === 'growth' && <Growth />}
          {tab === 'sellers' && <Sellers />}
          {tab === 'live' && <LiveShows />}
          {tab === 'reports' && <Reports />}
          {tab === 'disputes' && <Disputes />}
          {tab === 'orders' && <Orders />}
          {tab === 'late' && <Late />}
          {tab === 'withdrawals' && <Withdrawals />}
          {tab === 'payouts' && <Payouts />}
          {tab === 'users' && <Users />}
          {tab === 'audit' && <Audit />}
        </div>
      </div>
    </div>
  );
}

function OverviewTiles({ ov }: { ov: Overview }) {
  const tiles: [string, ReactNode][] = [
    ['GMV', rupees(ov.gmv)], ['Orders', ov.orders], ['Users', ov.users], ['Sellers', ov.sellers],
    ['Commission earned', rupees(ov.commission)], ['GST collected', rupees(ov.gstOutput)], ['TDS payable', rupees(ov.tdsPayable)], ['Held in escrow', rupees(ov.escrowTotal)],
  ];
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      {tiles.map(([k, v]) => (
        <Card key={k} className="p-4"><div className="text-xs text-muted">{k}</div><div className="mt-1 text-xl font-black">{v}</div></Card>
      ))}
    </div>
  );
}
