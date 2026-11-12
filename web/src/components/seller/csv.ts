// Shipping export: one row per parcel, ready to paste into a courier's bulk-booking sheet.
import type { SellerOrder } from './types';

const cell = (v: unknown) => {
  const s = String(v ?? '');
  // Quote everything; neutralise spreadsheet formulas typed into addresses.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};

export function ordersToCsv(orders: SellerOrder[]): string {
  const header = ['Order ID', 'Buyer', 'Name', 'Phone', 'Address line 1', 'Address line 2', 'City', 'State', 'Pincode', 'Items', 'Item count', 'Order value (INR)', 'Show'];
  const rows = orders.map((o) => {
    const a = o.shippingAddress;
    return [
      o.id,
      `@${o.buyerHandle}`,
      a?.name,
      a?.phone,
      a?.line1,
      a?.line2,
      a?.city,
      a?.state,
      a?.pincode,
      o.items.map((i) => i.title).join(' | '),
      o.items.length,
      ((o.totalPaise - (o.refundedPaise ?? 0)) / 100).toFixed(2),
      o.showTitle,
    ];
  });
  return [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n');
}

/** Triggers a file download in the browser. Returns false where downloads aren't possible. */
export function downloadText(filename: string, text: string, type = 'text/csv;charset=utf-8'): boolean {
  if (typeof URL.createObjectURL !== 'function') return false;
  const url = URL.createObjectURL(new Blob(['﻿', text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}
