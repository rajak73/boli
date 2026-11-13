// Printable paperwork (order receipt, seller monthly statement): a white "paper" document on screen and
// an A4 page on paper. The app chrome (toolbar, tab bar, toasts) is marked data-noprint and disappears
// when printing (index.css); DOC_PRINT_CSS adds the page size and drops the tab layout's padding.
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { usePageTitle } from '../lib/title';
import { Button, canGoBack } from './ui';

export const DOC_PRINT_CSS = `
@page { size: A4 portrait; margin: 12mm; }
@media print {
  html, body, #root { background: #fff !important; color: #000 !important; }
  div:has(> .boli-doc-page) { padding: 0 !important; max-width: none !important; min-height: 0 !important; }
  .boli-doc-page { padding: 0 !important; background: #fff !important; }
  .boli-doc { box-shadow: none !important; border: 0 !important; border-radius: 0 !important; padding: 0 !important; max-width: none !important; margin: 0 !important; }
  .boli-doc .boli-doc-scroll { overflow: visible !important; }
  .boli-doc thead { display: table-header-group; }
  .boli-doc tr, .boli-doc-keep { break-inside: avoid; page-break-inside: avoid; }
}`;

const IST = 'Asia/Kolkata';

/** Money on paperwork: always two decimals and Indian grouping. ₹1,23,456.00 · −₹50.00 */
export function inr(paise: number | null | undefined): string {
  const p = Math.round(Number.isFinite(paise as number) ? (paise as number) : 0);
  const a = Math.abs(p);
  const whole = (a - (a % 100)) / 100;
  return `${p < 0 ? '−' : ''}₹${whole.toLocaleString('en-IN')}.${String(a % 100).padStart(2, '0')}`;
}

/** "13 Nov 2026" in India time; "" for a missing or bad date. */
export function dateIst(iso: string | number | Date | null | undefined): string {
  if (iso === null || iso === undefined || iso === '') return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: IST });
}

export interface DocAddress {
  line1?: string | null;
  line2?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
}

/** Address lines for a document: "12, 4th Cross" / "Indiranagar" / "Bengaluru, Karnataka 560038". */
export function addressLines(a: DocAddress | null | undefined): string[] {
  if (!a) return [];
  const place = [a.city, a.state].filter((x) => x && String(x).trim()).join(', ');
  const last = [place, a.pincode].filter((x) => x && String(x).trim()).join(' ');
  return [a.line1, a.line2, last].filter((x): x is string => !!x && String(x).trim().length > 0).map(String);
}

/** The screen-only bar above a document: back, title and the Print button. Never printed. */
export function DocToolbar({
  title,
  sub,
  backTo,
  canPrint,
  children,
}: {
  title: string;
  sub?: ReactNode;
  /** Where Back goes when there is no in-app history. */
  backTo: string;
  canPrint: boolean;
  /** Extra controls under the title (e.g. the month picker). */
  children?: ReactNode;
}) {
  const nav = useNavigate();
  usePageTitle(title);
  return (
    <header data-noprint className="safe-top sticky top-0 z-30 border-b border-line bg-ink/90 backdrop-blur">
      <div className="flex h-14 items-center gap-2 px-3">
        <button
          type="button"
          onClick={() => (canGoBack() ? nav(-1) : nav(backTo))}
          className="tap-44 relative flex size-10 shrink-0 items-center justify-center rounded-full hover:bg-white/10"
          aria-label="Back"
        >
          ←
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-lg font-bold leading-tight">{title}</h1>
          {sub ? <p className="truncate text-xs text-muted">{sub}</p> : null}
        </div>
        <Button size="sm" disabled={!canPrint} onClick={() => window.print()}>
          <span aria-hidden="true">🖨</span> Print
        </Button>
      </div>
      {children ? <div className="px-3 pb-3">{children}</div> : null}
    </header>
  );
}

/** Small uppercase heading inside a document. */
export const DocLabel = ({ children }: { children: ReactNode }) => (
  <div className="mb-0.5 text-[11px] font-bold uppercase tracking-wide text-neutral-500">{children}</div>
);

/** The issuing platform's block (legal name, registered address, GSTIN when registered). */
export function PlatformBlock({ p }: { p: { companyLegalName?: string | null; companyAddress?: string | null; gstin?: string | null } | null | undefined }) {
  return (
    <div className="min-w-0">
      <div className="text-xl font-black tracking-tight">{p?.companyLegalName || 'Boli Marketplace'}</div>
      {p?.companyAddress ? <div className="whitespace-pre-line break-words text-neutral-700">{p.companyAddress}</div> : null}
      {p?.gstin ? (
        <div className="text-neutral-700">
          GSTIN <span className="font-mono">{p.gstin}</span>
        </div>
      ) : null}
    </div>
  );
}
