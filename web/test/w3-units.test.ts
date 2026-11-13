// W3 pure helpers: exact paise maths, lot edits, validation, exports.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { draftToInput, emptyDraft, lotPatch, validateDraft, type LotDraft } from '../src/components/LotForm';
import { ordersToCsv } from '../src/components/seller/csv';
import { cleanRupeeInput, estimateSettlement, paiseToInput, percentInputToBps, rupeesToPaise } from '../src/components/seller/money';
import { recentBidsOf, type Lot, type SellerOrder } from '../src/components/seller/types';
import { shillHandles } from '../src/pages/admin/LiveShows';
import { applyProblems } from '../src/pages/seller/Apply';
import { lotFx, orderFx } from './w3-kit';

describe('rupee input → paise (exact)', () => {
  it('parses decimals exactly, never through floating point', () => {
    expect(rupeesToPaise('499')).toBe(49_900);
    expect(rupeesToPaise('499.5')).toBe(49_950);
    expect(rupeesToPaise('499.50')).toBe(49_950);
    expect(rupeesToPaise('0.29')).toBe(29); // 0.29 * 100 = 28.999… in floats
    expect(rupeesToPaise('1.005')).toBeNull();
    expect(rupeesToPaise('')).toBeNull();
    expect(rupeesToPaise('.')).toBeNull();
    expect(rupeesToPaise('abc')).toBeNull();
  });

  it('cleans typed input: one decimal point, two decimals, no commas or ₹', () => {
    expect(cleanRupeeInput('₹1,499.999')).toBe('1499.99');
    expect(cleanRupeeInput('12.3.4')).toBe('12.34');
    expect(cleanRupeeInput('.5')).toBe('0.5');
    // Regression (SELLER_ADMIN_UX-9): pasting "499.00" used to become ₹49,900.
    expect(rupeesToPaise(cleanRupeeInput('499.00'))).toBe(49_900);
  });

  it('formats paise for inputs and percentages', () => {
    expect(paiseToInput(49_900)).toBe('499');
    expect(paiseToInput(49_950)).toBe('499.50');
    expect(paiseToInput(5)).toBe('0.05');
    expect(percentInputToBps('7.5')).toBe(750);
    expect(percentInputToBps('8')).toBe(800);
  });
});

describe('seller payout estimate', () => {
  it('matches the audit example: ₹10,079 gross at 8% leaves ₹9,124.92', () => {
    const s = estimateSettlement({ itemsTotalPaise: 10_000_00, shippingPaise: 79_00, commissionBps: 800 });
    expect(s).toEqual({ gross: 10_079_00, commission: 800_00, gst: 144_00, tds: 10_08, net: 9_124_92 });
  });

  it('settles on what is left after a partial refund', () => {
    const s = estimateSettlement({ itemsTotalPaise: 1_000_00, shippingPaise: 79_00, refundedPaise: 300_00, commissionBps: 800 });
    expect(s.gross).toBe(779_00);
    expect(s.commission).toBe(56_00); // 8% of (1000 - 300)
    expect(s.net).toBe(779_00 - 56_00 - 10_08 - 78);
  });
});

