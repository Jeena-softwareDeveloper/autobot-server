import crypto from 'node:crypto';
import type { KnowledgeDocType, Prisma, TenantSkill } from '@prisma/client';
import { z } from 'zod';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { askDeepSeekJson } from '../../lib/deepseek.js';

export const CORE_SKILL_KEYS = [
  'draftInvoice',
  'overdueDues',
  'hotLeads',
  'leadOutreach',
  'autoReply',
  'dailyBrief'
] as const;

export type CoreSkillKey = (typeof CORE_SKILL_KEYS)[number];

export type SkillCategory = 'PRICING' | 'CATALOG' | 'FAQ' | 'POLICY' | 'WORKFLOW';

export interface FormattedTenantSkill {
  id: string;
  tenantId: string;
  skillKey: string;
  title: string;
  category: SkillCategory;
  customPrompt: string;
  isEnabled: boolean;
  isCore: boolean;
  sourceDocumentId: string | null;
  sourceDocumentTitle: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const CORE_SKILL_TITLES: Record<CoreSkillKey, { title: string; category: SkillCategory }> = {
  autoReply: { title: 'Auto Reply', category: 'FAQ' },
  draftInvoice: { title: 'Voice GST Billing', category: 'PRICING' },
  overdueDues: { title: 'Payment Reminders', category: 'WORKFLOW' },
  hotLeads: { title: 'Hot Leads Qualifier', category: 'WORKFLOW' },
  leadOutreach: { title: 'Auto Lead Outreach (WhatsApp)', category: 'WORKFLOW' },
  dailyBrief: { title: 'Daily Business Summary', category: 'WORKFLOW' }
};

export function formatTenantSkill(skill: TenantSkill): FormattedTenantSkill {
  const isCore = (CORE_SKILL_KEYS as readonly string[]).includes(skill.skillKey);
  const cfg =
    skill.configJson && typeof skill.configJson === 'object' && !Array.isArray(skill.configJson)
      ? (skill.configJson as Record<string, unknown>)
      : {};

  const coreMeta = isCore ? CORE_SKILL_TITLES[skill.skillKey as CoreSkillKey] : undefined;
  const rawCategory = typeof cfg['category'] === 'string' ? cfg['category'].toUpperCase() : '';
  const validCategories = new Set<SkillCategory>(['PRICING', 'CATALOG', 'FAQ', 'POLICY', 'WORKFLOW']);
  const category: SkillCategory = validCategories.has(rawCategory as SkillCategory)
    ? (rawCategory as SkillCategory)
    : coreMeta?.category ?? 'WORKFLOW';

  const title =
    typeof cfg['title'] === 'string' && cfg['title'].trim().length > 0
      ? cfg['title'].trim()
      : coreMeta?.title ?? skill.skillKey.replace(/[_-]+/g, ' ');

  const sourceDocumentId =
    typeof cfg['sourceDocumentId'] === 'string' ? cfg['sourceDocumentId'] : null;
  const sourceDocumentTitle =
    typeof cfg['sourceDocumentTitle'] === 'string' ? cfg['sourceDocumentTitle'] : null;

  return {
    id: skill.id,
    tenantId: skill.tenantId,
    skillKey: skill.skillKey,
    title,
    category,
    customPrompt: skill.customPrompt ?? '',
    isEnabled: skill.isEnabled,
    isCore,
    sourceDocumentId,
    sourceDocumentTitle,
    createdAt: skill.createdAt,
    updatedAt: skill.updatedAt
  };
}

export interface BusinessSkillInput {
  businessName: string;
  industry: string;
  businessDetails?: string | null;
  preferredLanguage?: string;
  currencyCode?: string;
}

const generatedSkillConfigSchema = z.object({
  isEnabled: z.boolean(),
  customPrompt: z.string().trim().min(10).max(2000),
  configJson: z.record(z.unknown()).default({})
});

const llmSkillsResponseSchema = z.object({
  draftInvoice: generatedSkillConfigSchema,
  overdueDues: generatedSkillConfigSchema,
  hotLeads: generatedSkillConfigSchema,
  leadOutreach: generatedSkillConfigSchema.optional(),
  autoReply: generatedSkillConfigSchema,
  dailyBrief: generatedSkillConfigSchema
});

type GeneratedSkillsMap = z.infer<typeof llmSkillsResponseSchema>;

function buildDeterministicFallbackSkills(
  input: BusinessSkillInput
): GeneratedSkillsMap {
  const detailsSummary =
    input.businessDetails?.trim() || `${input.industry} products and services`;
  const language = input.preferredLanguage ?? 'auto';
  const currency = input.currencyCode ?? 'INR';
  const languageTone =
    language === 'ta'
      ? 'Warm Tamil + English business tone'
      : language === 'hi'
        ? 'Polite Hindi + English business tone'
        : language === 'en'
          ? 'Clear professional Indian business English'
          : "the customer's own spoken or written language";

  return {
    draftInvoice: {
      isEnabled: true,
      customPrompt: `Create accurate GST bills in ${currency} (₹) for ${input.businessName} (${input.industry}). Context: ${detailsSummary}. Use clear line items and confirm customer phone before generating PDF.`,
      configJson: {
        currency,
        industry: input.industry,
        defaultTaxMode: 'GST',
        defaultDueDays: 7,
        language
      }
    },
    overdueDues: {
      isEnabled: true,
      customPrompt: `Follow up politely on pending and overdue invoices for ${input.businessName} in ${languageTone}. Always state exact ₹ amount, bill number, and Direct UPI link when configured.`,
      configJson: {
        currency,
        paymentMethod: 'DIRECT_UPI',
        reminderTone: languageTone,
        reminderDaysBefore: 2
      }
    },
    hotLeads: {
      isEnabled: true,
      customPrompt: `Prioritize high-intent buyers interested in ${detailsSummary} for ${input.businessName}. Capture requirement quantity, delivery city, and phone number promptly.`,
      configJson: {
        industry: input.industry,
        qualificationCriteria: ['quantity', 'budget', 'delivery_timeline'],
        language
      }
    },
    leadOutreach: {
      isEnabled: false,
      customPrompt: `Send a warm, human-like WhatsApp introduction for ${input.businessName} (${input.industry}) in ${languageTone} when a new lead or phone number is saved.`,
      configJson: {
        title: 'Auto Lead Outreach (WhatsApp)',
        category: 'WORKFLOW',
        industry: input.industry,
        language
      }
    },
    autoReply: {
      isEnabled: true,
      customPrompt: `Reply 24/7 as Jeenu for ${input.businessName} (${input.industry}) in ${languageTone}. Business context: ${detailsSummary}. Share helpful answers, ask clarifying questions, and escalate custom quotes.`,
      configJson: {
        tone: languageTone,
        businessName: input.businessName,
        industry: input.industry,
        language
      }
    },
    dailyBrief: {
      isEnabled: true,
      customPrompt: `Summarize daily leads, ${currency} (₹) invoices billed, collected UPI payments, and overdue follow-ups for ${input.businessName}. Highlight top action items concisely.`,
      configJson: {
        currency,
        includePendingDues: true,
        includeHotLeads: true,
        language
      }
    }
  };
}

async function generateSkillsViaDeepSeek(
  tenantId: string,
  input: BusinessSkillInput
): Promise<GeneratedSkillsMap | null> {
  const systemPrompt = [
    'You configure Jeenora AI business assistant skills for an Indian SMB workspace.',
    'Return strictly valid JSON with exactly these 5 keys: draftInvoice, overdueDues, hotLeads, autoReply, dailyBrief.',
    'Each key must map to { "isEnabled": boolean, "customPrompt": string, "configJson": object }.',
    'Keep each customPrompt crisp (1-2 short sentences, under 40 words) and configJson compact (3-5 primitive fields) tailored to business products, industry, preferred language, and INR (₹) billing.'
  ].join(' ');

  const userPrompt = JSON.stringify({
    businessName: input.businessName,
    industry: input.industry,
    businessDetails: input.businessDetails ?? '',
    preferredLanguage: input.preferredLanguage ?? 'auto',
    currencyCode: input.currencyCode ?? 'INR'
  });

  try {
    return await askDeepSeekJson({
      systemPrompt,
      userPrompt,
      temperature: 0.2,
      maxTokens: 2500,
      timeoutMs: 25000,
      maxRetries: 1,
      schema: llmSkillsResponseSchema,
      tenantId,
      operation: 'onboarding_skill_generation'
    });
  } catch (error) {
    logger.warn(
      { err: error, tenantId },
      'DeepSeek onboarding skill generation returned unusable response'
    );
    return null;
  }
}

async function persistSkillsMap(
  tenantId: string,
  skillsMap: GeneratedSkillsMap
): Promise<TenantSkill[]> {
  return prisma.$transaction(async (tx) => {
    const saved: TenantSkill[] = [];
    for (const skillKey of CORE_SKILL_KEYS) {
      const skillCfg = skillsMap[skillKey];
      if (!skillCfg) {
        continue;
      }
      const row = await tx.tenantSkill.upsert({
        where: {
          tenantId_skillKey: {
            tenantId,
            skillKey
          }
        },
        update: {
          isEnabled: skillCfg.isEnabled,
          customPrompt: skillCfg.customPrompt,
          configJson: skillCfg.configJson as Prisma.InputJsonValue
        },
        create: {
          tenantId,
          skillKey,
          isEnabled: skillCfg.isEnabled,
          customPrompt: skillCfg.customPrompt,
          configJson: skillCfg.configJson as Prisma.InputJsonValue
        }
      });
      saved.push(row);
    }
    return saved;
  });
}

export async function generateTenantSkillsFromBusiness(
  tenantId: string,
  input: BusinessSkillInput
): Promise<TenantSkill[]> {
  const fallbackSkills = buildDeterministicFallbackSkills(input);
  const saved = await persistSkillsMap(tenantId, fallbackSkills);

  void generateSkillsViaDeepSeek(tenantId, input)
    .then(async (aiSkills) => {
      if (aiSkills) {
        await persistSkillsMap(tenantId, aiSkills);
      }
    })
    .catch((error: unknown) => {
      logger.warn(
        { err: error, tenantId },
        'Background DeepSeek skill enrichment failed; keeping baseline skills'
      );
    });

  return saved;
}

const extractedDocSkillsSchema = z.object({
  skills: z
    .array(
      z.object({
        title: z.string().trim().min(2).max(90),
        category: z.enum(['PRICING', 'CATALOG', 'FAQ', 'POLICY', 'WORKFLOW']),
        instruction: z.string().trim().min(10).max(1600)
      })
    )
    .min(1)
    .max(5)
});

function buildSlugKey(documentId: string, title: string, index: number): string {
  const shortHash = crypto
    .createHash('sha1')
    .update(`${documentId}:${index}`)
    .digest('hex')
    .slice(0, 8);
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28);
  return `doc_${slug || 'rule'}_${shortHash}`;
}

