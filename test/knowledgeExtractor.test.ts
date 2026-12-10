import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { extractKnowledgeContentFromFile } from '../src/integrations/knowledgeExtractor.js';

function buildWorkbook(): Buffer {
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([
    ['Item', 'Price (INR)', 'GST %'],
    ['Basmati rice 5kg', 650, 5],
    ['Sunflower oil 1L', 180, 5]
  ]);
  XLSX.utils.book_append_sheet(workbook, sheet, 'Price List');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

describe('spreadsheet knowledge extraction', () => {
  it('reads every sheet of an .xlsx price list as CSV text', async () => {
    const result = await extractKnowledgeContentFromFile({
      buffer: buildWorkbook(),
      fileName: 'prices.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });
    expect(result.detectedKind).toBe('spreadsheet');
    expect(result.rawContent).toContain('Sheet: Price List');
    expect(result.rawContent).toContain('Basmati rice 5kg,650,5');
  });

  it('reads CSV uploads', async () => {
    const result = await extractKnowledgeContentFromFile({
      buffer: Buffer.from('Item,Price\nTea powder,120\n'),
      fileName: 'prices.csv',
      mimeType: 'text/csv'
    });
    expect(result.rawContent).toContain('Tea powder,120');
  });

  it('does not let a crafted sheet pollute Object.prototype', async () => {
    const csv = Buffer.from('__proto__,polluted\nconstructor,prototype\nx,1\n');
    await extractKnowledgeContentFromFile({ buffer: csv, fileName: 'evil.csv', mimeType: 'text/csv' });
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('rejects empty spreadsheets', async () => {
    await expect(
      extractKnowledgeContentFromFile({ buffer: Buffer.from(''), fileName: 'empty.csv', mimeType: 'text/csv' })
    ).rejects.toMatchObject({ code: 'SPREADSHEET_EMPTY' });
  });
});
