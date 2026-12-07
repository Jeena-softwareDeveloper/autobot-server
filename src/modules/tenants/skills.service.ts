import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { invalidateBotConfigCache } from '../../config/cache.js';
import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import {
  CORE_SKILL_KEYS,
  formatTenantSkill,
  type FormattedTenantSkill
} from '../jeenu/skillGenerator.service.js';
import type {
  CreateTenantSkillInput,
  UpdateTenantSkillInput
} from './skills.validation.js';

export interface StructuredSkillTable {
  headers: string[];
  rows: string[][];
}

export interface TenantSkillDetailResult {
  skill: FormattedTenantSkill;
  sourceDocument: {
    id: string;
    title: string;
    fileName: string | null;
    mimeType: string | null;
    docType: string;
    status: string;
    rawContent: string;
    createdAt: Date;
  } | null;
  table: StructuredSkillTable | null;
  notes: string[];
}

function splitDelimitedLine(line: string, delimiter: ',' | '|' | '\t'): string[] {
  if (delimiter === '|') {
    const trimmed = line.replace(/^\|/, '').replace(/\|$/, '');
    return trimmed.split('|').map((c) => c.trim());
  }
  if (delimiter === '\t') {
    return line.split('\t').map((c) => c.trim());
  }
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parsePriceOrKeyValueLine(line: string): [string, string] | null {
  const cleaned = line.replace(/^[-*•\d.)]+\s*/, '').trim();
  if (!cleaned) {
    return null;
  }

  const sepMatch = /^(.+?)\s*(?:—|–|-{1,2}|:|=)\s*(.+)$/.exec(cleaned);
  if (sepMatch && sepMatch[1] && sepMatch[2]) {
    return [sepMatch[1].trim(), sepMatch[2].trim()];
  }

  const trailingPriceMatch = /^(.+?)\s+((?:₹|Rs\.?|INR)\s*[\d,]+(?:\.\d{1,2})?(?:\s*\/?\s*[A-Za-z]+)?|\d[\d,]*(?:\.\d{1,2})?\s*(?:₹|Rs\.?|INR|\/-))$/.exec(
    cleaned
  );
  if (trailingPriceMatch && trailingPriceMatch[1] && trailingPriceMatch[2]) {
    return [trailingPriceMatch[1].trim(), trailingPriceMatch[2].trim()];
  }

  return null;
}

function parseStructuredViewFromText(text: string): {
  table: StructuredSkillTable | null;
  notes: string[];
} {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^Sheet:\s*/i.test(l) && !/^[-|:\s]+$/.test(l));

  if (lines.length === 0) {
    return { table: null, notes: [] };
  }

  const pipeLines = lines.filter((l) => l.includes('|'));
  const tabLines = lines.filter((l) => l.includes('\t'));
  const csvLines = lines.filter((l) => (l.match(/,/g) ?? []).length >= 1);

  if (pipeLines.length >= 2) {
    const parsed = pipeLines.map((l) => splitDelimitedLine(l, '|')).filter((r) => r.length >= 2);
    if (parsed.length >= 2 && parsed[0]) {
      const colCount = Math.min(4, Math.max(...parsed.map((r) => r.length)));
      const headers = parsed[0].slice(0, colCount).map((h, i) => h || `Column ${i + 1}`);
      const rows = parsed.slice(1).map((r) => {
        const padded = [...r.slice(0, colCount)];
        while (padded.length < colCount) padded.push('');
        return padded;
      });
      const notes = lines.filter((l) => !l.includes('|'));
      return { table: { headers, rows }, notes };
    }
  }

  if (tabLines.length >= 2) {
    const parsed = tabLines.map((l) => splitDelimitedLine(l, '\t')).filter((r) => r.length >= 2);
    if (parsed.length >= 2 && parsed[0]) {
      const colCount = Math.min(4, Math.max(...parsed.map((r) => r.length)));
      const headers = parsed[0].slice(0, colCount).map((h, i) => h || `Column ${i + 1}`);
      const rows = parsed.slice(1).map((r) => {
        const padded = [...r.slice(0, colCount)];
        while (padded.length < colCount) padded.push('');
        return padded;
      });
      const notes = lines.filter((l) => !l.includes('\t'));
      return { table: { headers, rows }, notes };
    }
  }

  if (csvLines.length >= 2) {
    const firstCols = splitDelimitedLine(csvLines[0]!, ',').length;
    if (firstCols >= 2) {
      const parsed = csvLines.map((l) => splitDelimitedLine(l, ','));
      const colCount = Math.min(4, Math.max(firstCols, 2));
      const looksLikeHeader = !/\d/.test(parsed[0]!.join(' '));
      const headers = looksLikeHeader
        ? parsed[0]!.slice(0, colCount).map((h, i) => h || `Column ${i + 1}`)
        : colCount === 2
          ? ['Item / Particulars', 'Price / Value']
          : Array.from({ length: colCount }, (_, i) => `Column ${i + 1}`);
      const startIdx = looksLikeHeader ? 1 : 0;
      const rows = parsed.slice(startIdx).map((r) => {
        const padded = [...r.slice(0, colCount)];
        while (padded.length < colCount) padded.push('');
        return padded;
      });
      if (rows.length >= 1) {
        const notes = lines.filter((l) => !csvLines.includes(l));
        return { table: { headers, rows }, notes };
      }
    }
  }

  const kvRows: string[][] = [];
  const remainingNotes: string[] = [];
  for (const line of lines) {
    const pair = parsePriceOrKeyValueLine(line);
    if (pair) {
      kvRows.push(pair);
    } else {
      remainingNotes.push(line);
    }
  }

  if (kvRows.length >= 2) {
    return {
      table: {
        headers: ['Item / Topic', 'Rate / Details'],
        rows: kvRows
      },
      notes: remainingNotes
    };
  }

  return { table: null, notes: lines };
}

