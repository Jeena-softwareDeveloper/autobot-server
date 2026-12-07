import fs from 'node:fs/promises';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import { env } from '../config/env.js';

export interface InvoicePdfItem {
  itemName: string;
  quantity: string;
  unitPricePaise: bigint;
  taxRateBps: number;
  lineTotalPaise: bigint;
}

export interface GenerateInvoicePdfInput {
  tenantId: string;
  invoiceId: string;
  invoiceNumber: string;
  businessName: string;
  gstin: string | null;
  businessAddress: string | null;
  upiId?: string | null;
  bankName?: string | null;
  bankAccountHolder?: string | null;
  bankAccountNumber?: string | null;
  bankIfscCode?: string | null;
  customerName: string;
  customerPhone: string;
  issueDate: Date;
  dueDate: Date;
  subtotalPaise: bigint;
  taxPaise: bigint;
  totalPaise: bigint;
  items: InvoicePdfItem[];
}

export function getInvoicePdfPath(tenantId: string, invoiceId: string): string {
  return path.resolve(env.INVOICE_STORAGE_DIR, tenantId, `${invoiceId}.pdf`);
}

function formatPaiseAsInr(paise: bigint): string {
  const negative = paise < 0n;
  const abs = negative ? -paise : paise;
  const rupees = abs / 100n;
  const remPaise = abs % 100n;
  const formattedRupees = Number(rupees).toLocaleString('en-IN');
  const formattedPaise = remPaise.toString().padStart(2, '0');
  return `${negative ? '-' : ''}Rs. ${formattedRupees}.${formattedPaise}`;
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function formatTaxPercent(taxRateBps: number): string {
  const pct = taxRateBps / 100;
  return `${Number.isInteger(pct) ? pct.toFixed(0) : pct.toFixed(2)}%`;
}

function renderPdfBuffer(input: GenerateInvoicePdfInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];

    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.rect(0, 0, doc.page.width, 96).fill('#F8FAFC');
    doc
      .fillColor('#0F172A')
      .font('Helvetica-Bold')
      .fontSize(20)
      .text(input.businessName, 40, 28, { width: 320 });

    let headerY = 54;
    doc.font('Helvetica').fontSize(9).fillColor('#475569');
    if (input.gstin) {
      doc.text(`GSTIN: ${input.gstin}`, 40, headerY);
      headerY += 13;
    }
    if (input.businessAddress) {
      doc.text(input.businessAddress, 40, headerY, { width: 320 });
    }

    doc
      .fillColor('#1D4ED8')
      .font('Helvetica-Bold')
      .fontSize(18)
      .text('TAX INVOICE', 380, 28, { width: 175, align: 'right' });
    doc
      .fillColor('#0F172A')
      .font('Helvetica')
      .fontSize(10)
      .text(`Invoice #: ${input.invoiceNumber}`, 380, 52, { width: 175, align: 'right' })
      .text(`Issue Date: ${formatDate(input.issueDate)}`, 380, 66, { width: 175, align: 'right' })
      .text(`Due Date: ${formatDate(input.dueDate)}`, 380, 80, { width: 175, align: 'right' });

    doc
      .strokeColor('#E2E8F0')
      .lineWidth(1)
      .moveTo(40, 108)
      .lineTo(555, 108)
      .stroke();

    doc
      .fillColor('#64748B')
      .font('Helvetica-Bold')
      .fontSize(9)
      .text('BILL TO', 40, 122);
    doc
      .fillColor('#0F172A')
      .font('Helvetica-Bold')
      .fontSize(11)
      .text(input.customerName, 40, 136);
    doc
      .fillColor('#334155')
      .font('Helvetica')
      .fontSize(10)
      .text(input.customerPhone, 40, 151);

    let y = 186;
    doc.rect(40, y, 515, 24).fill('#1E293B');
    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(9);
    doc.text('ITEM', 48, y + 7, { width: 205 });
    doc.text('QTY', 258, y + 7, { width: 55, align: 'right' });
    doc.text('RATE', 318, y + 7, { width: 75, align: 'right' });
    doc.text('GST', 398, y + 7, { width: 50, align: 'right' });
    doc.text('AMOUNT', 453, y + 7, { width: 94, align: 'right' });

    y += 24;

    for (let i = 0; i < input.items.length; i += 1) {
      const item = input.items[i];
      if (!item) {
        continue;
      }

      if (y > 700) {
        doc.addPage();
        y = 40;
      }

      const rowHeight = 26;
      if (i % 2 === 1) {
        doc.rect(40, y, 515, rowHeight).fill('#F8FAFC');
      }

      doc.fillColor('#0F172A').font('Helvetica').fontSize(9);
      doc.text(item.itemName, 48, y + 8, { width: 205, ellipsis: true });
      doc.text(item.quantity, 258, y + 8, { width: 55, align: 'right' });
      doc.text(formatPaiseAsInr(item.unitPricePaise), 318, y + 8, { width: 75, align: 'right' });
      doc.text(formatTaxPercent(item.taxRateBps), 398, y + 8, { width: 50, align: 'right' });
      doc.text(formatPaiseAsInr(item.lineTotalPaise), 453, y + 8, { width: 94, align: 'right' });

      doc
        .strokeColor('#E2E8F0')
        .lineWidth(0.5)
        .moveTo(40, y + rowHeight)
        .lineTo(555, y + rowHeight)
        .stroke();

      y += rowHeight;
    }

    y += 18;
    if (y > 690) {
      doc.addPage();
      y = 40;
    }

    const summaryX = 345;
    doc.fillColor('#475569').font('Helvetica').fontSize(10);
    doc.text('Subtotal', summaryX, y, { width: 100 });
    doc.fillColor('#0F172A').text(formatPaiseAsInr(input.subtotalPaise), 445, y, {
      width: 102,
      align: 'right'
    });

    y += 18;
    doc.fillColor('#475569').text('GST Total', summaryX, y, { width: 100 });
    doc.fillColor('#0F172A').text(formatPaiseAsInr(input.taxPaise), 445, y, {
      width: 102,
      align: 'right'
    });

    y += 22;
    doc.rect(summaryX - 8, y - 6, 218, 28).fill('#EFF6FF');
    doc.fillColor('#1E3A8A').font('Helvetica-Bold').fontSize(11);
    doc.text('Grand Total', summaryX, y + 2, { width: 100 });
    doc.text(formatPaiseAsInr(input.totalPaise), 445, y + 2, {
      width: 102,
      align: 'right'
    });

    const hasPaymentInfo = Boolean(
      input.upiId || input.bankAccountNumber || input.bankIfscCode || input.bankName
    );
    if (hasPaymentInfo) {
      y += 44;
      if (y > 690) {
        doc.addPage();
        y = 40;
      }

      doc.fillColor('#64748B').font('Helvetica-Bold').fontSize(9).text('PAYMENT DETAILS', 40, y);
      y += 14;
      doc.fillColor('#0F172A').font('Helvetica').fontSize(9.5);
      if (input.upiId) {
        doc.text(`UPI ID: ${input.upiId}`, 40, y);
        y += 13;
      }
      if (input.bankAccountHolder) {
        doc.text(`Account Holder: ${input.bankAccountHolder}`, 40, y);
        y += 13;
      }
      if (input.bankName) {
        doc.text(`Bank: ${input.bankName}`, 40, y);
        y += 13;
      }
      if (input.bankAccountNumber) {
        doc.text(`Account No: ${input.bankAccountNumber}`, 40, y);
        y += 13;
      }
      if (input.bankIfscCode) {
        doc.text(`IFSC Code: ${input.bankIfscCode}`, 40, y);
      }
    }

    doc.end();
  });
}

export async function generateInvoicePdf(
  input: GenerateInvoicePdfInput
): Promise<{ filePath: string; buffer: Buffer }> {
  const filePath = getInvoicePdfPath(input.tenantId, input.invoiceId);
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true });

  const buffer = await renderPdfBuffer(input);
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, buffer);
  await fs.rename(tempPath, filePath);

  return { filePath, buffer };
}