describe('lot form', () => {
  const draft = (over: Partial<LotDraft>): LotDraft => ({ ...emptyDraft(), title: 'Skyline R34', ...over });

  it('validates with messages a seller can act on', () => {
    expect(validateDraft(draft({ title: 'x' }))).toMatch(/title/i);
    expect(validateDraft(draft({ price: '0.99' }))).toMatch(/at least ₹1/);
    expect(validateDraft(draft({ type: 'buy_now', qty: '0', price: '50' }))).toMatch(/Quantity/);
    expect(validateDraft(draft({ type: 'buy_now', qty: '3', price: '50' }), { quantitySold: 5 })).toMatch(/5 already sold/);
    expect(validateDraft(draft({ price: '250.50' }))).toBeNull();
  });

  it('builds paise prices for each lot type', () => {
    expect(draftToInput(draft({ price: '250.50', timer: '30' }))).toMatchObject({ type: 'auction', startPricePaise: 25_050, timerSeconds: 30, quantity: 1 });
    const bn = draftToInput(draft({ type: 'buy_now', price: '99', qty: '10' }));
    expect(bn).toMatchObject({ buyNowPricePaise: 9_900, quantity: 10 });
    expect(bn.startPricePaise).toBeUndefined();
  });

  it('PATCHes only what changed (never resets description, stock or timer)', () => {
    const orig = lotFx({ title: 'Skyline', description: 'Sealed', condition: 'Sealed box', timerSeconds: 30, startPricePaise: 500_00 }) as unknown as Lot;
    const same = draftToInput({ title: 'Skyline', condition: 'Sealed box', description: 'Sealed', imageUrl: null, type: 'auction', price: '500', qty: '1', timer: '30' });
    expect(lotPatch(orig, same)).toEqual({});
    expect(lotPatch(orig, { ...same, startPricePaise: 100_00 })).toEqual({ startPricePaise: 100_00 });
    const bnOrig = lotFx({ type: 'buy_now', buyNowPricePaise: 99_00, startPricePaise: 0, quantity: 10, quantitySold: 2 }) as unknown as Lot;
    const bnNext = draftToInput({ title: 'Item', condition: 'Mint', description: '', imageUrl: null, type: 'buy_now', price: '99', qty: '8', timer: '20' });
    expect(lotPatch(bnOrig, bnNext)).toEqual({ quantity: 8 });
  });
});

describe('exports and parsing', () => {
  it('courier CSV quotes cells and defuses spreadsheet formulas', () => {
    const csv = ordersToCsv([orderFx({ shippingAddress: { name: '=HYPERLINK("x")', phone: '9000000002', line1: 'Flat 2, "Rose" Apts', city: 'Pune', state: 'MH', pincode: '411001' } }) as unknown as SellerOrder]);
    const [header, row] = csv.split('\r\n');
    expect(header).toContain('"Pincode"');
    expect(row).toContain(`"'=HYPERLINK(""x"")"`);
    expect(row).toContain('"Flat 2, ""Rose"" Apts"');
    expect(row).toContain('"10079.00"');
  });

  it('reads the shill signal whether the server sends handles or objects', () => {
    expect(shillHandles(['alt1', { handle: 'alt2' }, null, {}])).toEqual(['alt1', 'alt2']);
    expect(shillHandles(undefined)).toEqual([]);
  });

  it('reads recent bids defensively', () => {
    expect(recentBidsOf(null)).toEqual([]);
    expect(recentBidsOf({ recentBids: [{ handle: 'a', amount: 100 }] })).toHaveLength(1);
  });

  it('seller application checks bank details and the confirmation', () => {
    const base = {
      storeName: 'Diecast Dada', legalName: 'Arjun Mehta', bio: '', instagram: '', category: 'diecast', pan: 'ABCDE1234F', gstin: '',
      bankAccountName: 'Arjun Mehta', bankAccount: '123456789012', bankAccountConfirm: '123456789012', bankIfsc: 'HDFC0001234',
      pickupName: 'Arjun', pickupPhone: '9000000001', line1: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560102',
    };
    expect(applyProblems(base)).toEqual({});
    expect(applyProblems({ ...base, bankAccountConfirm: '123456789013' })).toHaveProperty('bankAccountConfirm');
    expect(applyProblems({ ...base, bankIfsc: 'HDFC1234' })).toHaveProperty('bankIfsc');
    expect(applyProblems({ ...base, bankAccountName: '' })).toHaveProperty('bankAccountName');
  });
});

describe('no browser prompt()/confirm() in seller or admin screens', () => {
  const root = join(__dirname, '..', 'src');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name)) files.push(p);
    }
  };
  walk(join(root, 'pages', 'seller'));
  walk(join(root, 'pages', 'admin'));
  walk(join(root, 'components', 'seller'));
  files.push(join(root, 'components', 'LotForm.tsx'));

  it.each(files.map((f) => [f.slice(root.length + 1), f]))('%s', (_name, file) => {
    const code = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    expect(code).not.toMatch(/(^|[^\w.$])(window\.)?(confirm|prompt|alert)\s*\(/);
  });
});