export class TenantSkillsService {
  async listSkills(tenantId: string): Promise<FormattedTenantSkill[]> {
    const rows = await prisma.tenantSkill.findMany({
      where: { tenantId },
      orderBy: [{ createdAt: 'desc' }, { skillKey: 'asc' }]
    });

    const formatted = rows.map(formatTenantSkill);
    return formatted.sort((a, b) => {
      if (a.isCore !== b.isCore) {
        return a.isCore ? 1 : -1;
      }
      return b.updatedAt.getTime() - a.updatedAt.getTime();
    });
  }

  async getSkillDetail(
    tenantId: string,
    skillId: string
  ): Promise<TenantSkillDetailResult> {
    const existing = await prisma.tenantSkill.findFirst({
      where: { id: skillId, tenantId }
    });
    if (!existing) {
      throw AppError.notFound('Skill not found in this workspace', 'SKILL_NOT_FOUND');
    }

    const formatted = formatTenantSkill(existing);
    const sourceDocument = formatted.sourceDocumentId
      ? await prisma.knowledgeDocument.findFirst({
          where: { id: formatted.sourceDocumentId, tenantId },
          select: {
            id: true,
            title: true,
            fileName: true,
            mimeType: true,
            docType: true,
            status: true,
            rawContent: true,
            createdAt: true
          }
        })
      : null;

    const textToParse = sourceDocument?.rawContent ?? formatted.customPrompt;
    const { table, notes } = parseStructuredViewFromText(textToParse);

    return {
      skill: formatted,
      sourceDocument,
      table,
      notes
    };
  }

  async createSkill(
    tenantId: string,
    input: CreateTenantSkillInput
  ): Promise<FormattedTenantSkill> {
    const slug = input.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 28);
    const suffix = crypto.randomBytes(3).toString('hex');
    const skillKey = `custom_${slug || 'rule'}_${suffix}`;

    const created = await prisma.tenantSkill.create({
      data: {
        tenantId,
        skillKey,
        isEnabled: input.isEnabled,
        customPrompt: input.customPrompt,
        configJson: {
          title: input.title,
          category: input.category,
          isCustom: true
        }
      }
    });

    return formatTenantSkill(created);
  }

  async updateSkill(
    tenantId: string,
    skillId: string,
    input: UpdateTenantSkillInput
  ): Promise<FormattedTenantSkill> {
    const existing = await prisma.tenantSkill.findFirst({
      where: { id: skillId, tenantId }
    });
    if (!existing) {
      throw AppError.notFound('Skill not found in this workspace', 'SKILL_NOT_FOUND');
    }

    const existingConfig =
      existing.configJson &&
      typeof existing.configJson === 'object' &&
      !Array.isArray(existing.configJson)
        ? { ...(existing.configJson as Record<string, unknown>) }
        : {};

    if (input.title !== undefined) {
      existingConfig['title'] = input.title;
    }
    if (input.category !== undefined) {
      existingConfig['category'] = input.category;
    }

    const updated = await prisma.tenantSkill.update({
      where: { id: existing.id },
      data: {
        ...(input.isEnabled !== undefined ? { isEnabled: input.isEnabled } : {}),
        ...(input.customPrompt !== undefined
          ? { customPrompt: input.customPrompt }
          : {}),
        configJson: existingConfig as Prisma.InputJsonValue
      }
    });

    if (
      existing.skillKey === 'leadOutreach' &&
      input.isEnabled !== undefined
    ) {
      await prisma.botConfig.updateMany({
        where: { tenantId },
        data: { autoOutreachEnabled: input.isEnabled }
      });
      invalidateBotConfigCache(tenantId);
    }

    return formatTenantSkill(updated);
  }

  async deleteSkill(tenantId: string, skillId: string): Promise<{ deleted: true }> {
    const existing = await prisma.tenantSkill.findFirst({
      where: { id: skillId, tenantId }
    });
    if (!existing) {
      throw AppError.notFound('Skill not found in this workspace', 'SKILL_NOT_FOUND');
    }

    if ((CORE_SKILL_KEYS as readonly string[]).includes(existing.skillKey)) {
      throw AppError.badRequest(
        'Core skills cannot be deleted; you can toggle or customize them instead.',
        'CORE_SKILL_PROTECTED'
      );
    }

    await prisma.tenantSkill.deleteMany({
      where: { id: skillId, tenantId }
    });

    return { deleted: true };
  }
}

export const tenantSkillsService = new TenantSkillsService();
