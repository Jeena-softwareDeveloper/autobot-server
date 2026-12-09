import crypto from 'node:crypto';
import type { KnowledgeDocType, Prisma, TenantAiProfile, TenantSkill } from '@prisma/client';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { pgPool, prisma } from '../../config/prisma.js';
import { askDeepSeekJson } from '../../lib/deepseek.js';
import {
  loadCompiledCatalogIndex,
  mapActivepiecesCategory
} from '../engine/compiledPieceLoader.js';
import { ALL_ENGINE_PIECES } from '../engine/pieces/index.js';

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
  isEnabled: z.boolean().catch(true),
  customPrompt: z.string().trim().min(4).max(3000),
  configJson: z.record(z.unknown()).catch({})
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

export interface TenantAiTaskMenuItem {
  key: string;
  title: string;
  subtitle: string;
  prompt: string;
  icon: 'receipt' | 'wallet' | 'users' | 'chart' | 'rocket';
}

export interface TenantAiQuickActionItem {
  key: string;
  label: string;
  prompt: string;
  iconKind: 'ads' | 'dot' | 'spark';
}

export interface TenantAiGrowthIdeaItem {
  title: string;
  reason: string;
  actionPrompt: string;
  appKey?: string;
}

export interface TenantAiWorkspaceData {
  tenantId: string;
  businessName: string;
  businessFingerprint: string;
  localeKey: string;
  greeting: string;
  taskMenu: TenantAiTaskMenuItem[];
  quickActions: TenantAiQuickActionItem[];
  growthIdeas: {
    summary: string;
    ideas: TenantAiGrowthIdeaItem[];
  };
  suggestedAppKeys: string[];
  generatedByModel: string;
}

const unifiedWorkspaceSchema = z.object({
  coreSkills: llmSkillsResponseSchema,
  customSkills: z
    .array(
      z.object({
        title: z.string().trim().min(2).max(120),
        category: z.enum(['PRICING', 'CATALOG', 'FAQ', 'POLICY', 'WORKFLOW']).catch('WORKFLOW'),
        customPrompt: z.string().trim().min(4).max(3000)
      })
    )
    .min(1)
    .max(6),
  greeting: z.string().trim().min(4).max(400),
  taskMenu: z
    .array(
      z.object({
        key: z.string().trim().min(1).max(80).optional(),
        title: z.string().trim().min(2).max(100),
        subtitle: z.string().trim().min(3).max(320),
        prompt: z.string().trim().min(2).max(600),
        icon: z.enum(['receipt', 'wallet', 'users', 'chart', 'rocket']).catch('rocket')
      })
    )
    .min(1)
    .max(8),
  quickActions: z
    .array(
      z.object({
        key: z.string().trim().min(1).max(80).optional(),
        label: z.string().trim().min(1).max(60),
        prompt: z.string().trim().min(2).max(400),
        iconKind: z.enum(['ads', 'dot', 'spark']).catch('dot')
      })
    )
    .min(1)
    .max(6),
  growthIdeas: z.object({
    summary: z.string().trim().min(4).max(400),
    ideas: z
      .array(
        z.object({
          title: z.string().trim().min(2).max(160),
          reason: z.string().trim().min(4).max(400),
          actionPrompt: z.string().trim().min(2).max(300),
          appKey: z.string().trim().optional()
        })
      )
      .min(1)
      .max(6)
  }),
  suggestedAppKeys: z.array(z.string().trim().min(1).max(100)).min(1).max(30)
});

type UnifiedWorkspacePayload = z.infer<typeof unifiedWorkspaceSchema>;

let aiProfileTableInitPromise: Promise<void> | null = null;
const syncInFlightMap = new Map<string, Promise<TenantAiWorkspaceData>>();

