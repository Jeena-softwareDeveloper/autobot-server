import { describe, expect, it } from 'vitest';
import { computeExactInvoiceLines } from '../src/modules/billing/invoiceMath.js';
import { buildUpiPaymentUri, formatPaiseToInr, isValidUpiId } from '../src/utils/upi.js';

describe('computeExactInvoiceLines', () => {
  it('applies 18% GST on whole quantities', () => {
    const result = computeExactInvoiceLines([
      { itemName: 'Rice bag', quantity: 2, unitPricePaise: 10000n, taxRateBps: 1800 }
    ]);
    expect(result.subtotalPaise).toBe(20000n);
    expect(result.taxPaise).toBe(3600n);
    expect(result.totalPaise).toBe(23600n);
    expect(result.lines[0]?.quantityDecimal).toBe('2.00');
  });

  it('rounds fractional quantities and tax half-up to the paisa', () => {
    const result = computeExactInvoiceLines([
      { itemName: 'Ghee (kg)', quantity: 1.5, unitPricePaise: 9999n, taxRateBps: 500 }
    ]);
    // 1.5 x 99.99 = 149.985 -> 149.99; 5% of 149.99 = 7.4995 -> 7.50
    expect(result.subtotalPaise).toBe(14999n);
    expect(result.taxPaise).toBe(750n);
    expect(result.totalPaise).toBe(15749n);
    expect(result.lines[0]?.quantityDecimal).toBe('1.50');
  });

  it('avoids floating point drift on quantities like 0.1 + 0.2', () => {
    const result = computeExactInvoiceLines([
      { itemName: 'Item', quantity: 0.3, unitPricePaise: 1000n, taxRateBps: 0 }
    ]);
    expect(result.subtotalPaise).toBe(300n);
    expect(result.lines[0]?.quantityDecimal).toBe('0.30');
  });

  it('sums multiple lines with different tax slabs', () => {
    const result = computeExactInvoiceLines([
      { itemName: 'Exempt', quantity: 3, unitPricePaise: 5000n, taxRateBps: 0 },
      { itemName: '12% item', quantity: 1, unitPricePaise: 25000n, taxRateBps: 1200 },
      { itemName: '28% item', quantity: 1, unitPricePaise: 100000n, taxRateBps: 2800 }
    ]);
    expect(result.subtotalPaise).toBe(15000n + 25000n + 100000n);
    expect(result.taxPaise).toBe(0n + 3000n + 28000n);
    expect(result.totalPaise).toBe(result.subtotalPaise + result.taxPaise);
    for (const line of result.lines) {
      expect(line.lineTotalPaise).toBe(line.lineSubtotalPaise + line.lineTaxPaise);
    }
  });

  it('returns zero totals for an empty invoice', () => {
    expect(computeExactInvoiceLines([])).toEqual({
      lines: [],
      subtotalPaise: 0n,
      taxPaise: 0n,
      totalPaise: 0n
    });
  });
});

describe('UPI helpers', () => {
  it('formats paise as Indian rupees', () => {
    expect(formatPaiseToInr(12345678n)).toBe('₹1,23,456.78');
    expect(formatPaiseToInr(50000n)).toBe('₹500');
    expect(formatPaiseToInr(-105n)).toBe('-₹1.05');
  });

  it('builds a UPI payment URI with exact two-decimal amounts', () => {
    const uri = buildUpiPaymentUri({
      upiId: 'shop@okaxis',
      payeeName: 'Ravi Stores',
      amountPaise: 23605n,
      invoiceNumber: 'INV-001'
    });
    expect(uri).toBe('upi://pay?pa=shop%40okaxis&pn=Ravi%20Stores&am=236.05&cu=INR&tn=Invoice%20INV-001');
  });

  it('validates UPI IDs', () => {
    expect(isValidUpiId('shop@okaxis')).toBe(true);
    expect(isValidUpiId('no-at-sign')).toBe(false);
    expect(isValidUpiId('a@1')).toBe(false);
  });
});