function docTypeToSkillCategory(docType: KnowledgeDocType): SkillCategory {
  if (docType === 'PRICE_LIST') return 'PRICING';
  if (docType === 'CATALOG') return 'CATALOG';
  if (docType === 'FAQ') return 'FAQ';
  return 'POLICY';
}

export async function extractAndStoreSkillsFromKnowledge(params: {
  tenantId: string;
  documentId: string;
  documentTitle: string;
  docType: KnowledgeDocType;
  rawContent: string;
  businessName: string;
  businessCategory: string;
}): Promise<FormattedTenantSkill[]> {
  const excerpt = params.rawContent.slice(0, 6000);
  const fallbackCategory = docTypeToSkillCategory(params.docType);
  const condensed = params.rawContent.replace(/\s+/g, ' ').trim().slice(0, 750);
  const baseKey = buildSlugKey(params.documentId, params.documentTitle, 99);

  const baselineRow = await prisma.tenantSkill.upsert({
    where: {
      tenantId_skillKey: {
        tenantId: params.tenantId,
        skillKey: baseKey
      }
    },
    update: {
      isEnabled: true,
      customPrompt: `Use "${params.documentTitle}" accurately when replying or quoting for ${params.businessName}: ${condensed}`,
      configJson: {
        title: params.documentTitle,
        category: fallbackCategory,
        sourceDocumentId: params.documentId,
        sourceDocumentTitle: params.documentTitle,
        isCustom: true
      }
    },
    create: {
      tenantId: params.tenantId,
      skillKey: baseKey,
      isEnabled: true,
      customPrompt: `Use "${params.documentTitle}" accurately when replying or quoting for ${params.businessName}: ${condensed}`,
      configJson: {
        title: params.documentTitle,
        category: fallbackCategory,
        sourceDocumentId: params.documentId,
        sourceDocumentTitle: params.documentTitle,
        isCustom: true
      }
    }
  });

  const systemPrompt = [
    `You read uploaded business content for "${params.businessName}" (${params.businessCategory}) and produce concise AI Skills.`,
    'Return strictly compact JSON: {"skills": [{"title": string, "category": "PRICING"|"CATALOG"|"FAQ"|"POLICY"|"WORKFLOW", "instruction": string}]}.',
    'Output 1 to 3 concise skills max, each instruction under 55 words, grounded strictly in the provided content.'
  ].join(' ');

  const userPrompt = JSON.stringify({
    documentTitle: params.documentTitle,
    docType: params.docType,
    content: excerpt
  });

  void askDeepSeekJson({
    systemPrompt,
    userPrompt,
    temperature: 0.2,
    maxTokens: 3000,
    timeoutMs: 25000,
    maxRetries: 0,
    schema: extractedDocSkillsSchema,
    tenantId: params.tenantId,
    operation: 'knowledge_document_to_skills'
  })
    .then(async (parsed) => {
      await prisma.$transaction(async (tx) => {
        await tx.tenantSkill.deleteMany({
          where: { tenantId: params.tenantId, skillKey: baseKey }
        });
        for (let idx = 0; idx < parsed.skills.length; idx += 1) {
          const item = parsed.skills[idx];
          if (!item) continue;
          const skillKey = buildSlugKey(params.documentId, item.title, idx);
          await tx.tenantSkill.upsert({
            where: {
              tenantId_skillKey: {
                tenantId: params.tenantId,
                skillKey
              }
            },
            update: {
              isEnabled: true,
              customPrompt: item.instruction,
              configJson: {
                title: item.title,
                category: item.category,
                sourceDocumentId: params.documentId,
                sourceDocumentTitle: params.documentTitle,
                isCustom: true
              }
            },
            create: {
              tenantId: params.tenantId,
              skillKey,
              isEnabled: true,
              customPrompt: item.instruction,
              configJson: {
                title: item.title,
                category: item.category,
                sourceDocumentId: params.documentId,
                sourceDocumentTitle: params.documentTitle,
                isCustom: true
              }
            }
          });
        }
      });
    })
    .catch((error: unknown) => {
      logger.warn(
        { err: error, tenantId: params.tenantId, documentId: params.documentId },
        'Background DeepSeek skill refinement skipped; keeping baseline skill'
      );
    });

  return [formatTenantSkill(baselineRow)];
}
