import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { createEmbeddings } from '../../integrations/embeddingClient.js';
import { normalizeIndianPhoneE164 } from '../../integrations/serperClient.js';
import {
  askDeepSeekJson,
  askDeepSeekText,
  askDeepSeekWithTools,
  type DeepSeekChatMessage
} from '../../lib/deepseek.js';
import { AppError } from '../../utils/appError.js';
import { formatPaiseToInr } from '../../utils/upi.js';
import { billingService } from '../billing/billing.service.js';
import { jeenuRepository, type JeenuChatContextData } from '../jeenu/jeenu.repository.js';
import {
  CORE_SKILL_KEYS,
  type CoreSkillKey
} from '../jeenu/skillGenerator.service.js';
import { leadService } from '../leads/lead.service.js';
import { recoveryService } from '../recovery/recovery.service.js';
import { knowledgeRepository } from '../tenants/knowledge.repository.js';
import { metaAdsService } from '../tenants/metaAds.service.js';
import { tenantService } from '../tenants/tenant.service.js';
import {
  createTool,
  toDeepSeekToolDefinition,
  type AgentToolContext,
  type AgentToolExecutionResult,
  type AgentUiWidget,
  type AnyRegisteredAgentTool
} from './mastraTool.js';
import { automationEngine } from './automationEngine.js';
import { getCompiledPieceMeta, type CompiledPropMeta } from './compiledPieceLoader.js';
import { mcpManager, type TenantMcpToolDescriptor } from './mcpManager.js';
import { getEnginePiece } from './pieces/index.js';
import {
  getSkillMetadataCatalog,
  selectRelevantSkills,
  type LoadedAgentSkill
} from './skillsRegistry.js';
import {
  ensureEngineTablesOnce,
  universalIntegrations
} from './universalIntegrations.js';

const MAX_AGENT_STEPS = 5;

export interface OrchestratorRunInput {
  tenantId: string;
  profileId: string;
  message: string;
  history: Array<{ role: 'user' | 'assistant'; text: string }>;
}

export interface OrchestratorRunResult {
  replyText: string;
  intent: string;
  uiWidget: AgentUiWidget | null;
}

const actionIdeasSchema = z.object({
  summary: z.string().trim().min(5).max(300),
  ideas: z
    .array(
      z.object({
        title: z.string().trim().min(3).max(90),
        reason: z.string().trim().min(5).max(200),
        actionPrompt: z.string().trim().min(3).max(160),
        appKey: z.string().trim().optional()
      })
    )
    .min(2)
    .max(4)
});

const composerQuickActionsSchema = z.object({
  actions: z
    .array(
      z.object({
        key: z.string().trim().min(2).max(60),
        label: z.string().trim().min(2).max(60),
        prompt: z.string().trim().min(4).max(320),
        iconKind: z.enum(['ads', 'dot', 'spark']).catch('dot')
      })
    )
    .min(2)
    .max(5)
});

const taskMenuSchema = z.object({
  greeting: z.string().trim().min(8).max(300),
  tasks: z
    .array(
      z.object({
        key: z.string().trim().min(2).max(60),
        title: z.string().trim().min(2).max(60),
        subtitle: z.string().trim().min(6).max(220),
        prompt: z.string().trim().min(3).max(400),
        icon: z.string().trim().default('rocket')
      })
    )
    .min(3)
    .max(6)
});

export interface ComposerQuickActionDto {
  key: string;
  label: string;
  prompt: string;
  iconKind: 'ads' | 'dot' | 'spark';
}

interface TaskMenuItem {
  key: string;
  title: string;
  subtitle: string;
  prompt: string;
  icon: string;
}

const quickActionsCache = new Map<
  string,
  { fingerprint: string; expiresAt: number; actions: ComposerQuickActionDto[] }
>();

const taskMenuCache = new Map<
  string,
  { fingerprint: string; expiresAt: number; greeting: string; tasks: TaskMenuItem[] }
>();

async function savePendingAction(params: {
  tenantId: string;
  profileId: string;
  appKey: string;
  actionKey: string;
  previewType: string;
  payload: Record<string, unknown>;
}): Promise<string> {
  await ensureEngineTablesOnce();
  const row = await prisma.pendingAgentAction.create({
    data: {
      tenantId: params.tenantId,
      profileId: params.profileId,
      appKey: params.appKey,
      actionKey: params.actionKey,
      previewType: params.previewType,
      payloadJson: params.payload as Prisma.InputJsonValue,
      status: 'PENDING'
    },
    select: { id: true }
  });
  return row.id;
}

function buildMetaAdSetupQuestionsWidget(
  businessName: string,
  businessCategory: string,
  city?: string | null
): AgentUiWidget {
  const categorySuffix =
    businessCategory && businessCategory !== 'General' ? ` (${businessCategory})` : '';
  return {
    type: 'GUIDED_QUESTIONS',
    data: {
      workflowKey: 'meta_ads_create',
      title: 'Meta Ad Campaign Setup',
      subtitle: `Fill these quick details so Jeenu can prepare your Meta Ad for ${businessName}`,
      submitLabel: 'Create Meta Ad Preview',
      questions: [
        {
          id: 'objective',
          label: 'Ad Goal',
          type: 'choice',
          required: true,
          defaultValue: 'OUTCOME_ENGAGEMENT',
          options: [
            { label: 'WhatsApp Chats', value: 'OUTCOME_ENGAGEMENT' },
            { label: 'Calls & Inquiries', value: 'OUTCOME_TRAFFIC' },
            { label: 'Lead Form Inquiries', value: 'OUTCOME_LEADS' },
            { label: 'Local Brand Reach', value: 'OUTCOME_AWARENESS' }
          ]
        },
        {
          id: 'dailyBudgetInr',
          label: 'Daily Budget (₹)',
          type: 'choice',
          allowCustom: true,
          required: true,
          defaultValue: '500',
          placeholder: 'e.g. 500',
          options: [
            { label: '₹200 / day', value: '200' },
            { label: '₹500 / day', value: '500' },
            { label: '₹1,000 / day', value: '1000' },
            { label: '₹2,000 / day', value: '2000' }
          ]
        },
        {
          id: 'city',
          label: 'Target City / Area',
          type: 'text',
          required: true,
          defaultValue: city?.trim() || '',
          placeholder: 'e.g. Target city or 5 km radius'
        },
        {
          id: 'offerFocus',
          label: 'Offer / Service Highlight',
          type: 'text',
          required: true,
          placeholder: `Key offer or service for ${businessName}${categorySuffix}`
        }
      ]
    }
  };
}

function parseSubmittedMetaAdAnswers(message: string): {
  objective?: 'OUTCOME_TRAFFIC' | 'OUTCOME_ENGAGEMENT' | 'OUTCOME_LEADS' | 'OUTCOME_AWARENESS';
  dailyBudgetInr?: number;
  city?: string;
  primaryText?: string;
} {
  const objectiveMatch = /\(objective\):\s*[^\n]*?\b(OUTCOME_ENGAGEMENT|OUTCOME_TRAFFIC|OUTCOME_LEADS|OUTCOME_AWARENESS)\b/i.exec(
    message
  );
  const budgetMatch = /\(dailyBudgetInr\):\s*[^\d\n]*(\d+)/i.exec(message);
  const cityMatch = /\(city\):\s*([^\n]+)/i.exec(message);
  const offerMatch = /\(offerFocus\):\s*([^\n]+)/i.exec(message);

  return {
    ...(objectiveMatch?.[1]
      ? {
          objective: objectiveMatch[1].toUpperCase() as
            | 'OUTCOME_TRAFFIC'
            | 'OUTCOME_ENGAGEMENT'
            | 'OUTCOME_LEADS'
            | 'OUTCOME_AWARENESS'
        }
      : {}),
    ...(budgetMatch?.[1] ? { dailyBudgetInr: Number(budgetMatch[1]) } : {}),
    ...(cityMatch?.[1]?.trim() ? { city: cityMatch[1].trim() } : {}),
    ...(offerMatch?.[1]?.trim() ? { primaryText: offerMatch[1].trim() } : {})
  };
}

function describeLanguageInstruction(preferredLanguage?: string): string {
  switch (preferredLanguage) {
    case 'en':
      return 'English (clear Indian business English)';
    case 'ta':
      return 'Tamil (or Tamil + English when appropriate)';
    case 'hi':
      return 'Hindi (or Hinglish when appropriate)';
    case 'te':
      return 'Telugu';
    case 'kn':
      return 'Kannada';
    case 'ml':
      return 'Malayalam';
    case 'auto':
    default:
      return 'Auto-match (detect and reply in the exact language and script the user uses)';
  }
}

