// Money formatting/parsing (BUYER_UX-15) and input normalisation (BUYER_UX-17).
import { describe, expect, it } from 'vitest';
import {
  cleanRupeesTyping,
  isIndianMobile,
  ledgerLabel,
  normalizeIndianPhone,
  parseRupees,
  plural,
  rupees,
  rupeesInput,
  rupeesSigned,
  UPI_ID_RE,
} from '../src/lib/format';
import { suggestTopUpRupees } from '../src/lib/topup';

describe('rupees()', () => {
  it('keeps two paise digits whenever there are paise', () => {
    expect(rupees(180)).toBe('₹1.80');
    expect(rupees(19180)).toBe('₹191.80');
    expect(rupees(20)).toBe('₹0.20');
    expect(rupees(5)).toBe('₹0.05');
    expect(rupees(123450)).toBe('₹1,234.50');
  });
  it('drops .00 and uses Indian digit grouping', () => {
    expect(rupees(100)).toBe('₹1');
    expect(rupees(10_000_00)).toBe('₹10,000');
    expect(rupees(1_23_45_678_00)).toBe('₹1,23,45,678');
    expect(rupees(0)).toBe('₹0');
  });
  it('puts the minus sign before ₹', () => {
    expect(rupees(-5000)).toBe('−₹50');
    expect(rupees(-5050)).toBe('−₹50.50');
  });
  it('treats missing values as zero and rounds stray fractional paise', () => {
    expect(rupees(null)).toBe('₹0');
    expect(rupees(undefined)).toBe('₹0');
    expect(rupees(Number.NaN)).toBe('₹0');
    expect(rupees(179.6)).toBe('₹1.80');
  });
  it('is exact for large amounts', () => {
    expect(rupees(9_999_999_999_99)).toBe('₹9,99,99,99,999.99');
  });
});

describe('rupeesSigned()', () => {
  it('signs money movements', () => {
    expect(rupeesSigned(50000)).toBe('+₹500');
    expect(rupeesSigned(-107900)).toBe('−₹1,079');
    expect(rupeesSigned(0)).toBe('₹0');
  });
});

describe('parseRupees()', () => {
  it('parses to exact integer paise without float error', () => {
    expect(parseRupees('0.29')).toBe(29);
    expect(parseRupees('1.15')).toBe(115);
    expect(parseRupees('499.5')).toBe(49950);
    expect(parseRupees('1,250')).toBe(125000);
    expect(parseRupees('₹ 10.05')).toBe(1005);
    expect(parseRupees('12.')).toBe(1200);
    expect(parseRupees('.5')).toBe(50);
  });
  it('rejects anything that is not a plain amount', () => {
    for (const bad of ['', 'abc', '1.234', '-5', '1e3', '1.2.3', '.']) expect(parseRupees(bad)).toBeNull();
  });
  it('round-trips with rupeesInput()', () => {
    for (const p of [0, 1, 99, 100, 12345, 1_00_000_00]) expect(parseRupees(rupeesInput(p))).toBe(p);
    expect(rupeesInput(123450)).toBe('1234.50');
    expect(rupeesInput(1000)).toBe('10');
  });
});

describe('typing helpers', () => {
  it('cleanRupeesTyping keeps digits and one dot with two decimals', () => {
    expect(cleanRupeesTyping('₹1,2a3.456')).toBe('123.45');
    expect(cleanRupeesTyping('1.2.3')).toBe('1.23');
  });
  it('normalizeIndianPhone handles +91, 0 and spaces from paste/autofill', () => {
    expect(normalizeIndianPhone('+91 98765 43210')).toBe('9876543210');
    expect(normalizeIndianPhone('919876543210')).toBe('9876543210');
    expect(normalizeIndianPhone('09876543210')).toBe('9876543210');
    expect(normalizeIndianPhone('98765 43210')).toBe('9876543210');
    expect(isIndianMobile('9876543210')).toBe(true);
    expect(isIndianMobile('5876543210')).toBe(false);
  });
  it('UPI ids follow the server rule', () => {
    expect(UPI_ID_RE.test('rohan.iyer@okhdfcbank')).toBe(true);
    expect(UPI_ID_RE.test('98765-43210@ybl')).toBe(true);
    for (const bad of ['rohan', 'r@x', '@okaxis', 'ro han@okaxis', 'rohan@123']) expect(UPI_ID_RE.test(bad)).toBe(false);
  });
  it('labels and plurals', () => {
    expect(ledgerLabel('topup')).toBe('Added money');
    expect(ledgerLabel('withdrawal')).toBe('Withdrawal to UPI');
    expect(ledgerLabel('some_new_kind')).toBe('Some new kind');
    expect(plural(1, 'item')).toBe('1 item');
    expect(plural(6, 'item')).toBe('6 items');
  });
  it('suggests the shortfall (not the full bid) for a top-up, minimum ₹100', () => {
    expect(suggestTopUpRupees(107900, 90000)).toBe(179);
    expect(suggestTopUpRupees(107900, 107000)).toBe(100);
    expect(suggestTopUpRupees(500000, -2000)).toBe(5000);
    expect(suggestTopUpRupees(100000, 200000)).toBe(100);
  });
});
