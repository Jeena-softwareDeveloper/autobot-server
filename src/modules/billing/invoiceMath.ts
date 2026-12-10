import type { ComputedInvoiceLine } from './billing.repository.js';

export function computeExactInvoiceLines(
  items: Array<{
    itemName: string;
    quantity: number;
    unitPricePaise: bigint;
    taxRateBps: number;
  }>
): {
  lines: ComputedInvoiceLine[];
  subtotalPaise: bigint;
  taxPaise: bigint;
  totalPaise: bigint;
} {
  let subtotalPaise = 0n;
  let taxPaise = 0n;
  const lines: ComputedInvoiceLine[] = [];

  for (const item of items) {
    const quantityCenti = BigInt(Math.round(item.quantity * 100));
    const quantityDecimal = (Number(quantityCenti) / 100).toFixed(2);
    const lineSubtotalPaise = (item.unitPricePaise * quantityCenti + 50n) / 100n;
    const lineTaxPaise =
      (lineSubtotalPaise * BigInt(item.taxRateBps) + 5000n) / 10000n;
    const lineTotalPaise = lineSubtotalPaise + lineTaxPaise;

    subtotalPaise += lineSubtotalPaise;
    taxPaise += lineTaxPaise;

    lines.push({
      itemName: item.itemName,
      quantityDecimal,
      unitPricePaise: item.unitPricePaise,
      taxRateBps: item.taxRateBps,
      lineSubtotalPaise,
      lineTaxPaise,
      lineTotalPaise
    });
  }

  return {
    lines,
    subtotalPaise,
    taxPaise,
    totalPaise: subtotalPaise + taxPaise
  };
}