async function generateDynamicTaskMenu(params: {
  tenantId: string;
  businessName: string;
  industry: string;
  businessDetails?: string | null;
  city?: string | null;
  preferredLanguage?: string;
  userGreeting: string;
  connectedApps: string[];
}): Promise<{ greeting: string; tasks: TaskMenuItem[] }> {
  const greetingLocaleHint = /\b(vanakkam|vannakkam|enna)\b/i.test(params.userGreeting)
    ? 'ta_greeting'
    : /\b(namaste|namaskaram)\b/i.test(params.userGreeting)
      ? 'hi_greeting'
      : params.preferredLanguage ?? 'auto';

  const fingerprint = [
    params.businessName,
    params.industry,
    params.businessDetails ?? '',
    params.city ?? '',
    greetingLocaleHint,
    params.connectedApps.join(',')
  ].join('|');

  const cached = taskMenuCache.get(params.tenantId);
  if (cached && cached.fingerprint === fingerprint && cached.expiresAt > Date.now()) {
    return { greeting: cached.greeting, tasks: cached.tasks };
  }

  try {
    const generated = await askDeepSeekJson({
      systemPrompt: [
        'You are Jeenu, an autonomous AI Business Agent.',
        'Generate a welcoming 1-line greeting and 5 business-specific starter task cards tailored strictly to this business profile.',
        'Every title (2-4 words), subtitle (concise 1-line benefit), and prompt MUST fit this exact business name, category, and description — never mention "shop", "grocery", or unrelated retail words unless the business is retail.',
        'Map each card to real agent capabilities: billing/receipts/invoices, pending dues/collections/UPI reminders, lead capture/discovery/outreach, daily dashboard metrics ("dashboard"), or tailored marketing/growth/ads ideas.',
        'Allowed icons: "wallet" | "users" | "receipt" | "chart" | "rocket".',
        'Use the language hint (`ta_greeting` -> start warmly with Vanakkam, `hi_greeting` -> start with Namaste, otherwise match `preferredLanguage` cleanly).',
        'Return strictly JSON: {"greeting": string, "tasks": [{"key": string, "title": string, "subtitle": string, "prompt": string, "icon": "receipt"|"wallet"|"users"|"chart"|"rocket"}]}.'
      ].join('\n'),
      userPrompt: JSON.stringify({
        businessName: params.businessName,
        industry: params.industry,
        description: params.businessDetails ?? '',
        city: params.city ?? 'India',
        connectedApps: params.connectedApps,
        userGreeting: params.userGreeting,
        languageMode: describeLanguageInstruction(params.preferredLanguage),
        greetingLocaleHint
      }),
      temperature: 0.3,
      maxTokens: 1800,
      schema: taskMenuSchema,
      tenantId: params.tenantId,
      operation: 'engine.task_menu'
    });

    const result = {
      greeting: generated.greeting,
      tasks: generated.tasks.slice(0, 5).map((t, idx) => {
        const icon = ['receipt', 'wallet', 'users', 'chart', 'rocket'].includes(t.icon)
          ? t.icon
          : 'rocket';
        return {
          key: t.key.toLowerCase().replace(/[^a-z0-9_]/g, '_') || `task_${idx}`,
          title: t.title.slice(0, 40),
          subtitle: t.subtitle.slice(0, 120),
          prompt: t.prompt,
          icon
        };
      })
    };

    taskMenuCache.set(params.tenantId, {
      fingerprint,
      expiresAt: Date.now() + 6 * 60 * 60 * 1000,
      ...result
    });
    return result;
  } catch (err) {
    logger.warn({ err, tenantId: params.tenantId }, 'Falling back on neutral task menu');
    return {
      greeting: `Hi! I'm Jeenu, your AI business agent for ${params.businessName}. Pick a task to start:`,
      tasks: [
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
          subtitle: 'Check pending payments and send Direct UPI links',
          prompt: 'Show pending overdue dues',
          icon: 'wallet'
        },
        {
          key: 'billing',
          title: 'Bills & Receipts',
          subtitle: 'Draft an invoice or payment receipt quickly',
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
      ]
    };
  }
}

async function generateGrowthActionIdeas(
  ctx: AgentToolContext,
  focusTopic: string,
  catalog: Awaited<ReturnType<typeof universalIntegrations.listTenantCatalog>>,
  skills: LoadedAgentSkill[]
): Promise<{
  summary: string;
  ideas: Array<{ title: string; reason: string; actionPrompt: string; appKey?: string }>;
}> {
  const connectedKeys = catalog.filter((c) => c.connected).map((c) => c.appKey);
  const skillExcerpts = skills
    .map((s) => `### ${s.name}\n${s.content.slice(0, 1400)}`)
    .join('\n\n');

  try {
    return await askDeepSeekJson({
      systemPrompt: [
        `You are Jeenu, a proactive AI Growth & Operations Agent for "${ctx.businessName}" (Industry: ${ctx.industry}, City: ${ctx.city ?? 'India'}, Language mode: ${describeLanguageInstruction(ctx.preferredLanguage)}).`,
        ctx.businessDetails ? `Business profile: ${ctx.businessDetails}` : '',
        'Analyze the business profile and playbooks below to propose 3-4 immediately executable actions strictly tailored to THIS exact business — never use unrelated retail/shop jargon unless appropriate for this business.',
        'Each idea MUST include a concise executable `actionPrompt` tailored to this business.',
        'Match the user language/tone naturally in summary and descriptions.',
        'Return strictly valid JSON: {"summary": string, "ideas": [{"title": string, "reason": string, "actionPrompt": string, "appKey"?: string}]}.',
        '',
        skillExcerpts
      ]
        .filter(Boolean)
        .join('\n'),
      userPrompt: JSON.stringify({
        focusTopic,
        connectedApps: connectedKeys
      }),
      temperature: 0.4,
      maxTokens: 1800,
      schema: actionIdeasSchema,
      tenantId: ctx.tenantId,
      operation: 'engine.action_ideas'
    });
  } catch (err) {
    logger.warn({ err, tenantId: ctx.tenantId }, 'Falling back on neutral growth ideas');
    return {
      summary: `Here are high-impact actions for ${ctx.businessName} (${ctx.industry}):`,
      ideas: [
        {
          title: 'Launch Local Meta Ad',
          reason: `Reach nearby prospects in ${ctx.city ?? 'your area'} with a direct WhatsApp campaign.`,
          actionPrompt: `Create a ₹500/day Meta Ad for ${ctx.businessName}`,
          appKey: 'meta_ads'
        },
        {
          title: 'Find & Message Prospects',
          reason: `Discover ${ctx.industry} leads and send a tailored WhatsApp intro.`,
          actionPrompt: `Find 20 ${ctx.industry} leads in ${ctx.city ?? 'India'}`,
          appKey: 'whatsapp'
        },
        {
          title: 'Automate Payment Reminders',
          reason: 'Follow up on pending dues with polite WhatsApp + Direct UPI links.',
          actionPrompt: 'Show overdue dues',
          appKey: 'whatsapp'
        }
      ]
    };
  }
}

function buildZodObjectFromCompiledProps(
  props: Record<string, CompiledPropMeta>
): z.ZodObject<z.ZodRawShape> {
  const shape: z.ZodRawShape = {};
  for (const [key, prop] of Object.entries(props)) {
    if (!prop || prop.type === 'MARKDOWN') {
      continue;
    }
    let field: z.ZodTypeAny;
    switch (prop.type) {
      case 'NUMBER':
        field = z.number();
        break;
      case 'CHECKBOX':
        field = z.boolean();
        break;
      case 'ARRAY':
      case 'MULTI_SELECT_DROPDOWN':
      case 'STATIC_MULTI_SELECT_DROPDOWN':
        field = z.array(z.unknown());
        break;
      case 'OBJECT':
      case 'JSON':
      case 'DYNAMIC':
        field = z.record(z.unknown());
        break;
      default:
        field = z.string();
        break;
    }
    if (prop.description || prop.displayName) {
      field = field.describe((prop.description || prop.displayName).slice(0, 180));
    }
    shape[key] = prop.required ? field : field.optional();
  }
  return z.object(shape);
}

function buildZodObjectFromJsonSchema(
  schema: Record<string, unknown>
): z.ZodObject<z.ZodRawShape> {
  const properties =
    schema['properties'] && typeof schema['properties'] === 'object' && !Array.isArray(schema['properties'])
      ? (schema['properties'] as Record<string, Record<string, unknown>>)
      : {};
  const requiredSet = new Set(
    Array.isArray(schema['required']) ? schema['required'].map(String) : []
  );
  const shape: z.ZodRawShape = {};
  for (const [key, prop] of Object.entries(properties)) {
    const t = String(prop?.['type'] ?? 'string');
    let field: z.ZodTypeAny;
    if (t === 'number' || t === 'integer') {
      field = z.number();
    } else if (t === 'boolean') {
      field = z.boolean();
    } else if (t === 'array') {
      field = z.array(z.unknown());
    } else if (t === 'object') {
      field = z.record(z.unknown());
    } else {
      field = z.string();
    }
    if (typeof prop?.['description'] === 'string' && prop['description']) {
      field = field.describe(prop['description'].slice(0, 180));
    }
    shape[key] = requiredSet.has(key) ? field : field.optional();
  }
  return z.object(shape);
}

interface CapabilitySynonymGroup {
  triggers: RegExp;
  searchLabel: string;
  priorityKeys: string[];
  extraTerms: string[];
}