async function ensureAiProfileTableOnce(): Promise<void> {
  if (!aiProfileTableInitPromise) {
    aiProfileTableInitPromise = (async () => {
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS "TenantAiProfile" (
          "id" UUID NOT NULL DEFAULT gen_random_uuid(),
          "tenantId" UUID NOT NULL,
          "businessFingerprint" TEXT NOT NULL,
          "localeKey" TEXT NOT NULL DEFAULT 'auto',
          "greeting" TEXT NOT NULL,
          "taskMenuJson" JSONB NOT NULL DEFAULT '[]'::jsonb,
          "quickActionsJson" JSONB NOT NULL DEFAULT '[]'::jsonb,
          "growthIdeasJson" JSONB NOT NULL DEFAULT '{}'::jsonb,
          "suggestedAppKeysJson" JSONB NOT NULL DEFAULT '[]'::jsonb,
          "generatedByModel" TEXT NOT NULL DEFAULT 'deepseek-chat',
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "TenantAiProfile_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "TenantAiProfile_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE UNIQUE INDEX IF NOT EXISTS "TenantAiProfile_tenantId_key" ON "TenantAiProfile"("tenantId");
      `);
    })().catch((err) => {
      aiProfileTableInitPromise = null;
      throw err;
    });
  }
  return aiProfileTableInitPromise;
}

function computeBusinessFingerprint(params: {
  businessName: string;
  businessCategory: string;
  businessDetails?: string | null;
  city?: string | null;
  country?: string | null;
  currencyCode?: string | null;
  preferredLanguage?: string | null;
}): string {
  const raw = [
    'v2',
    params.businessName.trim().toLowerCase(),
    params.businessCategory.trim().toLowerCase(),
    (params.businessDetails ?? '').trim().toLowerCase(),
    (params.city ?? '').trim().toLowerCase(),
    (params.country ?? 'india').trim().toLowerCase(),
    (params.currencyCode ?? 'INR').trim().toUpperCase(),
    (params.preferredLanguage ?? 'auto').trim().toLowerCase()
  ].join('|');
  return crypto.createHash('sha1').update(raw).digest('hex');
}

function describeLocaleTarget(localeKey: string): string {
  switch (localeKey) {
    case 'ta_greeting':
      return 'Tanglish / warm Tamil greeting (start greeting with Vanakkam!)';
    case 'hi_greeting':
      return 'Hinglish / polite Hindi greeting (start greeting with Namaste!)';
    case 'ta':
      return 'Tamil / Tanglish mixed naturally with clear business English terms';
    case 'hi':
      return 'Hindi / Hinglish mixed naturally with clear business English terms';
    case 'en':
      return 'Clear Indian Business English';
    default:
      return 'Natural concise Indian Business English tailored to the user business context';
  }
}

function hasEnvOAuthCredentials(appKey: string): boolean {
  const k = appKey.toLowerCase();
  if (['meta_ads', 'facebook_pages', 'facebook_leads', 'instagram_business', 'whatsapp'].includes(k)) {
    return Boolean(env.META_APP_ID && env.META_APP_SECRET);
  }
  if (['gmail', 'google_sheets', 'google_drive', 'google_calendar', 'google-contacts', 'google-forms'].includes(k)) {
    return Boolean(env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
  }
  return false;
}

async function listConnectableCatalogForAi(businessText: string): Promise<
  Array<{ appKey: string; displayName: string; category: string; description: string }>
> {
  const providers = await prisma.integrationProvider
    .findMany({
      select: {
        appKey: true,
        displayName: true,
        isEnabled: true,
        clientId: true,
        clientSecretEncrypted: true
      }
    })
    .catch(() => []);
  const providerMap = new Map(providers.map((p) => [p.appKey.toLowerCase(), p]));

  const curatedList = ALL_ENGINE_PIECES.map((piece) => ({
    appKey: piece.appKey,
    displayName: piece.displayName,
    category: piece.category,
    description: piece.description,
    authType: piece.authType
  }));

  const curatedKeys = new Set(curatedList.map((c) => c.appKey.toLowerCase().replace(/-/g, '_')));
  const compiledIndex = loadCompiledCatalogIndex();
  const compiledConnectable = compiledIndex.pieces
    .filter((m) => !curatedKeys.has(m.canonicalKey.toLowerCase()))
    .map((m) => ({
      appKey: m.appKey,
      displayName: m.displayName,
      category: mapActivepiecesCategory(m.categories),
      description: m.description,
      authType: m.auth.authType
    }));

  const businessTokens = businessText
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);

  const scored: Array<{
    item: { appKey: string; displayName: string; category: string; description: string };
    score: number;
  }> = [];

  for (const rawItem of [...curatedList, ...compiledConnectable]) {
    const prov = providerMap.get(rawItem.appKey.toLowerCase());
    if (prov && !prov.isEnabled) {
      continue;
    }
    const isOAuthReady =
      rawItem.authType !== 'OAUTH2' ||
      Boolean((prov?.clientId && prov?.clientSecretEncrypted) || hasEnvOAuthCredentials(rawItem.appKey));
    if (!isOAuthReady) {
      continue;
    }

    const isUniversalSmbCurated = [
      'whatsapp',
      'meta_ads',
      'facebook_leads',
      'facebook_pages',
      'instagram_business',
      'gmail',
      'google_sheets',
      'google_drive',
      'hubspot',
      'slack',
      'telegram_bot'
    ].includes(rawItem.appKey.toLowerCase().replace(/-/g, '_'));

    let score = isUniversalSmbCurated ? 180 : curatedKeys.has(rawItem.appKey.toLowerCase().replace(/-/g, '_')) ? 110 : 10;
    const hay = `${rawItem.appKey} ${rawItem.displayName} ${rawItem.category} ${rawItem.description}`.toLowerCase();
    for (const token of businessTokens) {
      if (token.length >= 4 && hay.includes(token)) {
        score += 25;
      }
    }
    if (
      /^(razorpay|stripe|cashfree-payments|autocalls|vapi|bland-ai|retell-ai|twilio|calendly|bigin-by-zoho|zoho-crm|zoho-books|zoho-invoice|google-calendar|google-my-business|google-contacts|google-forms|resend|sendgrid|airtable|notion|woocommerce|shopify)$/i.test(
        rawItem.appKey
      )
    ) {
      score += 140;
    }
    scored.push({
      item: {
        appKey: rawItem.appKey,
        displayName: prov?.displayName ?? rawItem.displayName,
        category: rawItem.category,
        description: rawItem.description.slice(0, 90)
      },
      score
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 95).map((s) => s.item);
}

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

export async function persistSkillsMap(
  tenantId: string,
  skillsMap: GeneratedSkillsMap,
  customSkills?: Array<{ title: string; category: SkillCategory; customPrompt: string }>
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

    if (customSkills && customSkills.length > 0) {
      await tx.tenantSkill.deleteMany({
        where: {
          tenantId,
          skillKey: { startsWith: 'biz_' }
        }
      });
      for (let i = 0; i < customSkills.length; i += 1) {
        const custom = customSkills[i];
        if (!custom) continue;
        const skillKey = `biz_${buildSlugKey(tenantId, custom.title, i)}`;
        const row = await tx.tenantSkill.upsert({
          where: {
            tenantId_skillKey: {
              tenantId,
              skillKey
            }
          },
          update: {
            isEnabled: true,
            customPrompt: custom.customPrompt,
            configJson: {
              title: custom.title,
              category: custom.category,
              isCustom: true,
              generatedByAi: true
            }
          },
          create: {
            tenantId,
            skillKey,
            isEnabled: true,
            customPrompt: custom.customPrompt,
            configJson: {
              title: custom.title,
              category: custom.category,
              isCustom: true,
              generatedByAi: true
            }
          }
        });
        saved.push(row);
      }
    }

    return saved;
  });
}

function buildFallbackWorkspace(params: {
  tenantId: string;
  businessName: string;
  industry: string;
  businessDetails?: string | null;
  city?: string | null;
  currencyCode?: string | null;
  preferredLanguage?: string | null;
  localeKey: string;
  businessFingerprint: string;
  connectableApps: Array<{ appKey: string; displayName: string; category: string }>;
}): UnifiedWorkspacePayload {
  const coreSkills = buildDeterministicFallbackSkills({
    businessName: params.businessName,
    industry: params.industry,
    businessDetails: params.businessDetails,
    preferredLanguage: params.preferredLanguage ?? 'auto',
    currencyCode: params.currencyCode ?? 'INR'
  });

  const cityLabel = params.city?.trim() || 'India';
  const focusSummary = params.businessDetails?.trim() || params.industry;

  return {
    coreSkills,
    customSkills: [
      {
        title: `${params.businessName} Inquiry Handling`,
        category: 'WORKFLOW',
        customPrompt: `Answer customer questions about ${focusSummary} for ${params.businessName} in ${cityLabel}, qualify requirements, and collect contact phone.`
      },
      {
        title: `${params.industry} Follow-up & Quotes`,
        category: 'PRICING',
        customPrompt: `Prepare accurate estimates, fee receipts, or quotes for ${params.businessName} (${params.industry}) and follow up promptly on open requests.`
      }
    ],
    greeting: `Hi! I'm Jeenu, your AI business agent for ${params.businessName}. Pick a task to start:`,
    taskMenu: [
      {
        key: 'leads',
        title: 'Leads & Inquiries',
        subtitle: `Find or follow up with prospects for ${params.businessName}`,
        prompt: 'Show my hot leads',
        icon: 'users'
      },
      {
        key: 'dues',
        title: 'Dues & Reminders',
        subtitle: 'Check pending payments and send payment reminders',
        prompt: 'Show pending overdue dues',
        icon: 'wallet'
      },
      {
        key: 'billing',
        title: 'Bills & Receipts',
        subtitle: `Draft a bill or receipt for ${params.businessName}`,
        prompt: 'Create a GST invoice',
        icon: 'receipt'
      },
      {
        key: 'daily_brief',
        title: 'Daily brief',
        subtitle: "Today's leads, collections, and pending items",
        prompt: 'dashboard',
        icon: 'chart'
      },
      {
        key: 'growth_ideas',
        title: 'Growth ideas',
        subtitle: `Tailored growth ideas for ${params.businessName}`,
        prompt: `Suggest growth ideas for ${params.businessName}`,
        icon: 'rocket'
      }
    ],
    quickActions: [
      {
        key: 'create_ads',
        label: 'Local Meta Ads',
        prompt: `Create a local Meta ad campaign for ${params.businessName}`,
        iconKind: 'ads'
      },
      {
        key: 'hot_leads',
        label: 'Hot Leads',
        prompt: 'Show my hot leads',
        iconKind: 'dot'
      },
      {
        key: 'pending_dues',
        label: 'Pending Dues',
        prompt: 'Show pending overdue dues',
        iconKind: 'dot'
      }
    ],
    growthIdeas: {
      summary: `Here are high-impact actions for ${params.businessName} (${params.industry}):`,
      ideas: [
        {
          title: 'Launch Local Meta Ad',
          reason: `Reach nearby prospects in ${cityLabel} with a direct WhatsApp campaign.`,
          actionPrompt: `Create a ₹500/day Meta Ad for ${params.businessName}`,
          appKey: 'meta_ads'
        },
        {
          title: 'Find & Message Prospects',
          reason: `Discover ${params.industry} leads in ${cityLabel} and send a tailored WhatsApp intro.`,
          actionPrompt: `Find 20 ${params.industry} leads in ${cityLabel}`,
          appKey: 'whatsapp'
        },
        {
          title: 'Automate Payment Reminders',
          reason: 'Follow up on pending dues with polite reminders and Direct UPI links.',
          actionPrompt: 'Show overdue dues',
          appKey: 'whatsapp'
        }
      ]
    },
    suggestedAppKeys: params.connectableApps.slice(0, 12).map((a) => a.appKey)
  };
}

function hydrateAiProfileRow(
  row: TenantAiProfile,
  businessName: string
): TenantAiWorkspaceData {
  return {
    tenantId: row.tenantId,
    businessName,
    businessFingerprint: row.businessFingerprint,
    localeKey: row.localeKey,
    greeting: row.greeting,
    taskMenu: Array.isArray(row.taskMenuJson)
      ? (row.taskMenuJson as unknown as TenantAiTaskMenuItem[])
      : [],
    quickActions: Array.isArray(row.quickActionsJson)
      ? (row.quickActionsJson as unknown as TenantAiQuickActionItem[])
      : [],
    growthIdeas:
      row.growthIdeasJson && typeof row.growthIdeasJson === 'object' && !Array.isArray(row.growthIdeasJson)
        ? (row.growthIdeasJson as unknown as {
            summary: string;
            ideas: TenantAiGrowthIdeaItem[];
          })
        : { summary: '', ideas: [] },
    suggestedAppKeys: Array.isArray(row.suggestedAppKeysJson)
      ? (row.suggestedAppKeysJson as unknown as string[])
      : [],
    generatedByModel: row.generatedByModel
  };
}

export async function syncTenantAiWorkspaceFromBusiness(
  tenantId: string,
  options?: { force?: boolean; localeHint?: string }
): Promise<TenantAiWorkspaceData> {
  const dedupeKey = options?.force ? `${tenantId}:force` : tenantId;
  const existingPromise = syncInFlightMap.get(dedupeKey);
  if (existingPromise) {
    return existingPromise;
  }

  const runPromise = (async (): Promise<TenantAiWorkspaceData> => {
    await ensureAiProfileTableOnce();
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        businessName: true,
        businessCategory: true,
        businessDetails: true,
        city: true,
        country: true,
        currencyCode: true,
        owner: { select: { preferredLanguage: true } }
      }
    });
    if (!tenant) {
      throw new Error(`Tenant ${tenantId} not found`);
    }

    const localeKey = options?.localeHint ?? tenant.owner?.preferredLanguage ?? 'auto';
    const businessFingerprint = computeBusinessFingerprint({
      businessName: tenant.businessName,
      businessCategory: tenant.businessCategory,
      businessDetails: tenant.businessDetails,
      city: tenant.city,
      country: tenant.country,
      currencyCode: tenant.currencyCode,
      preferredLanguage: localeKey
    });

    if (!options?.force) {
      const existing = await prisma.tenantAiProfile.findUnique({
        where: { tenantId }
      });
      if (
        existing &&
        existing.businessFingerprint === businessFingerprint &&
        existing.generatedByModel === 'deepseek-chat'
      ) {
        return hydrateAiProfileRow(existing, tenant.businessName);
      }
    }

    const combinedBizText = [
      tenant.businessName,
      tenant.businessCategory,
      tenant.businessDetails ?? '',
      tenant.city ?? ''
    ].join(' ');
    const connectableApps = (await listConnectableCatalogForAi(combinedBizText)).slice(0, 60);
    const validKeySet = new Map<string, string>();
    for (const item of connectableApps) {
      validKeySet.set(item.appKey.toLowerCase(), item.appKey);
      validKeySet.set(item.appKey.toLowerCase().replace(/-/g, '_'), item.appKey);
    }

    const systemPrompt = [
      'You dynamically configure the ENTIRE AI workspace for a business tenant and store it in PostgreSQL. NEVER use generic or unrelated retail/shop placeholders unless the business itself is retail.',
      `Target language/style: ${describeLocaleTarget(localeKey)}.`,
      'IMPORTANT: Keep every `customPrompt`, `subtitle`, and `reason` crisp (1 short sentence under 25 words) and `configJson` minimal (2-3 simple fields) so the JSON stays compact.',
      'Return strictly valid JSON with ALL 7 top-level keys:',
      '1. `coreSkills`: object with keys `draftInvoice`, `overdueDues`, `hotLeads`, `leadOutreach`, `autoReply`, `dailyBrief` -> `{ "isEnabled": boolean, "customPrompt": string, "configJson": object }`.',
      '2. `customSkills`: array of 3 domain skills tailored strictly to THIS business -> `[{ "title": string, "category": "PRICING"|"CATALOG"|"FAQ"|"POLICY"|"WORKFLOW", "customPrompt": string }]`.',
      '3. `greeting`: 1 warm welcoming line mentioning the businessName.',
      '4. `taskMenu`: array of 5 starter action cards tailored strictly to THIS business (`[{ "key": string, "title": 2-4 words, "subtitle": 1 concise line, "prompt": string, "icon": "receipt"|"wallet"|"users"|"chart"|"rocket" }]`).',
      '5. `quickActions`: array of 3-4 ultra-short quick-action pills above chat box (`[{ "key": string, "label": string (<= 22 chars, 2-3 words for BUSINESS OWNER), "prompt": string (first-person owner command), "iconKind": "ads"|"dot"|"spark" }]`).',
      '6. `growthIdeas`: `{ "summary": string, "ideas": [{ "title": string, "reason": string, "actionPrompt": string, "appKey"?: string }] }` (3 actionable ideas specific to this business).',
      '7. `suggestedAppKeys`: array of 10-12 `appKey` strings ordered by relevance and picked strictly from `availableConnectableApps`. ONLY pick apps genuinely relevant to THIS business model (for example, do NOT pick Shopify/WooCommerce for finance/loan/clinic/agency businesses unless they run an e-commerce store, and do NOT pick dev/IT tools like Jira/Cursor/Greip for non-tech SMBs).'
    ].join('\n');

    const userPrompt = JSON.stringify({
      businessName: tenant.businessName,
      industry: tenant.businessCategory,
      businessDetails: tenant.businessDetails ?? '',
      city: tenant.city ?? 'India',
      country: tenant.country ?? 'India',
      currencyCode: tenant.currencyCode ?? 'INR',
      preferredLanguage: tenant.owner?.preferredLanguage ?? 'auto',
      localeKey,
      availableConnectableApps: connectableApps.map(
        (a) => `${a.appKey}: ${a.displayName}${a.description ? ` - ${a.description}` : ''}`
      )
    });

    let payload: UnifiedWorkspacePayload;
    let modelTag = 'deepseek-chat';
    try {
      payload = await askDeepSeekJson({
        systemPrompt,
        userPrompt,
        temperature: 0.25,
        maxTokens: 4500,
        timeoutMs: 35000,
        maxRetries: 1,
        schema: unifiedWorkspaceSchema,
        tenantId,
        operation: 'tenant.unified_ai_workspace'
      });
    } catch (error) {
      logger.warn({ err: error, tenantId }, 'DeepSeek unified tenant AI sync failed; using parameterized fallback');
      modelTag = 'fallback';
      payload = buildFallbackWorkspace({
        tenantId,
        businessName: tenant.businessName,
        industry: tenant.businessCategory,
        businessDetails: tenant.businessDetails,
        city: tenant.city,
        currencyCode: tenant.currencyCode,
        preferredLanguage: tenant.owner?.preferredLanguage,
        localeKey,
        businessFingerprint,
        connectableApps
      });
    }

    const cleanTaskMenu: TenantAiTaskMenuItem[] = payload.taskMenu.slice(0, 5).map((t, idx) => ({
      key: (t.key ?? t.title).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || `task_${idx}`,
      title: t.title.slice(0, 40),
      subtitle: t.subtitle.slice(0, 140),
      prompt: t.prompt,
      icon: ['receipt', 'wallet', 'users', 'chart', 'rocket'].includes(t.icon)
        ? t.icon
        : 'rocket'
    }));

    const cleanQuickActions: TenantAiQuickActionItem[] = payload.quickActions.slice(0, 4).map((q, idx) => ({
      key: (q.key ?? q.label).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || `qa_${idx}`,
      label: q.label.slice(0, 24),
      prompt: q.prompt,
      iconKind: q.iconKind
    }));

    const normalizedSuggestedKeys: string[] = [];
    const seenSuggested = new Set<string>();
    for (const rawAppKey of payload.suggestedAppKeys) {
      const norm = rawAppKey.trim().toLowerCase();
      const canonical = validKeySet.get(norm) ?? validKeySet.get(norm.replace(/-/g, '_'));
      if (canonical && !seenSuggested.has(canonical)) {
        seenSuggested.add(canonical);
        normalizedSuggestedKeys.push(canonical);
      }
    }
    if (normalizedSuggestedKeys.length === 0) {
      for (const app of connectableApps.slice(0, 12)) {
        normalizedSuggestedKeys.push(app.appKey);
      }
    }

    await persistSkillsMap(tenantId, payload.coreSkills, payload.customSkills);

    const savedProfile = await prisma.tenantAiProfile.upsert({
      where: { tenantId },
      update: {
        businessFingerprint,
        localeKey,
        greeting: payload.greeting,
        taskMenuJson: cleanTaskMenu as unknown as Prisma.InputJsonValue,
        quickActionsJson: cleanQuickActions as unknown as Prisma.InputJsonValue,
        growthIdeasJson: payload.growthIdeas as unknown as Prisma.InputJsonValue,
        suggestedAppKeysJson: normalizedSuggestedKeys as unknown as Prisma.InputJsonValue,
        generatedByModel: modelTag
      },
      create: {
        tenantId,
        businessFingerprint,
        localeKey,
        greeting: payload.greeting,
        taskMenuJson: cleanTaskMenu as unknown as Prisma.InputJsonValue,
        quickActionsJson: cleanQuickActions as unknown as Prisma.InputJsonValue,
        growthIdeasJson: payload.growthIdeas as unknown as Prisma.InputJsonValue,
        suggestedAppKeysJson: normalizedSuggestedKeys as unknown as Prisma.InputJsonValue,
        generatedByModel: modelTag
      }
    });

    return hydrateAiProfileRow(savedProfile, tenant.businessName);
  })().finally(() => {
    syncInFlightMap.delete(dedupeKey);
  });

  syncInFlightMap.set(dedupeKey, runPromise);
  return runPromise;
}

export async function getOrSyncTenantAiProfile(
  tenantId: string,
  options?: { localeHint?: string }
): Promise<TenantAiWorkspaceData> {
  return syncTenantAiWorkspaceFromBusiness(tenantId, {
    force: false,
    localeHint: options?.localeHint
  });
}

export async function generateTenantSkillsFromBusiness(
  tenantId: string,
  input: BusinessSkillInput
): Promise<TenantSkill[]> {
  try {
    await syncTenantAiWorkspaceFromBusiness(tenantId, { force: true });
  } catch (error) {
    logger.warn({ err: error, tenantId }, 'Unified AI sync failed during onboarding; persisting parameterized fallback');
    const fallbackSkills = buildDeterministicFallbackSkills(input);
    return persistSkillsMap(tenantId, fallbackSkills);
  }
  return prisma.tenantSkill.findMany({
    where: { tenantId },
    orderBy: { skillKey: 'asc' }
  });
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