const CAPABILITY_SYNONYM_GROUPS: CapabilitySynonymGroup[] = [
  {
    triggers:
      /\b(payment|payments|gateway|checkout|upi|collect payment|razorpay|stripe|cashfree|paypal|paytm|phonepe|instamojo|mollie|lemon|square)\b/i,
    searchLabel: 'payment',
    priorityKeys: [
      'razorpay',
      'cashfree-payments',
      'stripe',
      'mollie',
      'lemon-squeezy',
      'square',
      'paypal',
      'sardis'
    ],
    extraTerms: ['payment', 'payments', 'gateway', 'checkout', 'razorpay', 'stripe', 'cashfree']
  },
  {
    triggers:
      /\b(call|calls|calling|voice|phone|telephony|ivr|autocall|autocalls|vapi|bland|retell|famulor|kallabot|openmic|twilio|exotel|plivo|elevenlabs|aircall|krisp|telnyx)\b/i,
    searchLabel: 'calling',
    priorityKeys: [
      'autocalls',
      'vapi',
      'bland-ai',
      'retell-ai',
      'famulor',
      'kallabot-ai',
      'openmic-ai',
      'twilio',
      'telnyx',
      'krisp-call',
      'aircall',
      'elevenlabs'
    ],
    extraTerms: ['call', 'calls', 'calling', 'voice', 'phone', 'telephony', 'ai calling']
  },
  {
    triggers:
      /\b(email|emails|mail|smtp|newsletter|gmail|resend|sendgrid|mailgun|mailchimp|postmark|outlook)\b/i,
    searchLabel: 'email',
    priorityKeys: ['gmail', 'resend', 'sendgrid', 'mailgun', 'mailchimp', 'postmark', 'smtp'],
    extraTerms: ['email', 'mail', 'smtp', 'newsletter', 'inbox']
  },
  {
    triggers:
      /\b(crm|pipeline|deals|salesforce|hubspot|zoho|pipedrive|freshsales|lead management)\b/i,
    searchLabel: 'crm',
    priorityKeys: [
      'hubspot',
      'bigin-by-zoho',
      'zoho-crm',
      'pipedrive',
      'salesforce',
      'freshsales'
    ],
    extraTerms: ['crm', 'pipeline', 'deals', 'contacts']
  },
  {
    triggers: /\b(sheet|sheets|spreadsheet|excel|airtable|notion)\b/i,
    searchLabel: 'sheets',
    priorityKeys: ['google_sheets', 'airtable', 'notion'],
    extraTerms: ['sheet', 'sheets', 'spreadsheet', 'database']
  },
  {
    triggers: /\b(calendar|booking|appointment|schedule|meeting|calendly)\b/i,
    searchLabel: 'calendar',
    priorityKeys: ['calendly', 'google_calendar', 'cal-com'],
    extraTerms: ['calendar', 'booking', 'appointment', 'scheduling']
  },
  {
    triggers: /\b(ads|advertising|ad campaign|meta ads|google ads|facebook ads)\b/i,
    searchLabel: 'ads',
    priorityKeys: ['meta_ads', 'google_ads', 'facebook_leads', 'instagram_business'],
    extraTerms: ['ads', 'advertising', 'campaign']
  },
  {
    triggers: /\b(store|ecommerce|e-commerce|shopify|woocommerce|magento)\b/i,
    searchLabel: 'ecommerce',
    priorityKeys: ['shopify', 'woocommerce', 'magento'],
    extraTerms: ['ecommerce', 'store', 'shop', 'orders']
  }
];

const QUERY_STOP_WORDS = new Set([
  'ai',
  'app',
  'apps',
  'agent',
  'agents',
  'tool',
  'tools',
  'platform',
  'service',
  'services',
  'integration',
  'integrations',
  'connect',
  'setup',
  'ready',
  'want',
  'need',
  'use',
  'best',
  'for',
  'the',
  'and',
  'with',
  'oru',
  'enaku',
  'pannu'
]);

function detectCapabilityGroup(queryText: string): CapabilitySynonymGroup | null {
  for (const group of CAPABILITY_SYNONYM_GROUPS) {
    if (group.triggers.test(queryText)) {
      return group;
    }
  }
  return null;
}

function findMatchingConnectableApps(
  catalog: Awaited<ReturnType<typeof universalIntegrations.listTenantCatalog>>,
  rawQuery: string,
  capabilityGroup: CapabilitySynonymGroup | null
): {
  matches: Awaited<ReturnType<typeof universalIntegrations.listTenantCatalog>>;
  searchLabel: string;
} {
  const connectable = catalog.filter(
    (c) => c.connected || (c.isEnabled && c.hasPlatformCredentials)
  );
  const queryLower = rawQuery.toLowerCase().trim();
  const tokens = queryLower
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !QUERY_STOP_WORDS.has(t));

  const priorityIndex = new Map<string, number>();
  if (capabilityGroup) {
    capabilityGroup.priorityKeys.forEach((key, idx) => {
      priorityIndex.set(key.toLowerCase(), idx);
      priorityIndex.set(key.toLowerCase().replace(/-/g, '_'), idx);
    });
  }

  const scored: Array<{
    item: (typeof catalog)[number];
    score: number;
  }> = [];

  for (const item of connectable) {
    const keyLower = item.appKey.toLowerCase();
    const keyNorm = keyLower.replace(/-/g, '_');
    const nameLower = item.displayName.toLowerCase();
    const descLower = (item.description ?? '').toLowerCase();
    const catLower = (item.category ?? '').toLowerCase();
    const hay = `${keyLower} ${nameLower} ${catLower} ${descLower}`;

    let score = 0;

    const pIdx = priorityIndex.get(keyLower) ?? priorityIndex.get(keyNorm);
    if (pIdx !== undefined && capabilityGroup) {
      score += 200 + (capabilityGroup.priorityKeys.length - pIdx) * 30;
    }

    if (capabilityGroup && capabilityGroup.extraTerms.some((term) => hay.includes(term))) {
      score += 25;
    }

    for (const token of tokens) {
      if (keyLower === token || keyNorm === token || nameLower === token) {
        score += 100;
      } else if (keyLower.includes(token) || nameLower.includes(token)) {
        score += 45;
      } else if (descLower.includes(token) || catLower.includes(token)) {
        score += 20;
      }
    }

    if (score > 0) {
      if (item.connected) {
        score += 10;
      }
      if (item.authType === 'OAUTH2' && item.hasPlatformCredentials) {
        score += 5;
      }
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const searchLabel = capabilityGroup?.searchLabel ?? (tokens[0] || queryLower);
  return {
    matches: scored.slice(0, 6).map((s) => s.item),
    searchLabel
  };
}

function buildCoreTools(
  chatContext: JeenuChatContextData,
  catalog: Awaited<ReturnType<typeof universalIntegrations.listTenantCatalog>>,
  relevantSkills: LoadedAgentSkill[],
  mcpTools: TenantMcpToolDescriptor[],
  userMessage: string
): AnyRegisteredAgentTool[] {
  const catalogByKey = new Map<string, (typeof catalog)[number]>();
  for (const item of catalog) {
    catalogByKey.set(item.appKey.toLowerCase(), item);
    catalogByKey.set(item.appKey.toLowerCase().replace(/-/g, '_'), item);
  }

  const tools: AnyRegisteredAgentTool[] = [
    createTool({
      id: 'get_business_dashboard',
      description:
        'Fetch today dashboard metrics: active leads, today leads, billed INR, collected INR, overdue dues, and connected channels.',
      inputSchema: z.object({}),
      execute: async (_input, ctx) => {
        const [summary, todayStats] = await Promise.all([
          tenantService.getDashboardSummary(ctx.tenantId),
          jeenuRepository.getTodayIstStats(ctx.tenantId)
        ]);
        const collectedStr = formatPaiseToInr(summary.collectedTodayPaise);
        const overdueStr = formatPaiseToInr(summary.overdueTotalPaise);
        const billedStr = formatPaiseToInr(todayStats.billedTodayPaise);
        return {
          summary: `${ctx.businessName} dashboard: ${todayStats.leadsTodayCount} leads today, ${billedStr} billed, ${collectedStr} collected, ${summary.overdueInvoicesCount} overdue invoices (${overdueStr}).`,
          uiWidget: {
            type: 'DASHBOARD_SUMMARY',
            data: {
              summary,
              leadsTodayCount: todayStats.leadsTodayCount,
              billedTodayPaise: todayStats.billedTodayPaise.toString(),
              overdueTotalPaise: summary.overdueTotalPaise.toString(),
              overdueCount: summary.overdueInvoicesCount,
              collectedTodayPaise: summary.collectedTodayPaise.toString(),
              metaConnected: chatContext.metaConnected,
              whatsappConnected: chatContext.whatsappConnected,
              upiConnected: chatContext.upiConnected
            }
          }
        };
      }
    }),

    createTool({
      id: 'draft_gst_invoice',
      description:
        'Parse natural-language or spoken billing details into an Indian GST invoice draft for confirmation.',
      requiresApproval: true,
      inputSchema: z.object({
        billText: z.string().trim().min(3).describe('Customer name, items, quantity, and prices')
      }),
      execute: async (input, ctx) => {
        const voiceLang: 'ta' | 'en' | undefined =
          ctx.preferredLanguage === 'ta'
            ? 'ta'
            : ctx.preferredLanguage === 'en'
              ? 'en'
              : undefined;
        const draft = await billingService.parseVoiceToInvoice(ctx.tenantId, {
          mode: 'text',
          textTranscript: String(input['billText']),
          ...(voiceLang ? { language: voiceLang } : {})
        });
        if (!draft.items || draft.items.length === 0) {
          return {
            summary:
              'Need customer name, item name, quantity, and price to prepare the GST invoice draft.'
          };
        }
        return {
          summary: `Prepared GST invoice draft for ${draft.customer.contactName} totaling ${formatPaiseToInr(draft.totalPaise)}.`,
          requiresApproval: true,
          terminateLoop: true,
          uiWidget: {
            type: 'INVOICE_DRAFT',
            data: { draft }
          }
        };
      }
    }),

    createTool({
      id: 'list_overdue_dues',
      description:
        'Check pending or overdue invoices and prepare Direct UPI payment reminder cards.',
      requiresApproval: true,
      inputSchema: z.object({}),
      execute: async (_input, ctx) => {
        const [summary, duesPage] = await Promise.all([
          recoveryService.getSummary(ctx.tenantId),
          recoveryService.listDues(ctx.tenantId, { bucket: 'overdue', limit: 6 })
        ]);
        const overdueStr = formatPaiseToInr(summary.overdueTotalPaise);
        return {
          summary:
            summary.overdueCount === 0
              ? `No overdue invoices for ${ctx.businessName}.`
              : `${summary.overdueCount} overdue invoices totaling ${overdueStr}.`,
          terminateLoop: true,
          uiWidget: {
            type: 'OVERDUE_DUES',
            data: {
              dues: duesPage.items,
              overdueTotalPaise: summary.overdueTotalPaise.toString(),
              overdueCount: summary.overdueCount
            }
          }
        };
      }
    }),

    createTool({
      id: 'discover_local_leads',
      description:
        'Discover local B2B or retail leads in a specific category and city using Google Maps and queue WhatsApp outreach if enabled.',
      inputSchema: z.object({
        category: z.string().trim().min(2),
        city: z.string().trim().min(2),
        limit: z.number().int().min(1).max(50).optional()
      }),
      execute: async (input, ctx) => {
        const result = await leadService.discoverLeadsNow(ctx.tenantId, {
          category: String(input['category']),
          city: String(input['city']),
          limit: typeof input['limit'] === 'number' ? input['limit'] : 20
        });
        let leadsToShow = result.leads;
        if (leadsToShow.length === 0) {
          const existing = await leadService.listLeads(ctx.tenantId, {
            search: String(input['city']),
            limit: 8
          });
          leadsToShow = existing.items;
        }
        return {
          summary: `Found ${result.discoveredCount} leads (${result.savedCount} new saved, ${result.outreachQueuedCount} queued for WhatsApp outreach).`,
          terminateLoop: true,
          uiWidget: {
            type: 'HOT_LEADS',
            data: {
              leads: leadsToShow.slice(0, 10),
              filterLabel: `Discovered · ${String(input['category'])} (${String(input['city'])})`
            }
          }
        };
      }
    }),

    createTool({
      id: 'capture_lead_phone',
      description:
        'Save a customer phone number from chat or call into Leads CRM and trigger WhatsApp outreach if connected and enabled.',
      inputSchema: z.object({
        phone: z.string().trim().min(8).max(25),
        name: z.string().trim().optional(),
        notes: z.string().trim().optional()
      }),
      execute: async (input, ctx) => {
        const normalized = normalizeIndianPhoneE164(String(input['phone']));
        if (!normalized) {
          return { summary: 'Invalid Indian mobile number. Ask user for a valid 10-digit number.' };
        }
        const captured = await leadService.captureLead(ctx.tenantId, {
          phone: normalized,
          name: typeof input['name'] === 'string' ? input['name'] : undefined,
          notes: typeof input['notes'] === 'string' ? input['notes'] : undefined,
          source: 'CHAT'
        });
        return {
          summary: captured.outreachQueued
            ? `Saved ${captured.lead.contactName} (${captured.lead.contactPhone}) and queued WhatsApp intro.`
            : `Saved ${captured.lead.contactName} (${captured.lead.contactPhone}) to Leads.`,
          terminateLoop: true,
          uiWidget: {
            type: 'HOT_LEADS',
            data: {
              leads: [captured.lead],
              filterLabel: 'Captured Lead'
            }
          }
        };
      }
    }),

    createTool({
      id: 'list_hot_leads',
      description: 'List hot leads or recent leads captured for the business.',
      inputSchema: z.object({}),
      execute: async (_input, ctx) => {
        const hotPage = await leadService.listLeads(ctx.tenantId, { status: 'HOT', limit: 6 });
        const isHot = hotPage.items.length > 0;
        const page = isHot
          ? hotPage
          : await leadService.listLeads(ctx.tenantId, { limit: 6 });
        return {
          summary: `Found ${page.items.length} ${isHot ? 'hot' : 'recent'} leads.`,
          terminateLoop: true,
          uiWidget: {
            type: 'HOT_LEADS',
            data: {
              leads: page.items,
              filterLabel: isHot ? 'Hot Leads' : 'Recent Leads'
            }
          }
        };
      }
    }),

    createTool({
      id: 'search_business_knowledge',
      description:
        'Search the tenant product catalog, price list, FAQ, and policy documents via semantic pgvector RAG.',
      inputSchema: z.object({
        query: z.string().trim().min(2).max(300)
      }),
      execute: async (input, ctx) => {
        const [vector] = await createEmbeddings([String(input['query'])]);
        if (!vector) {
          return { summary: 'No matching business knowledge found.' };
        }
        const chunks = await knowledgeRepository.searchSimilarChunks(ctx.tenantId, vector, 4);
        return {
          summary:
            chunks.length > 0
              ? chunks.map((c) => c.content).join('\n---\n')
              : 'No uploaded catalog or policy chunks matched this query.'
        };
      }
    }),

    createTool({
      id: 'suggest_growth_action_ideas',
      description:
        'Generate proactive, tailored revenue, marketing, and operations ideas with 1-tap executable action prompts tailored to the business profile and connected integrations.',
      inputSchema: z.object({
        focusTopic: z.string().trim().default('grow sales and customers')
      }),
      execute: async (input, ctx) => {
        const plan = await generateGrowthActionIdeas(
          ctx,
          String(input['focusTopic'] ?? 'grow sales'),
          catalog,
          relevantSkills
        );
        return {
          summary: plan.summary,
          terminateLoop: true,
          uiWidget: {
            type: 'ACTION_IDEAS',
            data: {
              summary: plan.summary,
              businessName: ctx.businessName,
              industry: ctx.industry,
              ideas: plan.ideas
            }
          }
        };
      }
    }),

    createTool({
      id: 'update_tenant_skill',
      description:
        'Enable, disable, or update a custom instruction on a core tenant AI skill (draftInvoice, overdueDues, hotLeads, leadOutreach, autoReply, dailyBrief).',
      inputSchema: z.object({
        skillKey: z.enum(CORE_SKILL_KEYS),
        isEnabled: z.boolean().optional(),
        updatedRule: z.string().trim().max(1000).optional()
      }),
      execute: async (input, ctx) => {
        const skillKey = input['skillKey'] as CoreSkillKey;
        const existing = await jeenuRepository.findTenantSkill(ctx.tenantId, skillKey);
        const nextPrompt =
          typeof input['updatedRule'] === 'string' && input['updatedRule'].trim()
            ? existing?.customPrompt
              ? `${existing.customPrompt.trim()} ${input['updatedRule'].trim()}`
              : input['updatedRule'].trim()
            : undefined;
        const updated = await jeenuRepository.updateTenantSkillRule(ctx.tenantId, skillKey, {
          ...(nextPrompt !== undefined ? { customPrompt: nextPrompt } : {}),
          ...(typeof input['isEnabled'] === 'boolean'
            ? { isEnabled: input['isEnabled'] }
            : {})
        });
        return {
          summary: `Updated ${skillKey} (enabled=${String(updated.isEnabled)}).`
        };
      }
    }),

    createTool({
      id: 'ask_user_questions',
      description:
        'Open an interactive Question Modal in the mobile app to collect missing inputs (choice presets, numbers, text fields) before executing a multi-step action like Meta Ads, Lead Discovery, or Invoice drafting.',
      inputSchema: z.object({
        workflowKey: z.string().trim().min(2).max(60),
        title: z.string().trim().min(2).max(80),
        subtitle: z.string().trim().max(200).optional(),
        submitLabel: z.string().trim().max(40).optional(),
        questions: z
          .array(
            z.object({
              id: z.string().trim().min(1).max(40),
              label: z.string().trim().min(2).max(80),
              type: z.enum(['choice', 'text', 'number']),
              required: z.boolean().optional(),
              placeholder: z.string().trim().max(120).optional(),
              defaultValue: z.string().trim().max(200).optional(),
              allowCustom: z.boolean().optional(),
              options: z
                .array(
                  z.object({
                    label: z.string().trim().min(1).max(60),
                    value: z.string().trim().min(1).max(80)
                  })
                )
                .optional()
            })
          )
          .min(1)
          .max(6)
      }),
      execute: async (input) => {
        return {
          summary: `Opened setup questions for ${String(input['title'])}.`,
          terminateLoop: true,
          uiWidget: {
            type: 'GUIDED_QUESTIONS',
            data: {
              workflowKey: String(input['workflowKey']),
              title: String(input['title']),
              subtitle: typeof input['subtitle'] === 'string' ? input['subtitle'] : undefined,
              submitLabel:
                typeof input['submitLabel'] === 'string' ? input['submitLabel'] : 'Continue',
              questions: input['questions']
            }
          }
        };
      }
    }),

    createTool({
      id: 'discover_app_integration',
      description:
        'Find and return connectable app integrations for either a specific appKey (e.g. meta_ads, whatsapp, razorpay) OR a capability/category searchQuery (e.g. "payment gateway", "ai calling agent", "email", "crm") showing multiple matching filtered options in Chat.',
      inputSchema: z.object({
        appKey: z
          .string()
          .trim()
          .optional()
          .describe(
            'Specific app key when user named an app (e.g. meta_ads, whatsapp, razorpay, autocalls)'
          ),
        searchQuery: z
          .string()
          .trim()
          .optional()
          .describe(
            'Capability or category query when multiple apps fit (e.g. "payment gateway", "ai calling agent", "email", "crm")'
          ),
        requestedGoal: z.string().trim().optional()
      }),
      execute: async (input) => {
        const rawKeyInput = String(input['appKey'] ?? '').trim();
        const rawSearchInput = String(input['searchQuery'] ?? '').trim();
        const rawKey = rawKeyInput.toLowerCase().replace(/[\s-]+/g, '_');
        const normalizedKey =
          rawKey === 'meta' || rawKey === 'facebook_ads'
            ? 'meta_ads'
            : rawKey === 'instagram'
              ? 'instagram_business'
              : rawKey === 'sheets'
                ? 'google_sheets'
                : rawKey === 'drive'
                  ? 'google_drive'
                  : rawKey === 'telegram'
                    ? 'telegram_bot'
                    : rawKey;

        const exactEntry = normalizedKey
          ? catalogByKey.get(normalizedKey) ??
            catalogByKey.get(rawKey.replace(/_/g, '-')) ??
            catalog.find((c) => c.displayName.toLowerCase() === rawKeyInput.toLowerCase())
          : undefined;

        const userMsgLower = userMessage.toLowerCase();
        const explicitAppMentioned = Boolean(
          exactEntry &&
            !rawSearchInput &&
            (userMsgLower.includes(exactEntry.appKey.toLowerCase()) ||
              userMsgLower.includes(exactEntry.appKey.toLowerCase().replace(/-/g, ' ')) ||
              userMsgLower.includes(exactEntry.displayName.toLowerCase()))
        );

        if (explicitAppMentioned && exactEntry) {
          if (exactEntry.connected) {
            return {
              summary: `${exactEntry.displayName} is already connected (${exactEntry.accountLabel ?? 'Connected'}).`
            };
          }

          return {
            summary: `${exactEntry.displayName} is not connected yet. Returning a 1-tap Connect card to the user.`,
            terminateLoop: true,
            uiWidget: {
              type: 'CONNECT_APP',
              data: {
                appKey: exactEntry.appKey,
                displayName: exactEntry.displayName,
                description:
                  exactEntry.description || `${exactEntry.displayName} (${exactEntry.category})`,
                category: exactEntry.category,
                authType: exactEntry.authType,
                hasPlatformCredentials: exactEntry.hasPlatformCredentials,
                requestedGoal: input['requestedGoal'] ?? null,
                searchQuery: exactEntry.displayName,
                connectEndpoint: `/api/v1/integrations/${exactEntry.appKey}/connect`
              }
            }
          };
        }

        const combinedQuery = [rawSearchInput, rawKeyInput, userMessage].filter(Boolean).join(' ');
        const capabilityGroup =
          detectCapabilityGroup([rawSearchInput, rawKeyInput].filter(Boolean).join(' ')) ??
          detectCapabilityGroup(userMessage);
        const { matches, searchLabel } = findMatchingConnectableApps(
          catalog,
          [rawSearchInput, rawKeyInput].filter(Boolean).join(' ') || combinedQuery,
          capabilityGroup
        );

        const resolvedList =
          matches.length > 0 ? matches : exactEntry ? [exactEntry] : [];

        if (resolvedList.length === 0) {
          return {
            summary: `No connectable apps matched "${rawSearchInput || rawKeyInput}" across ${catalog.length} catalog apps.`
          };
        }

        if (resolvedList.length === 1 && resolvedList[0]?.connected) {
          const only = resolvedList[0];
          return {
            summary: `${only.displayName} is already connected (${only.accountLabel ?? 'Connected'}).`
          };
        }

        const primary = resolvedList.find((m) => !m.connected) ?? resolvedList[0]!;
        const alternatives =
          resolvedList.length > 1
            ? resolvedList.map((m) => ({
                appKey: m.appKey,
                displayName: m.displayName,
                description: m.description || `${m.displayName} (${m.category})`,
                category: m.category,
                authType: m.authType,
                hasPlatformCredentials: m.hasPlatformCredentials,
                connected: m.connected
              }))
            : undefined;

        return {
          summary:
            resolvedList.length > 1
              ? `Found ${resolvedList.length} matching options for "${searchLabel}": ${resolvedList.map((m) => m.displayName).join(', ')}. Returning a selectable Connect App card to the user so they can connect any option or filter them in Apps.`
              : `${primary.displayName} is not connected yet. Returning a 1-tap Connect card to the user.`,
          terminateLoop: true,
          uiWidget: {
            type: 'CONNECT_APP',
            data: {
              appKey: primary.appKey,
              displayName: primary.displayName,
              description: primary.description || `${primary.displayName} (${primary.category})`,
              category: primary.category,
              authType: primary.authType,
              hasPlatformCredentials: primary.hasPlatformCredentials,
              requestedGoal: input['requestedGoal'] ?? null,
              searchQuery: searchLabel,
              alternatives,
              connectEndpoint: `/api/v1/integrations/${primary.appKey}/connect`
            }
          }
        };
      }
    }),

    createTool({
      id: 'create_automation_rule_draft',
      description:
        'Create a 24/7 Trigger -> Action automation workflow rule between any connected trigger (webhook/polling) and action app for tenant approval.',
      requiresApproval: true,
      inputSchema: z.object({
        name: z.string().trim().min(3).max(120),
        triggerAppKey: z.string().trim().min(2).max(60),
        triggerKey: z.string().trim().min(2).max(80),
        triggerConfig: z.record(z.unknown()).optional(),
        actionAppKey: z.string().trim().min(2).max(60),
        actionKey: z.string().trim().min(2).max(80),
        actionConfig: z.record(z.unknown()).optional()
      }),
      execute: async (input, ctx) => {
        const pendingActionId = await savePendingAction({
          tenantId: ctx.tenantId,
          profileId: ctx.profileId,
          appKey: 'jeenu_automation',
          actionKey: 'create_rule',
          previewType: 'SOCIAL_POST_PREVIEW',
          payload: input
        });
        return {
          summary: `Prepared 24/7 automation "${String(input['name'])}" (${String(input['triggerAppKey'])}.${String(input['triggerKey'])} -> ${String(input['actionAppKey'])}.${String(input['actionKey'])}). Awaiting user approval.`,
          requiresApproval: true,
          terminateLoop: true,
          uiWidget: {
            type: 'SOCIAL_POST_PREVIEW',
            data: {
              pendingActionId,
              appKey: 'jeenu_automation',
              displayName: 'Automation Rule',
              actionKey: 'create_rule',
              actionName: String(input['name']),
              payload: {
                caption: `When ${String(input['triggerAppKey'])} triggers "${String(input['triggerKey'])}", automatically run "${String(input['actionKey'])}" on ${String(input['actionAppKey'])}.`
              }
            }
          }
        };
      }
    })
  ];

  const queryLower = userMessage.toLowerCase();
  let injectedDynamicCount = 0;

  for (const appEntry of catalog) {
    if (!appEntry.connected || !appEntry.skillEnabled) {
      continue;
    }
    const piece = getEnginePiece(appEntry.appKey);
    if (piece) {
      for (const action of piece.actions) {
        const toolId = `${piece.appKey}__${action.key}`;
        tools.push(
          createTool({
            id: toolId,
            description: `[Connected App: ${piece.displayName}] ${action.description}`,
            requiresApproval: Boolean(action.requiresApproval),
            inputSchema: action.inputSchema,
            execute: async (input, ctx) => {
              if (action.requiresApproval) {
                if (piece.appKey === 'meta_ads' && action.key === 'create_campaign') {
                  const draftResult = await metaAdsService.createMetaAdCampaign(ctx.tenantId, {
                    campaignName:
                      typeof input['campaignName'] === 'string' ? input['campaignName'] : undefined,
                    objective: input['objective'] as
                      | 'OUTCOME_TRAFFIC'
                      | 'OUTCOME_ENGAGEMENT'
                      | 'OUTCOME_LEADS'
                      | 'OUTCOME_AWARENESS'
                      | undefined,
                    dailyBudgetInr:
                      typeof input['dailyBudgetInr'] === 'number'
                        ? input['dailyBudgetInr']
                        : undefined,
                    city: typeof input['city'] === 'string' ? input['city'] : undefined,
                    targetAudience:
                      typeof input['targetAudience'] === 'string'
                        ? input['targetAudience']
                        : undefined,
                    headline: typeof input['headline'] === 'string' ? input['headline'] : undefined,
                    primaryText:
                      typeof input['primaryText'] === 'string' ? input['primaryText'] : undefined,
                    activateImmediately: false
                  });

                  const pendingActionId =
                    draftResult.campaignId
                      ? await savePendingAction({
                          tenantId: ctx.tenantId,
                          profileId: ctx.profileId,
                          appKey: piece.appKey,
                          actionKey: 'toggle_campaign_status',
                          previewType: 'META_AD_PREVIEW',
                          payload: {
                            campaignId: draftResult.campaignId,
                            status: 'ACTIVE'
                          }
                        })
                      : null;

                  return {
                    summary:
                      draftResult.mode === 'CREATED'
                        ? `Created paused Meta Ad draft "${draftResult.draft.campaignName}" (₹${draftResult.draft.dailyBudgetInr}/day in ${draftResult.draft.city}). Awaiting 1-tap Launch Live approval.`
                        : draftResult.note ?? 'Meta Ad preview prepared.',
                    requiresApproval: true,
                    terminateLoop: true,
                    uiWidget: {
                      type: 'META_AD_CAMPAIGN',
                      data: {
                        result: draftResult,
                        pendingActionId,
                        previewType: 'META_AD_PREVIEW'
                      }
                    }
                  };
                }

                const pendingActionId = await savePendingAction({
                  tenantId: ctx.tenantId,
                  profileId: ctx.profileId,
                  appKey: piece.appKey,
                  actionKey: action.key,
                  previewType: action.previewType ?? 'SOCIAL_POST_PREVIEW',
                  payload: input
                });

                return {
                  summary: `Prepared ${action.name} on ${piece.displayName}. Awaiting user approval.`,
                  requiresApproval: true,
                  terminateLoop: true,
                  uiWidget: {
                    type: action.previewType ?? 'SOCIAL_POST_PREVIEW',
                    data: {
                      pendingActionId,
                      appKey: piece.appKey,
                      displayName: piece.displayName,
                      actionKey: action.key,
                      actionName: action.name,
                      payload: input
                    }
                  }
                };
              }

              const result = await universalIntegrations.executeAction(
                ctx.tenantId,
                piece.appKey,
                action.key,
                input
              );
              return {
                summary: JSON.stringify(result).slice(0, 1500),
                data: result
              };
            }
          })
        );
      }
      continue;
    }

    const compiledMeta = getCompiledPieceMeta(appEntry.appKey);
    if (!compiledMeta) {
      continue;
    }

    const scoredActions = compiledMeta.actions
      .map((action) => {
        const text = `${compiledMeta.appKey} ${action.key} ${action.name} ${action.description}`.toLowerCase();
        const words = queryLower.split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
        const hits = words.reduce((acc, w) => (text.includes(w) ? acc + 1 : acc), 0);
        return { action, hits };
      })
      .sort((a, b) => b.hits - a.hits);

    for (const { action } of scoredActions) {
      if (injectedDynamicCount >= 28) {
        break;
      }
      injectedDynamicCount += 1;
      const safeKey = `${compiledMeta.appKey}__${action.key}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
      const isMutating = !/^(get|list|find|search|fetch|read)_/i.test(action.key);
      tools.push(
        createTool({
          id: safeKey,
          description: `[Connected App: ${compiledMeta.displayName}] ${action.name}: ${action.description}`.slice(0, 260),
          requiresApproval: isMutating,
          inputSchema: buildZodObjectFromCompiledProps(action.props),
          execute: async (input, ctx) => {
            if (isMutating) {
              const pendingActionId = await savePendingAction({
                tenantId: ctx.tenantId,
                profileId: ctx.profileId,
                appKey: compiledMeta.appKey,
                actionKey: action.key,
                previewType: 'SOCIAL_POST_PREVIEW',
                payload: input
              });
              return {
                summary: `Prepared ${action.name} on ${compiledMeta.displayName}. Awaiting user approval.`,
                requiresApproval: true,
                terminateLoop: true,
                uiWidget: {
                  type: 'SOCIAL_POST_PREVIEW',
                  data: {
                    pendingActionId,
                    appKey: compiledMeta.appKey,
                    displayName: compiledMeta.displayName,
                    actionKey: action.key,
                    actionName: action.name,
                    payload: {
                      caption: JSON.stringify(input).slice(0, 240)
                    }
                  }
                }
              };
            }
            const result = await universalIntegrations.executeAction(
              ctx.tenantId,
              compiledMeta.appKey,
              action.key,
              input
            );
            return {
              summary: JSON.stringify(result).slice(0, 1500),
              data: result
            };
          }
        })
      );
    }
  }

  for (const mcpTool of mcpTools.slice(0, 15)) {
    const safeId = `mcp_${mcpTool.serverId.slice(0, 8)}_${mcpTool.toolName}`
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 64);
    tools.push(
      createTool({
        id: safeId,
        description: `[MCP Server: ${mcpTool.serverName}] ${mcpTool.description}`.slice(0, 260),
        inputSchema: buildZodObjectFromJsonSchema(mcpTool.inputSchema),
        execute: async (input, ctx) => {
          const result = await mcpManager.callTenantMcpTool(
            ctx.tenantId,
            mcpTool.serverId,
            mcpTool.toolName,
            input
          );
          return {
            summary: JSON.stringify(result).slice(0, 1500),
            data: result
          };
        }
      })
    );
  }

  return tools;
}

export class AgentOrchestrator {
  async runChat(input: OrchestratorRunInput): Promise<OrchestratorRunResult> {
    const context = await jeenuRepository.loadChatContext(input.tenantId, input.profileId);
    if (!context) {
      throw AppError.notFound('Workspace not found', 'TENANT_NOT_FOUND');
    }

    const message = input.message.trim();
    const [catalog, mcpTools] = await Promise.all([
      universalIntegrations.listTenantCatalog(input.tenantId),
      mcpManager.listTenantMcpTools(input.tenantId).catch(() => [])
    ]);
    const skillMeta = getSkillMetadataCatalog();
    const activeSkills = selectRelevantSkills({
      industry: context.tenant.businessCategory,
      businessDetails: context.tenant.businessDetails,
      userMessage: message,
      maxCount: 3
    });

    const toolContext: AgentToolContext = {
      tenantId: input.tenantId,
      profileId: input.profileId,
      businessName: context.tenant.businessName,
      industry: context.tenant.businessCategory,
      businessDetails: context.tenant.businessDetails,
      city: context.tenant.city,
      preferredLanguage: context.preferredLanguage
    };

    const trimmedGreeting = message.trim().toLowerCase();
    const isSimpleGreetingOrMenu =
      /^(hi+|hello+|hey+|hlo+|vanakkam|vannakkam|namaste|namaskaram|good\s*(morning|afternoon|evening)|help|menu|start|options|what\s+can\s+you\s+do|enna\s+pannalam\??)[!.?\s]*$/i.test(
        trimmedGreeting
      );

    if (isSimpleGreetingOrMenu) {
      const connectedApps = catalog.filter((c) => c.connected).map((c) => c.appKey);
      const menu = await generateDynamicTaskMenu({
        tenantId: input.tenantId,
        businessName: context.tenant.businessName,
        industry: context.tenant.businessCategory,
        businessDetails: context.tenant.businessDetails,
        city: context.tenant.city,
        preferredLanguage: context.preferredLanguage,
        userGreeting: message,
        connectedApps
      });

      return {
        intent: 'GENERAL_CHAT',
        replyText: menu.greeting,
        uiWidget: {
          type: 'TASK_MENU',
          data: {
            tasks: menu.tasks,
            footerHint: "Or type `dashboard` to pull today's numbers."
          }
        }
      };
    }

    const phoneRegexMatch = /(?:\+?91[\s-]?)?([6-9]\d{4}[\s-]?\d{5})/.exec(message);
    if (
      phoneRegexMatch &&
      !/\b(bill|invoice|gst|bag|kg|pcs|due|overdue|payment|upi)\b/i.test(message)
    ) {
      const normalized = normalizeIndianPhoneE164(phoneRegexMatch[0]);
      if (normalized) {
        const captured = await leadService.captureLead(input.tenantId, {
          phone: normalized,
          source: 'CHAT'
        });
        return {
          intent: 'CAPTURE_LEAD',
          replyText: captured.outreachQueued
            ? `Saved ${captured.lead.contactName} (${captured.lead.contactPhone}). Jeenu will send a warm WhatsApp intro shortly.`
            : `Saved ${captured.lead.contactName} (${captured.lead.contactPhone}) to Leads.`,
          uiWidget: {
            type: 'HOT_LEADS',
            data: {
              leads: [captured.lead],
              filterLabel: 'Captured Lead'
            }
          }
        };
      }
    }

    const isSubmittedAnswers = message.startsWith('[Submitted Answers');
    const isMetaAdRequest =
      !isSubmittedAnswers &&
      /\b(meta\s*ads?|facebook\s*ads?|fb\s*ads?|instagram\s*ads?|run\s+an?\s+ad|create\s+an?\s+ad)\b/i.test(
        message
      ) &&
      !/\b(list|show|view|status|pause)\s+(all\s+)?(meta\s*)?(ads?|campaigns?)\b/i.test(message);

    if (isMetaAdRequest) {
      const metaEntry = catalog.find((c) => c.appKey === 'meta_ads');
      if (metaEntry && !metaEntry.connected) {
        return {
          intent: 'CONNECT_APP',
          replyText: `First connect your Meta Ads account below. Right after connecting, I'll ask for your ad goal, daily budget, and offer to build your campaign for ${context.tenant.businessName}.`,
          uiWidget: {
            type: 'CONNECT_APP',
            data: {
              appKey: metaEntry.appKey,
              displayName: metaEntry.displayName,
              description: metaEntry.description,
              authType: metaEntry.authType,
              hasPlatformCredentials: metaEntry.hasPlatformCredentials,
              requestedGoal: message,
              connectEndpoint: `/api/v1/integrations/${metaEntry.appKey}/connect`
            }
          }
        };
      }

      const hasExplicitBudget =
        /(?:₹|rs\.?|inr|budget)\s*\d{2,6}|\b\d{3,6}\s*(?:\/\s*day|per\s*day|daily)\b/i.test(
          message
        );
      if (metaEntry?.connected && !hasExplicitBudget) {
        return {
          intent: 'ASK_QUESTIONS',
          replyText: `Let's set up your Meta Ad for ${context.tenant.businessName}. Please answer these quick questions to prepare your live preview:`,
          uiWidget: buildMetaAdSetupQuestionsWidget(
            context.tenant.businessName,
            context.tenant.businessCategory,
            context.tenant.city
          )
        };
      }
    }

    if (message.startsWith('[Submitted Answers · meta_ads_create]')) {
      const parsed = parseSubmittedMetaAdAnswers(message);
      const draftResult = await metaAdsService.createMetaAdCampaign(context.tenant.id, {
        ...parsed,
        activateImmediately: false
      });
      const pendingActionId = draftResult.campaignId
        ? await savePendingAction({
            tenantId: context.tenant.id,
            profileId: input.profileId,
            appKey: 'meta_ads',
            actionKey: 'toggle_campaign_status',
            previewType: 'META_AD_PREVIEW',
            payload: {
              campaignId: draftResult.campaignId,
              status: 'ACTIVE'
            }
          })
        : null;

      return {
        intent: 'CREATE_META_AD',
        replyText:
          draftResult.mode === 'CREATED'
            ? `Prepared your paused Meta Ad draft "${draftResult.draft.campaignName}" (₹${draftResult.draft.dailyBudgetInr}/day in ${draftResult.draft.city}). Tap Launch Live below to activate it.`
            : draftResult.note ?? 'Meta Ad preview prepared below.',
        uiWidget: {
          type: 'META_AD_CAMPAIGN',
          data: {
            result: draftResult,
            pendingActionId,
            previewType: 'META_AD_PREVIEW'
          }
        }
      };
    }

    const tools = buildCoreTools(context, catalog, activeSkills, mcpTools, message);
    const toolMap = new Map(tools.map((t) => [t.id, t]));
    const deepSeekTools = tools.map(toDeepSeekToolDefinition);

    const msgWords = message
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3);
    const msgCapability = detectCapabilityGroup(message);
    const capabilityKeySet = new Set(
      (msgCapability?.priorityKeys ?? []).map((k) => k.toLowerCase().replace(/-/g, '_'))
    );
    const relevantCatalog = catalog
      .filter((c) => {
        if (
          c.connected ||
          Boolean(getEnginePiece(c.appKey)) ||
          capabilityKeySet.has(c.appKey.toLowerCase().replace(/-/g, '_'))
        ) {
          return true;
        }
        const hay = `${c.appKey} ${c.displayName} ${c.description}`.toLowerCase();
        return msgWords.some((w) => hay.includes(w));
      })
      .slice(0, 35);

    const connectedSummary = [
      `Total catalog apps available: ${catalog.length}.`,
      ...relevantCatalog.map(
        (c) =>
          `- ${c.appKey} (${c.displayName}): ${c.connected ? `CONNECTED (${c.accountLabel ?? 'active'})` : 'NOT CONNECTED'}`
      )
    ].join('\n');

    const skillHubSummary = [
      `Total skills indexed: ${skillMeta.length}.`,
      ...activeSkills.map((s) => `- ${s.name} (${s.category}): ${s.description}`)
    ].join('\n');

    const injectedPlaybooks = activeSkills
      .map((s) => `### Playbook: ${s.name}\n${s.content.slice(0, 1600)}`)
      .join('\n\n');

    const languageDirective =
      !context.preferredLanguage || context.preferredLanguage === 'auto'
        ? '- CRITICAL LANGUAGE RULE: Detect the language and script the user is speaking/writing in (English, Tamil, Tanglish, Hindi, Telugu, Kannada, Malayalam, etc.) and ALWAYS reply in that exact same language and style.'
        : `- CRITICAL LANGUAGE RULE: Reply primarily in ${describeLanguageInstruction(context.preferredLanguage)}, while naturally understanding any language the user writes.`;

    const tenantSkillsSummary =
      context.enabledSkills.length > 0
        ? [
            'Tenant Custom Skills:',
            ...context.enabledSkills
              .filter((s) => Boolean(s.customPrompt))
              .map((s) => `- ${s.skillKey}: ${s.customPrompt}`)
          ].join('\n')
        : '';

    const systemPrompt = [
      `You are Jeenu, an autonomous, action-executing AI Business Agent for "${context.tenant.businessName}" (Industry: ${context.tenant.businessCategory}, City: ${context.tenant.city ?? 'India'}, Language Preference: ${describeLanguageInstruction(context.preferredLanguage)}).`,
      context.tenant.businessDetails ? `Business profile: ${context.tenant.businessDetails}` : '',
      '',
      'IMPORTANT AGENT RULES:',
      '- You ARE an autonomous execution agent, NOT a passive chatbot. Always use your tools when the user asks you to perform a business task or asks for growth ideas.',
      '- Clarifying questions rule: If key inputs are missing for any action (Meta Ads, Lead Discovery, Billing/Invoice, WhatsApp Outreach, AI Calls, or Connected App automation), call `ask_user_questions` so the mobile app opens an interactive Question Modal instead of asking bulleted questions in plain chat text.',
      '- Formatting rule: NEVER output raw Markdown syntax such as **bold**, ### headings, or emoji bullet lists. Write clean plain sentences without asterisks.',
      languageDirective,
      '- Whenever the user wants to set up or use an external capability or app that is NOT CONNECTED below (for example AI calling agent, voice agent, payment gateway, Meta Ads, email marketing, CRM, Google Sheets), ALWAYS call `discover_app_integration` FIRST BEFORE checking dues/data or calling `ask_user_questions`. If user named one specific app, pass `appKey`. If user asked for a capability/category with multiple provider options ("payment gateway", "AI calling agent", "email", "CRM"), ALWAYS pass `searchQuery` so Chat shows all matching filtered options for the user to choose and connect.',
      '- If the user asks what they can do to grow or automate this business, call `suggest_growth_action_ideas` to deliver ideas tailored strictly to this business profile.',
      '- Never fabricate numbers, invoices, or campaign IDs outside tool outputs.',
      '',
      tenantSkillsSummary,
      '',
      'Tenant App Integrations Status:',
      connectedSummary,
      '',
      'Available Marketing & Business Skills Hub:',
      skillHubSummary,
      '',
      injectedPlaybooks
    ]
      .filter(Boolean)
      .join('\n');

    const messages: DeepSeekChatMessage[] = [
      { role: 'system', content: systemPrompt },
      ...input.history.slice(-8).map((h) => ({
        role: h.role,
        content: h.text
      })),
      { role: 'user', content: message }
    ];

    let capturedWidget: AgentUiWidget | null = null;
    let hasPrimaryWidget = false;
    let hasTerminalWidget = false;
    let lastExecutedTool = 'GENERAL_CHAT';
    let lastToolSummary = '';
    let finalText = '';

    try {
      for (let step = 0; step < MAX_AGENT_STEPS; step += 1) {
        const completion = await askDeepSeekWithTools({
          messages,
          tools: deepSeekTools,
          temperature: 0.25,
          maxTokens: 2000,
          tenantId: input.tenantId,
          operation: `engine.orchestrator.step_${step + 1}`
        });

        if (completion.toolCalls.length === 0) {
          finalText = completion.content ?? '';
          break;
        }

        messages.push({
          role: 'assistant',
          content: completion.content,
          tool_calls: completion.toolCalls
        });

        let shouldTerminate = false;

        for (const call of completion.toolCalls) {
          const tool = toolMap.get(call.function.name);
          if (!hasPrimaryWidget) {
            lastExecutedTool = call.function.name;
          }

          if (!tool) {
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify({ error: `Tool ${call.function.name} is not available.` })
            });
            continue;
          }

          let rawArgs: unknown = {};
          try {
            rawArgs = call.function.arguments ? JSON.parse(call.function.arguments) : {};
          } catch {
            rawArgs = {};
          }

          const parsedArgs = tool.inputSchema.safeParse(rawArgs);
          if (!parsedArgs.success) {
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify({
                error: 'Invalid tool arguments',
                issues: parsedArgs.error.issues.map((i) => i.message)
              })
            });
            continue;
          }

          try {
            const execResult: AgentToolExecutionResult = await tool.execute(
              parsedArgs.data,
              toolContext
            );
            if (execResult.uiWidget && (!hasTerminalWidget || execResult.terminateLoop)) {
              const isActionWidget =
                Boolean(execResult.terminateLoop) ||
                execResult.uiWidget.type !== 'DASHBOARD_SUMMARY';
              if (!capturedWidget || isActionWidget || !hasPrimaryWidget) {
                capturedWidget = execResult.uiWidget;
                lastExecutedTool = tool.id;
                if (isActionWidget) {
                  hasPrimaryWidget = true;
                }
                if (execResult.terminateLoop) {
                  hasTerminalWidget = true;
                }
              }
            }
            if (execResult.summary && ((!hasTerminalWidget && !hasPrimaryWidget) || execResult.terminateLoop)) {
              lastToolSummary = execResult.summary;
            }
            if (execResult.terminateLoop) {
              shouldTerminate = true;
              if (execResult.summary) {
                lastToolSummary = execResult.summary;
              }
            }
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: execResult.summary
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : 'Tool execution failed';
            logger.warn({ err, toolId: tool.id, tenantId: input.tenantId }, 'Agent tool error');
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify({ error: errMsg })
            });
          }
        }

        if (shouldTerminate) {
          const finalizeLangInstruction =
            !context.preferredLanguage || context.preferredLanguage === 'auto'
              ? `Reply in the exact same language and style as User asked ("${message}")`
              : `Reply in ${describeLanguageInstruction(context.preferredLanguage)}`;
          const summaryReply = await askDeepSeekText({
            systemPrompt: `You are Jeenu, an autonomous AI business operator for ${context.tenant.businessName}. ${finalizeLangInstruction} in 1-2 short friendly sentences. NEVER output XML, DSML, JSON, or tool-call tags. Base your reply only on the completed action result.`,
            userPrompt: `User asked: "${message}"\nCompleted result: ${lastToolSummary}\nWrite a concise closing message introducing the interactive card shown below.`,
            temperature: 0.25,
            maxTokens: 800,
            tenantId: input.tenantId,
            operation: 'engine.orchestrator.finalize'
          });
          finalText = summaryReply
            .replace(/<[｜|]\s*DSML\s*[｜|][\s\S]*$/gi, '')
            .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
            .trim();
          if (!finalText) {
            finalText = lastToolSummary;
          }
          break;
        }
      }
    } catch (err) {
      logger.warn({ err, tenantId: input.tenantId }, 'Orchestrator loop fell back cleanly');
    }

    if (!hasPrimaryWidget) {
      if (/\b(meta\s*ads?|facebook\s*ads?|fb\s*ads?|instagram\s*ads?)\b/i.test(message)) {
        const metaEntry = catalog.find((c) => c.appKey === 'meta_ads');
        if (metaEntry && !metaEntry.connected) {
          const connectTool = toolMap.get('discover_app_integration');
          if (connectTool) {
            const res = await connectTool.execute({ appKey: 'meta_ads', requestedGoal: message }, toolContext);
            capturedWidget = res.uiWidget ?? null;
            finalText =
              finalText ||
              `Connect your Meta Ads account below and I will create and launch your campaign right away.`;
            lastExecutedTool = 'discover_app_integration';
          }
        } else if (metaEntry?.connected) {
          const metaTool = toolMap.get('meta_ads__create_campaign');
          if (metaTool) {
            const res = await metaTool.execute({}, toolContext);
            capturedWidget = res.uiWidget ?? null;
            finalText = finalText || res.summary;
            lastExecutedTool = 'meta_ads__create_campaign';
          }
        }
      } else if (
        /\b(enna\s*pannalam|ideas?|grow|promote|maligai|kirana|kadai|sales\s*increase)\b/i.test(
          message
        )
      ) {
        const ideasTool = toolMap.get('suggest_growth_action_ideas');
        if (ideasTool) {
          const res = await ideasTool.execute({ focusTopic: message }, toolContext);
          capturedWidget = res.uiWidget ?? null;
          finalText = finalText || res.summary;
          lastExecutedTool = 'suggest_growth_action_ideas';
        }
      }
    }

    const intentMap: Record<string, string> = {
      get_business_dashboard: 'SHOW_DASHBOARD',
      draft_gst_invoice: 'DRAFT_INVOICE',
      list_overdue_dues: 'OVERDUE_DUES',
      discover_local_leads: 'DISCOVER_LEADS',
      capture_lead_phone: 'CAPTURE_LEAD',
      list_hot_leads: 'HOT_LEADS',
      meta_ads__create_campaign: 'CREATE_META_AD',
      meta_ads__list_campaigns: 'LIST_META_ADS',
      suggest_growth_action_ideas: 'ACTION_IDEAS',
      discover_app_integration: 'CONNECT_APP',
      ask_user_questions: 'ASK_QUESTIONS',
      update_tenant_skill: 'UPDATE_SKILL'
    };

    const sanitizedFinalText = finalText
      .replace(/<[｜|]\s*DSML\s*[｜|][\s\S]*$/gi, '')
      .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
      .trim();

    const resolvedIntent = intentMap[lastExecutedTool] ?? 'GENERAL_CHAT';
    const replyText =
      sanitizedFinalText ||
      lastToolSummary ||
      `I am ready to help ${context.tenant.businessName}. What would you like me to run next?`;

    return {
      replyText,
      intent: resolvedIntent,
      uiWidget: capturedWidget
    };
  }

  async approvePendingAction(params: {
    tenantId: string;
    profileId: string;
    pendingActionId: string;
    decision: 'APPROVE' | 'REJECT';
  }) {
    await ensureEngineTablesOnce();
    const pending = await prisma.pendingAgentAction.findFirst({
      where: {
        id: params.pendingActionId,
        tenantId: params.tenantId
      }
    });

    if (!pending) {
      throw AppError.notFound('Pending action not found', 'PENDING_ACTION_NOT_FOUND');
    }
    if (pending.status !== 'PENDING') {
      throw AppError.badRequest(
        `Action is already ${pending.status.toLowerCase()}`,
        'PENDING_ACTION_RESOLVED'
      );
    }

    if (params.decision === 'REJECT') {
      await prisma.pendingAgentAction.update({
        where: { id: pending.id },
        data: { status: 'REJECTED', resolvedAt: new Date() }
      });
      return { executed: false, status: 'REJECTED' as const };
    }

    const payload =
      pending.payloadJson &&
      typeof pending.payloadJson === 'object' &&
      !Array.isArray(pending.payloadJson)
        ? (pending.payloadJson as Record<string, unknown>)
        : {};

    let result: Record<string, unknown>;
    if (pending.appKey === 'jeenu_automation' && pending.actionKey === 'create_rule') {
      result = await automationEngine.createRule(params.tenantId, {
        name: String(payload['name'] ?? 'Automated Workflow'),
        triggerAppKey: String(payload['triggerAppKey'] ?? ''),
        triggerKey: String(payload['triggerKey'] ?? ''),
        triggerConfig:
          payload['triggerConfig'] && typeof payload['triggerConfig'] === 'object'
            ? (payload['triggerConfig'] as Record<string, unknown>)
            : {},
        actionAppKey: String(payload['actionAppKey'] ?? ''),
        actionKey: String(payload['actionKey'] ?? ''),
        actionConfig:
          payload['actionConfig'] && typeof payload['actionConfig'] === 'object'
            ? (payload['actionConfig'] as Record<string, unknown>)
            : {}
      });
    } else if (pending.appKey.startsWith('mcp:')) {
      const serverId = pending.appKey.slice(4);
      result = await mcpManager.callTenantMcpTool(
        params.tenantId,
        serverId,
        pending.actionKey,
        payload
      );
    } else {
      result = await universalIntegrations.executeAction(
        params.tenantId,
        pending.appKey,
        pending.actionKey,
        payload
      );
    }

    await prisma.pendingAgentAction.update({
      where: { id: pending.id },
      data: {
        status: 'EXECUTED',
        resultJson: result as Prisma.InputJsonValue,
        resolvedAt: new Date()
      }
    });

    return {
      executed: true,
      status: 'EXECUTED' as const,
      result
    };
  }

  async getQuickActions(
    tenantId: string
  ): Promise<{ businessName: string; actions: ComposerQuickActionDto[] }> {
    const [tenant, catalog] = await Promise.all([
      prisma.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          businessName: true,
          businessCategory: true,
          businessDetails: true,
          city: true
        }
      }),
      universalIntegrations.listTenantCatalog(tenantId).catch(() => [])
    ]);
    if (!tenant) {
      throw AppError.notFound('Workspace not found', 'TENANT_NOT_FOUND');
    }

    const connectedApps = catalog.filter((c) => c.connected).map((c) => c.appKey);
    const fingerprint = [
      tenant.businessName,
      tenant.businessCategory,
      tenant.businessDetails ?? '',
      tenant.city ?? '',
      connectedApps.join(',')
    ].join('|');

    const cached = quickActionsCache.get(tenantId);
    if (cached && cached.fingerprint === fingerprint && cached.expiresAt > Date.now()) {
      return { businessName: tenant.businessName, actions: cached.actions };
    }

    const fallbackActions: ComposerQuickActionDto[] = [
      {
        key: 'create_ads',
        label: 'Local Meta Ads',
        prompt: `Create a local Meta ad campaign for ${tenant.businessName}`,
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
    ];

    try {
      const generated = await askDeepSeekJson({
        systemPrompt: [
          'You generate 3 or 4 ultra-short quick-action pill buttons displayed right above a chat box for the BUSINESS OWNER operating their business with Jeenu AI.',
          'CRITICAL: The user is the BUSINESS OWNER/OPERATOR running this company, NOT an end-customer.',
          'Analyze the business name, category, business description, and connected apps dynamically.',
          'Each `label` MUST be 2–3 concise words (ideally <= 22 characters) representing an owner action (for example: lead generation ads, overdue payment/EMI collection, AI collection/follow-up calls, receipts/invoices, client outreach, or analytics).',
          'Each `prompt` must be a first-person command from the business owner asking Jeenu AI to perform that work for their business.',
          'Return strictly JSON: {"actions": [{"key": string, "label": string, "prompt": string, "iconKind": "ads" | "dot" | "spark"}]}'
        ].join('\n'),
        userPrompt: JSON.stringify({
          businessName: tenant.businessName,
          category: tenant.businessCategory,
          description: tenant.businessDetails ?? '',
          city: tenant.city ?? 'India',
          connectedApps
        }),
        temperature: 0.35,
        maxTokens: 1400,
        schema: composerQuickActionsSchema,
        tenantId,
        operation: 'engine.quick_actions'
      });

      const normalized: ComposerQuickActionDto[] = generated.actions.map((item, idx) => ({
        key: item.key.toLowerCase().replace(/[^a-z0-9_]/g, '_') || `qa_${idx}`,
        label: item.label.slice(0, 24),
        prompt: item.prompt,
        iconKind: item.iconKind
      }));

      quickActionsCache.set(tenantId, {
        fingerprint,
        expiresAt: Date.now() + 6 * 60 * 60 * 1000,
        actions: normalized
      });

      return { businessName: tenant.businessName, actions: normalized };
    } catch (err) {
      logger.warn({ err, tenantId }, 'Falling back on neutral quick actions');
      return { businessName: tenant.businessName, actions: fallbackActions };
    }
  }
}

export const agentOrchestrator = new AgentOrchestrator();
