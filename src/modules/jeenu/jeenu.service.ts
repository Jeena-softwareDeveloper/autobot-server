import { z } from 'zod';
import { normalizeIndianPhoneE164 } from '../../integrations/serperClient.js';
import { askDeepSeekJson, askDeepSeekText } from '../../lib/deepseek.js';
import { AppError } from '../../utils/appError.js';
import { formatPaiseToInr } from '../../utils/upi.js';
import { billingService } from '../billing/billing.service.js';
import { leadService } from '../leads/lead.service.js';
import { recoveryService } from '../recovery/recovery.service.js';
import {
  metaAdsService,
  type MetaAdCampaignResult,
  type MetaAdObjective
} from '../tenants/metaAds.service.js';
import { tenantService, type TenantDashboardSummary } from '../tenants/tenant.service.js';
import { jeenuRepository, type JeenuChatContextData } from './jeenu.repository.js';
import type { JeenuChatInput, JeenuChatMessageInput } from './jeenu.validation.js';
import {
  CORE_SKILL_KEYS,
  formatTenantSkill,
  type CoreSkillKey
} from './skillGenerator.service.js';

export type JeenuIntent =
  | 'GENERAL_CHAT'
  | 'SHOW_DASHBOARD'
  | 'DRAFT_INVOICE'
  | 'OVERDUE_DUES'
  | 'HOT_LEADS'
  | 'DISCOVER_LEADS'
  | 'CAPTURE_LEAD'
  | 'CREATE_META_AD'
  | 'LIST_META_ADS'
  | 'UPDATE_SKILL';

export type DetectedLanguage = 'en' | 'ta' | 'tanglish' | 'hi';

export interface DashboardSummaryWidgetData {
  summary: TenantDashboardSummary;
  leadsTodayCount: number;
  billedTodayPaise: string;
  overdueTotalPaise: string;
  overdueCount: number;
  collectedTodayPaise: string;
  metaConnected: boolean;
  whatsappConnected: boolean;
  upiConnected: boolean;
}

export interface InvoiceDraftWidgetData {
  draft: Awaited<ReturnType<typeof billingService.parseVoiceToInvoice>>;
}

export interface OverdueDuesWidgetData {
  dues: Awaited<ReturnType<typeof recoveryService.listDues>>['items'];
  overdueTotalPaise: string;
  overdueCount: number;
}

export interface HotLeadsWidgetData {
  leads: Awaited<ReturnType<typeof leadService.listLeads>>['items'];
  filterLabel: string;
}

export interface MetaAdCampaignWidgetData {
  result: MetaAdCampaignResult;
}

export type JeenuUiWidget =
  | {
      type: 'DASHBOARD_SUMMARY';
      data: DashboardSummaryWidgetData;
    }
  | {
      type: 'INVOICE_DRAFT';
      data: InvoiceDraftWidgetData;
    }
  | {
      type: 'OVERDUE_DUES';
      data: OverdueDuesWidgetData;
    }
  | {
      type: 'HOT_LEADS';
      data: HotLeadsWidgetData;
    }
  | {
      type: 'META_AD_CAMPAIGN';
      data: MetaAdCampaignWidgetData;
    };

export interface JeenuChatResponse {
  replyText: string;
  intent: JeenuIntent;
  uiWidget: JeenuUiWidget | null;
}

const intentRouterOutputSchema = z.object({
  intent: z.enum([
    'GENERAL_CHAT',
    'SHOW_DASHBOARD',
    'DRAFT_INVOICE',
    'OVERDUE_DUES',
    'HOT_LEADS',
    'DISCOVER_LEADS',
    'CAPTURE_LEAD',
    'CREATE_META_AD',
    'LIST_META_ADS',
    'UPDATE_SKILL'
  ]),
  detectedLanguage: z.enum(['en', 'ta', 'tanglish', 'hi']).optional(),
  discoverParams: z
    .object({
      category: z.string().trim().min(2).max(120),
      city: z.string().trim().min(2).max(120),
      limit: z.coerce.number().int().min(1).max(50).optional()
    })
    .nullable()
    .optional(),
  captureParams: z
    .object({
      phone: z.string().trim().min(7).max(25),
      name: z.string().trim().min(1).max(160).optional(),
      notes: z.string().trim().max(1000).optional()
    })
    .nullable()
    .optional(),
  metaAdParams: z
    .object({
      campaignName: z.string().trim().min(2).max(120).optional(),
      objective: z
        .enum([
          'OUTCOME_TRAFFIC',
          'OUTCOME_ENGAGEMENT',
          'OUTCOME_LEADS',
          'OUTCOME_AWARENESS'
        ])
        .optional(),
      dailyBudgetInr: z.coerce.number().min(100).max(500000).optional(),
      city: z.string().trim().min(2).max(120).optional(),
      targetAudience: z.string().trim().min(2).max(160).optional(),
      headline: z.string().trim().min(2).max(100).optional(),
      primaryText: z.string().trim().min(5).max(500).optional(),
      activateNow: z.boolean().optional()
    })
    .nullable()
    .optional(),
  skillUpdate: z
    .object({
      skillKey: z.enum(CORE_SKILL_KEYS),
      updatedRule: z.string().trim().min(1).max(1000).optional(),
      enableSkill: z.boolean().optional()
    })
    .nullable()
    .optional()
});

type IntentRouterOutput = z.infer<typeof intentRouterOutputSchema>;

const SKILL_DISPLAY_LABELS: Record<CoreSkillKey, string> = {
  dailyBrief: 'Daily Dashboard Brief',
  draftInvoice: 'GST Invoice Drafting',
  overdueDues: 'Overdue Dues & Recovery',
  hotLeads: 'Hot Leads Tracker',
  leadOutreach: 'Auto Lead Outreach (WhatsApp)',
  autoReply: 'WhatsApp Auto-Reply'
};

function extractPhoneCandidateFromMessage(message: string): {
  phone: string;
  name?: string;
  notes?: string;
} | null {
  const looksLikeInvoiceOrDues =
    /\b(bill|invoice|gst|bag|kg|pcs|piece|qty|rate|amount|due|overdue|payment|upi|receipt)\b/i.test(
      message
    );
  if (looksLikeInvoiceOrDues) {
    return null;
  }

  const phoneRegex = /(?:\+?91[\s-]?)?([6-9]\d{4}[\s-]?\d{5})/;
  const match = phoneRegex.exec(message);
  if (!match) {
    return null;
  }

  const normalized = normalizeIndianPhoneE164(match[0]);
  if (!normalized) {
    return null;
  }

  const remainder = message
    .replace(match[0], ' ')
    .replace(/\b(save|add|call|number|phone|lead|contact|missed|chat|from|note)\b/gi, ' ')
    .replace(/[,:-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const words = remainder.split(/\s+/).filter(Boolean);
  const name =
    words.length > 0 && words.length <= 4 ? words.join(' ').slice(0, 80) : undefined;
  const notes =
    words.length > 4 ? remainder.slice(0, 300) : undefined;

  return {
    phone: normalized,
    ...(name ? { name } : {}),
    ...(notes ? { notes } : {})
  };
}

function normalizeLanguageFallback(raw?: string | null): DetectedLanguage {
  const lowered = (raw ?? 'en').trim().toLowerCase();
  if (lowered.startsWith('ta')) {
    return 'ta';
  }
  if (lowered.startsWith('hi')) {
    return 'hi';
  }
  return 'en';
}

function formatConversationHistory(history: JeenuChatMessageInput[]): string {
  const recent = history.slice(-8);
  if (recent.length === 0) {
    return 'No prior messages in this thread.';
  }
  return recent
    .map((entry) => `${entry.role === 'user' ? 'User' : 'Jeenu'}: ${entry.text}`)
    .join('\n');
}

function summarizeEnabledSkills(context: JeenuChatContextData): string {
  if (context.enabledSkills.length === 0) {
    return 'No skills are currently enabled for this workspace.';
  }
  return context.enabledSkills
    .map((skill) => {
      const formatted = formatTenantSkill(skill);
      const rule = formatted.customPrompt ? ` — ${formatted.customPrompt}` : '';
      return `- [${formatted.category}] ${formatted.title}${rule}`;
    })
    .join('\n');
}

function isSkillEnabled(context: JeenuChatContextData, skillKey: CoreSkillKey): boolean {
  const explicit = context.allSkillFlags.find((item) => item.skillKey === skillKey);
  if (explicit) {
    return explicit.isEnabled;
  }
  if (context.allSkillFlags.length > 0) {
    return context.enabledSkills.some((item) => item.skillKey === skillKey);
  }
  return true;
}

function buildDisabledSkillMessage(
  language: DetectedLanguage,
  skillKey: CoreSkillKey,
  businessName: string
): string {
  const label = SKILL_DISPLAY_LABELS[skillKey];
  if (language === 'ta') {
    return `${businessName} கணக்கில் "${label}" skill இப்போது அணைக்கப்பட்டுள்ளது. இதை Skills பகுதியில் ஆன் செய்தால் நான் உடனே செயல்படுத்தி காட்டுவேன்.`;
  }
  if (language === 'tanglish') {
    return `${businessName} workspace la "${label}" skill ippo disable aagi irukku. Settings / Skills la enable panitingana naan udane run panni tharen.`;
  }
  if (language === 'hi') {
    return `${businessName} में "${label}" स्किल अभी बंद है। कृपया इसे Skills में चालू करें, फिर मैं तुरंत मदद कर दूँगा।`;
  }
  return `${label} is currently disabled for ${businessName}. You can enable it in Skills anytime, and I will run it for you right away.`;
}

function buildGeneralFallbackReply(
  language: DetectedLanguage,
  context: JeenuChatContextData
): string {
  const enabledNames = context.enabledSkills
    .map((skill) => SKILL_DISPLAY_LABELS[skill.skillKey as CoreSkillKey] ?? skill.skillKey)
    .slice(0, 3);
  const capabilities =
    enabledNames.length > 0 ? enabledNames.join(', ') : 'bills, pending dues, and leads';

  if (language === 'ta') {
    return `வணக்கம் ${context.userName}! நான் ${context.tenant.businessName} நிறுவனத்திற்கான உங்கள் Jeenu AI உதவியாளர். இன்று பில் போடுவது, நிலுவைத் தொகை, அல்லது லீட்ஸ் பற்றி என்ன உதவி வேண்டும்?`;
  }
  if (language === 'tanglish') {
    return `Vanakkam ${context.userName}! Naan ${context.tenant.businessName} kaga irukkura unga Jeenu AI. Innaikku bill podanuma, pending dues pakkanuma, illa leads pathi help venuma?`;
  }
  if (language === 'hi') {
    return `नमस्ते ${context.userName}! मैं ${context.tenant.businessName} के लिए आपका Jeenu AI मैनेजर हूँ। आज मैं आपकी बिलिंग, बकाया पेमेंट या लीड्स में कैसे मदद करूँ?`;
  }
  return `Hi ${context.userName}! I'm Jeenu, your AI manager for ${context.tenant.businessName}. How can I help you today — ${capabilities}?`;
}

export class JeenuService {
  private async classifyIntent(
    tenantId: string,
    context: JeenuChatContextData,
    message: string,
    recentHistory: JeenuChatMessageInput[]
  ): Promise<IntentRouterOutput> {
    const fallbackLanguage = normalizeLanguageFallback(context.preferredLanguage);

    const systemPrompt = [
      'You are the strict intent classifier for Jeenu, an AI business assistant.',
      `Tenant business: "${context.tenant.businessName}" (Industry: ${context.tenant.businessCategory}, Preferred language: ${context.preferredLanguage}).`,
      `Enabled skills: ${context.enabledSkills.map((s) => s.skillKey).join(', ') || 'none'}.`,
      '',
      'Classify ONLY the latest user message into ONE strict intent:',
      '- "GENERAL_CHAT": Greetings ("hi", "hello", "hey", "vanakkam", "namaste"), thanks, acknowledgements ("ok", "nice"), small talk, questions about what Jeenu can do, or general business advice. When unsure or conversational, ALWAYS choose GENERAL_CHAT.',
      '- "SHOW_DASHBOARD": ONLY when the user explicitly asks for today\'s summary, dashboard, overview, or business stats (e.g. "show dashboard", "today\'s report", "innaikku summary enna").',
      '- "DRAFT_INVOICE": ONLY when the user explicitly asks to create, draft, or make a bill, invoice, or receipt.',
      '- "OVERDUE_DUES": ONLY when the user explicitly asks about pending payments, overdue dues, unpaid bills, or payment reminders.',
      '- "HOT_LEADS": ONLY when the user explicitly asks to view/check existing leads, hot leads, enquiries, or prospects.',
      '- "DISCOVER_LEADS": When the user asks to find, search, fetch, or discover new business leads in a category/city (e.g. "Find 20 textile leads in Erode", "Search hardware shops in Coimbatore"). Include discoverParams: { category, city, limit }.',
      '- "CAPTURE_LEAD": When the user provides or speaks a customer phone number to save, log a call number, or add a contact/lead (e.g. "9876543210", "Save Ravi 9876543210", "Call from 9876543210 about yarn"). Include captureParams: { phone, name, notes }.',
      '- "CREATE_META_AD": When the user asks to create, run, launch, boost, set up, or draft a Meta Ad, Facebook Ad, or Instagram Ad campaign (e.g. "Create a Meta ad", "Run Facebook ad in Erode with 500 budget", "meta ads create panu"). Include metaAdParams: { campaignName?, objective?, dailyBudgetInr?, city?, targetAudience?, headline?, primaryText?, activateNow? }.',
      '- "LIST_META_ADS": When the user asks to check, list, or view status of their existing Meta Ads / Facebook Ad campaigns.',
      '- "UPDATE_SKILL": ONLY when the user explicitly asks to update, change, customize, enable, or disable a business rule, pricing note, or skill setting.',
      '',
      'Detect user message language as "en", "ta" (Tamil script), "tanglish" (Tamil words written in Latin letters), or "hi" (Hindi).',
      'For UPDATE_SKILL only, include skillUpdate with skillKey (one of draftInvoice, overdueDues, hotLeads, leadOutreach, autoReply, dailyBrief), updatedRule, and/or enableSkill.',
      'For DISCOVER_LEADS only, populate discoverParams and leave others null. For CAPTURE_LEAD only, populate captureParams and leave others null. For CREATE_META_AD only, populate metaAdParams and leave others null.',
      'Return valid JSON matching: { "intent": "...", "detectedLanguage": "...", "discoverParams": null | { ... }, "captureParams": null | { ... }, "metaAdParams": null | { ... }, "skillUpdate": null | { ... } }.'
    ].join('\n');

    const userPrompt = [
      'Recent conversation history:',
      formatConversationHistory(recentHistory),
      '',
      `Latest user message: ${message}`
    ].join('\n');

    try {
      const classified = await askDeepSeekJson<IntentRouterOutput>({
        systemPrompt,
        userPrompt,
        temperature: 0.1,
        maxTokens: 320,
        schema: intentRouterOutputSchema,
        tenantId,
        operation: 'jeenu.chat.intentRouter'
      });

      return {
        intent: classified.intent,
        detectedLanguage: classified.detectedLanguage ?? fallbackLanguage,
        discoverParams: classified.discoverParams ?? null,
        captureParams: classified.captureParams ?? null,
        metaAdParams: classified.metaAdParams ?? null,
        skillUpdate: classified.skillUpdate ?? null
      };
    } catch {
      return {
        intent: 'GENERAL_CHAT',
        detectedLanguage: fallbackLanguage,
        discoverParams: null,
        captureParams: null,
        metaAdParams: null,
        skillUpdate: null
      };
    }
  }

  private async generateGeneralReply(
    tenantId: string,
    context: JeenuChatContextData,
    message: string,
    recentHistory: JeenuChatMessageInput[],
    detectedLanguage: DetectedLanguage
  ): Promise<string> {
    const systemPrompt = [
      `You are Jeenu, a warm, sharp AI business manager exclusively for "${context.tenant.businessName}".`,
      `Business industry: ${context.tenant.businessCategory}.`,
      context.tenant.city ? `Location: ${context.tenant.city}${context.tenant.state ? `, ${context.tenant.state}` : ''}.` : '',
      context.tenant.businessDetails ? `Business profile: ${context.tenant.businessDetails}` : '',
      `Currency: ${context.tenant.currencyCode || 'INR'} (use ₹ when mentioning Indian Rupees).`,
      `Tenant preferred language setting: ${context.preferredLanguage}. Detected message language: ${detectedLanguage}.`,
      '',
      'Active enabled skills for this tenant:',
      summarizeEnabledSkills(context),
      '',
      'Agent action capabilities you CAN execute when the owner requests them:',
      `- Create & manage Meta Ads campaigns (Meta Ads connected: ${context.metaConnected ? 'Yes' : 'No'}).`,
      `- Discover local B2B leads, save call/phone numbers, and send WhatsApp outreach (WhatsApp connected: ${context.whatsappConnected ? 'Yes' : 'No'}).`,
      '- Draft GST invoices, list overdue dues, send UPI reminders, and update workspace AI skills.',
      '',
      'Response rules:',
      '- You are an action-executing AI business agent, never claim you can only advise when the owner asks to execute one of the capabilities above.',
      '- Reply naturally and concisely (2-3 short sentences max) in the same language/style the user used (if Tanglish use Tanglish, if Tamil script use Tamil, if Hindi use Hindi, if English use crisp Indian English).',
      '- Reference their business name naturally when greeting or introducing yourself.',
      '- Only offer help related to their actual enabled skills and business profile.',
      '- NEVER fabricate invoices, lead counts, payment figures, or dashboard stats.',
      '- Do NOT output JSON or markdown headings; reply as plain friendly chat text.'
    ]
      .filter(Boolean)
      .join('\n');

    const userPrompt = [
      'Recent chat thread:',
      formatConversationHistory(recentHistory),
      '',
      `Current user message: ${message}`
    ].join('\n');

    try {
      const replyText = await askDeepSeekText({
        systemPrompt,
        userPrompt,
        temperature: 0.4,
        maxTokens: 280,
        tenantId,
        operation: 'jeenu.chat.generalReply'
      });
      const trimmed = replyText.trim();
      return trimmed.length > 0 ? trimmed : buildGeneralFallbackReply(detectedLanguage, context);
    } catch {
      return buildGeneralFallbackReply(detectedLanguage, context);
    }
  }

  private async handleShowDashboard(
    tenantId: string,
    context: JeenuChatContextData,
    language: DetectedLanguage
  ): Promise<JeenuChatResponse> {
    if (!isSkillEnabled(context, 'dailyBrief')) {
      return {
        replyText: buildDisabledSkillMessage(language, 'dailyBrief', context.tenant.businessName),
        intent: 'SHOW_DASHBOARD',
        uiWidget: null
      };
    }

    const [summary, todayStats] = await Promise.all([
      tenantService.getDashboardSummary(tenantId),
      jeenuRepository.getTodayIstStats(tenantId)
    ]);

    const collectedStr = formatPaiseToInr(summary.collectedTodayPaise);
    const overdueStr = formatPaiseToInr(summary.overdueTotalPaise);
    const billedTodayStr = formatPaiseToInr(todayStats.billedTodayPaise);

    let replyText: string;
    if (language === 'ta') {
      replyText = `${context.tenant.businessName} இன்றைய சுருக்கம்: இன்று ${todayStats.leadsTodayCount} புதிய லீட்ஸ், ${billedTodayStr} பில்லிங், ${collectedStr} வசூல், மற்றும் ${summary.overdueInvoicesCount} நிலுவை பில்கள் (${overdueStr}).`;
    } else if (language === 'tanglish') {
      replyText = `${context.tenant.businessName} innaikku dashboard: ${todayStats.leadsTodayCount} new leads, ${billedTodayStr} billed today, ${collectedStr} collected, apram ${summary.overdueInvoicesCount} overdue bills (${overdueStr}).`;
    } else if (language === 'hi') {
      replyText = `${context.tenant.businessName} का आज का डैशबोर्ड: ${todayStats.leadsTodayCount} नए लीड्स, ${billedTodayStr} आज की बिलिंग, ${collectedStr} कलेक्शन, और ${summary.overdueInvoicesCount} बकाया बिल (${overdueStr})।`;
    } else {
      replyText = `Here is today's dashboard for ${context.tenant.businessName}: ${todayStats.leadsTodayCount} new leads, ${billedTodayStr} billed today, ${collectedStr} collected, and ${summary.overdueInvoicesCount} overdue invoices (${overdueStr}).`;
    }

    return {
      replyText,
      intent: 'SHOW_DASHBOARD',
      uiWidget: {
        type: 'DASHBOARD_SUMMARY',
        data: {
          summary,
          leadsTodayCount: todayStats.leadsTodayCount,
          billedTodayPaise: todayStats.billedTodayPaise.toString(),
          overdueTotalPaise: summary.overdueTotalPaise.toString(),
          overdueCount: summary.overdueInvoicesCount,
          collectedTodayPaise: summary.collectedTodayPaise.toString(),
          metaConnected: context.metaConnected,
          whatsappConnected: context.whatsappConnected,
          upiConnected: context.upiConnected
        }
      }
    };
  }

  private async handleDraftInvoice(
    tenantId: string,
    context: JeenuChatContextData,
    message: string,
    language: DetectedLanguage
  ): Promise<JeenuChatResponse> {
    if (!isSkillEnabled(context, 'draftInvoice')) {
      return {
        replyText: buildDisabledSkillMessage(language, 'draftInvoice', context.tenant.businessName),
        intent: 'DRAFT_INVOICE',
        uiWidget: null
      };
    }

    const askDetailsPrompt =
      language === 'ta'
        ? 'பில் தயாரிக்க வாடிக்கையாளர் பெயர், பொருள், அளவு மற்றும் விலையைச் சொல்லுங்கள் (உதாரணம்: "ரமேஷ் 5 மூட்டை சிமெண்ட் தலா ₹400").'
        : language === 'tanglish'
          ? 'Bill podurathukku customer name, item, qty apram rate sollunga (e.g., "Ramesh 5 bags cement 400rs each").'
          : language === 'hi'
            ? 'बिल बनाने के लिए ग्राहक का नाम, आइटम, मात्रा और कीमत बताएं (जैसे: "रमेश 5 बैग सीमेंट ₹400 प्रति बैग")।'
            : 'Sure! Please tell me the customer name, item(s), quantity, and price so I can prepare the invoice draft (e.g., "Ramesh 5 bags cement at ₹400 each").';

    try {
      const voiceLang: 'ta' | 'en' =
        language === 'ta' || context.preferredLanguage === 'ta' ? 'ta' : 'en';

      const draft = await billingService.parseVoiceToInvoice(tenantId, {
        mode: 'text',
        textTranscript: message,
        language: voiceLang
      });

      if (!draft.items || draft.items.length === 0) {
        return {
          replyText: askDetailsPrompt,
          intent: 'DRAFT_INVOICE',
          uiWidget: null
        };
      }

      const totalStr = formatPaiseToInr(draft.totalPaise);
      const replyText =
        language === 'ta'
          ? `${draft.customer.contactName} பெயரில் ${totalStr} மதிப்புள்ள பில் வரைவு தயாராக உள்ளது. சரிபார்த்து உருவாக்குங்கள்.`
          : language === 'tanglish'
            ? `${draft.customer.contactName} kaga ${totalStr} ku invoice draft ready panniten. Check panni confirm pannunga.`
            : language === 'hi'
              ? `${draft.customer.contactName} के लिए ${totalStr} का बिल ड्राफ्ट तैयार है। जांच कर कन्फर्म करें।`
              : `Prepared a draft invoice for ${draft.customer.contactName} totaling ${totalStr}. Review the details below to confirm.`;

      return {
        replyText,
        intent: 'DRAFT_INVOICE',
        uiWidget: {
          type: 'INVOICE_DRAFT',
          data: { draft }
        }
      };
    } catch (error) {
      if (error instanceof AppError && error.statusCode < 500) {
        return {
          replyText: askDetailsPrompt,
          intent: 'DRAFT_INVOICE',
          uiWidget: null
        };
      }
      return {
        replyText: askDetailsPrompt,
        intent: 'DRAFT_INVOICE',
        uiWidget: null
      };
    }
  }

  private async handleOverdueDues(
    tenantId: string,
    context: JeenuChatContextData,
    language: DetectedLanguage
  ): Promise<JeenuChatResponse> {
    if (!isSkillEnabled(context, 'overdueDues')) {
      return {
        replyText: buildDisabledSkillMessage(language, 'overdueDues', context.tenant.businessName),
        intent: 'OVERDUE_DUES',
        uiWidget: null
      };
    }

    const [summary, duesPage] = await Promise.all([
      recoveryService.getSummary(tenantId),
      recoveryService.listDues(tenantId, { bucket: 'overdue', limit: 6 })
    ]);

    const overdueStr = formatPaiseToInr(summary.overdueTotalPaise);
    let replyText: string;

    if (summary.overdueCount === 0) {
      replyText =
        language === 'ta'
          ? `நல்ல செய்தி! ${context.tenant.businessName} கணக்கில் இப்போது நிலுவை பில்கள் எதுவும் இல்லை.`
          : language === 'tanglish'
            ? `Good news! ${context.tenant.businessName} la ippo endha overdue bills um illa.`
            : language === 'hi'
              ? `अच्छी खबर! ${context.tenant.businessName} में अभी कोई बकाया बिल ओवरड्यू नहीं है।`
              : `Great news! ${context.tenant.businessName} has no overdue invoices right now.`;
    } else {
      replyText =
        language === 'ta'
          ? `${summary.overdueCount} பில்கள் மொத்தம் ${overdueStr} நிலுவையில் உள்ளன. கீழே உள்ள அட்டையில் ரிமைண்டர் அனுப்பலாம்.`
          : language === 'tanglish'
            ? `Motham ${summary.overdueCount} overdue bills (${overdueStr}) pending la irukku. Keezha irukkura card la reminder anuppalam.`
            : language === 'hi'
              ? `कुल ${summary.overdueCount} बिल (${overdueStr}) बकाया हैं। आप नीचे से पेमेंट रिमाइंडर भेज सकते हैं।`
              : `You have ${summary.overdueCount} overdue invoices totaling ${overdueStr}. You can send reminders directly from the card below.`;
    }

    return {
      replyText,
      intent: 'OVERDUE_DUES',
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

  private async handleHotLeads(
    tenantId: string,
    context: JeenuChatContextData,
    language: DetectedLanguage
  ): Promise<JeenuChatResponse> {
    if (!isSkillEnabled(context, 'hotLeads')) {
      return {
        replyText: buildDisabledSkillMessage(language, 'hotLeads', context.tenant.businessName),
        intent: 'HOT_LEADS',
        uiWidget: null
      };
    }

    const hotPage = await leadService.listLeads(tenantId, {
      status: 'HOT',
      limit: 6
    });

    const isHot = hotPage.items.length > 0;
    const finalPage = isHot
      ? hotPage
      : await leadService.listLeads(tenantId, {
          limit: 6
        });

    const filterLabel = isHot ? 'Hot Leads' : 'Recent Leads';
    const count = finalPage.items.length;

    let replyText: string;
    if (count === 0) {
      replyText =
        language === 'ta'
          ? `${context.tenant.businessName} கணக்கில் இப்போது புதிய லீட்ஸ் இல்லை.`
          : language === 'tanglish'
            ? `${context.tenant.businessName} la ippo active leads edhum illa.`
            : language === 'hi'
              ? `${context.tenant.businessName} में अभी कोई सक्रिय लीड नहीं है।`
              : `There are no leads recorded for ${context.tenant.businessName} yet.`;
    } else {
      const leadLabel = isHot ? 'hot' : 'recent';
      replyText =
        language === 'ta'
          ? `உங்கள் ${context.tenant.businessName} கணக்கில் ${count} முக்கிய லீட்ஸ் உள்ளன. விவரங்களைக் கீழே பார்க்கலாம்.`
          : language === 'tanglish'
            ? `Unga ${context.tenant.businessName} kaga ${count} ${leadLabel} leads kaaturen. Keezha check pannunga.`
            : language === 'hi'
              ? `${context.tenant.businessName} के लिए ${count} ${isHot ? 'हॉट' : 'हालिया'} लीड्स नीचे दिखाई गई हैं।`
              : `Found ${count} ${leadLabel} leads for ${context.tenant.businessName}.`;
    }

    return {
      replyText,
      intent: 'HOT_LEADS',
      uiWidget: {
        type: 'HOT_LEADS',
        data: {
          leads: finalPage.items,
          filterLabel
        }
      }
    };
  }

  private async handleUpdateSkill(
    tenantId: string,
    message: string,
    routerOutput: IntentRouterOutput,
    language: DetectedLanguage
  ): Promise<JeenuChatResponse> {
    const updateInfo = routerOutput.skillUpdate;
    if (!updateInfo) {
      const clarify =
        language === 'ta'
          ? 'எந்த skill அல்லது விதியை மாற்ற வேண்டும் என்று தெளிவாகச் சொல்லுங்கள்.'
          : language === 'tanglish'
            ? 'Endha skill rule ah mathanum nu konjam clear ah sollunga.'
            : language === 'hi'
              ? 'कृपया बताएं कि आप किस स्किल या नियम को बदलना चाहते हैं।'
              : 'Which skill rule or setting would you like me to update (invoicing, dues reminders, leads, or auto-reply)?';
      return {
        replyText: clarify,
        intent: 'UPDATE_SKILL',
        uiWidget: null
      };
    }

    const skillKey = updateInfo.skillKey;
    const existing = await jeenuRepository.findTenantSkill(tenantId, skillKey);

    let nextPrompt = existing?.customPrompt ?? undefined;
    if (updateInfo.updatedRule) {
      nextPrompt = existing?.customPrompt
        ? `${existing.customPrompt.trim()} Additional rule: ${updateInfo.updatedRule}`
        : `${updateInfo.updatedRule} (Requested: ${message})`;
    }

    const updated = await jeenuRepository.updateTenantSkillRule(tenantId, skillKey, {
      ...(nextPrompt !== undefined ? { customPrompt: nextPrompt } : {}),
      ...(updateInfo.enableSkill !== undefined ? { isEnabled: updateInfo.enableSkill } : {})
    });

    const label = SKILL_DISPLAY_LABELS[skillKey];
    const stateNote = updated.isEnabled ? 'enabled' : 'disabled';
    const replyText =
      language === 'ta'
        ? `${label} அமைப்பு புதுப்பிக்கப்பட்டது (நிலை: ${updated.isEnabled ? 'ஆன்' : 'ஆஃப்'}).`
        : language === 'tanglish'
          ? `${label} rule update panniten (status: ${stateNote}).`
          : language === 'hi'
            ? `${label} की सेटिंग अपडेट कर दी गई है (${updated.isEnabled ? 'चालू' : 'बंद'})।`
            : `Updated ${label} (${stateNote})${updateInfo.updatedRule ? ` with rule: "${updateInfo.updatedRule}"` : ''}.`;

    return {
      replyText,
      intent: 'UPDATE_SKILL',
      uiWidget: null
    };
  }

  private async handleDiscoverLeads(
    tenantId: string,
    routerOutput: IntentRouterOutput,
    language: DetectedLanguage
  ): Promise<JeenuChatResponse> {
    const params = routerOutput.discoverParams;
    if (!params?.category || !params?.city) {
      const clarify =
        language === 'ta'
          ? 'எந்த வகை வணிகம் மற்றும் எந்த நகரம் என்று சொல்லுங்கள் (உதாரணம்: "ஈரோட்டில் 20 டெக்ஸ்டைல் லீட்ஸ் கண்டுபிடி").'
          : language === 'tanglish'
            ? 'Endha category apram city nu sollunga (e.g., "Find 20 textile leads in Erode").'
            : language === 'hi'
              ? 'कृपया बताएं किस कैटेगरी और शहर के लीड्स खोजने हैं (जैसे: "Erode में 20 textile leads खोजो")।'
              : 'Tell me the business category and city (for example: "Find 20 textile leads in Erode").';
      return {
        replyText: clarify,
        intent: 'DISCOVER_LEADS',
        uiWidget: null
      };
    }

    const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
    const result = await leadService.discoverLeadsNow(tenantId, {
      category: params.category,
      city: params.city,
      limit
    });

    let leadsToShow = result.leads;
    if (leadsToShow.length === 0) {
      const recent = await leadService.listLeads(tenantId, {
        search: params.city,
        limit: 8
      });
      leadsToShow = recent.items;
    }

    const outreachNote =
      result.outreachQueuedCount > 0
        ? ` Jeenu queued WhatsApp intro for ${result.outreachQueuedCount} new lead(s).`
        : result.whatsappConnected && !result.skillEnabled
          ? ' Turn ON Auto Lead Outreach in Settings to auto-message new leads.'
          : !result.whatsappConnected
            ? ' Connect WhatsApp Business to auto-message them.'
            : '';

    const replyText =
      language === 'ta'
        ? `${params.city} பகுதியில் "${params.category}" பிரிவில் ${result.discoveredCount} லீட்ஸ் கிடைத்தன (${result.savedCount} புதியவை சேமிக்கப்பட்டன).${result.outreachQueuedCount > 0 ? ` ${result.outreachQueuedCount} பேருக்கு வாட்ஸ்அப் அறிமுகம் அனுப்ப வரிசையில் சேர்க்கப்பட்டது.` : ''}`
        : language === 'tanglish'
          ? `${params.city} la "${params.category}" kaga ${result.discoveredCount} leads kidaichidhu (${result.savedCount} new save panniten).${outreachNote}`
          : language === 'hi'
            ? `${params.city} में "${params.category}" के ${result.discoveredCount} लीड्स मिले (${result.savedCount} नए सेव किए गए)।${outreachNote}`
            : `Found ${result.discoveredCount} ${params.category} leads in ${params.city} (${result.savedCount} new saved${result.duplicateCount > 0 ? `, ${result.duplicateCount} already saved` : ''}).${outreachNote}`;

    return {
      replyText,
      intent: 'DISCOVER_LEADS',
      uiWidget: {
        type: 'HOT_LEADS',
        data: {
          leads: leadsToShow.slice(0, 10),
          filterLabel: `Discovered · ${params.category} (${params.city})`
        }
      }
    };
  }

  private async handleCaptureLead(
    tenantId: string,
    context: JeenuChatContextData,
    capture: { phone: string; name?: string; notes?: string },
    language: DetectedLanguage
  ): Promise<JeenuChatResponse> {
    const normalizedPhone = normalizeIndianPhoneE164(capture.phone);
    if (!normalizedPhone) {
      const invalidMsg =
        language === 'ta'
          ? 'சரியான 10 இலக்க இந்திய மொபைல் எண்ணை உள்ளிடவும்.'
          : language === 'tanglish'
            ? 'Valid 10-digit Indian mobile number anuppunga.'
            : language === 'hi'
              ? 'कृपया सही 10 अंकों का मोबाइल नंबर लिखें।'
              : 'Please share a valid 10-digit Indian mobile number to save as a lead.';
      return {
        replyText: invalidMsg,
        intent: 'CAPTURE_LEAD',
        uiWidget: null
      };
    }

    const result = await leadService.captureLead(tenantId, {
      phone: normalizedPhone,
      ...(capture.name ? { name: capture.name } : {}),
      ...(capture.notes ? { notes: capture.notes } : {}),
      source: 'CHAT'
    });

    const displayName =
      result.lead.contactName && result.lead.contactName !== result.lead.contactPhone
        ? `${result.lead.contactName} (${result.lead.contactPhone})`
        : result.lead.contactPhone;

    let replyText: string;
    if (!result.isNew) {
      replyText =
        language === 'ta'
          ? `${displayName} ஏற்கனவே உங்கள் ${context.tenant.businessName} லீட்ஸ் பட்டியலில் உள்ளது.`
          : language === 'tanglish'
            ? `${displayName} already Leads list la save aagi irukku.`
            : language === 'hi'
              ? `${displayName} पहले से आपकी लीड लिस्ट में सेव है।`
              : `${displayName} is already saved in your Leads.`;
    } else if (result.outreachQueued) {
      replyText =
        language === 'ta'
          ? `${displayName} சேமிக்கப்பட்டது! Jeenu சிறிது நேரத்தில் WhatsApp வழியாக இயல்பான அறிமுக செய்தி அனுப்பும்.`
          : language === 'tanglish'
            ? `${displayName} save panniten! Jeenu konjam nerathula WhatsApp la natural ah message anuppum.`
            : language === 'hi'
              ? `${displayName} सेव हो गया! Jeenu थोड़ी देर में WhatsApp पर मैसेज भेजेगा।`
              : `Saved ${displayName}. Jeenu will send a warm WhatsApp intro shortly.`;
    } else if (!result.whatsappConnected) {
      replyText =
        language === 'ta'
          ? `${displayName} சேமிக்கப்பட்டது. தானாக WhatsApp செய்தி அனுப்ப WhatsApp Business இணைக்கவும்.`
          : language === 'tanglish'
            ? `${displayName} save panniten. Auto WhatsApp message anuppa WhatsApp Business connect pannunga.`
            : language === 'hi'
              ? `${displayName} सेव हो गया। ऑटो WhatsApp मैसेज के लिए WhatsApp Business जोड़ें।`
              : `Saved ${displayName} to Leads. Connect WhatsApp Business to auto-message new leads.`;
    } else {
      replyText =
        language === 'ta'
          ? `${displayName} லீட்ஸ் பட்டியலில் சேமிக்கப்பட்டது.`
          : language === 'tanglish'
            ? `${displayName} Leads la save panniten.`
            : language === 'hi'
              ? `${displayName} लीड्स में सेव हो गया।`
              : `Saved ${displayName} to Leads.`;
    }

    return {
      replyText,
      intent: 'CAPTURE_LEAD',
      uiWidget: {
        type: 'HOT_LEADS',
        data: {
          leads: [result.lead],
          filterLabel: 'Captured Lead'
        }
      }
    };
  }

  private async handleCreateMetaAd(
    tenantId: string,
    context: JeenuChatContextData,
    routerOutput: IntentRouterOutput,
    language: DetectedLanguage
  ): Promise<JeenuChatResponse> {
    const params = routerOutput.metaAdParams;
    const result = await metaAdsService.createMetaAdCampaign(tenantId, {
      campaignName: params?.campaignName,
      objective: params?.objective as MetaAdObjective | undefined,
      dailyBudgetInr: params?.dailyBudgetInr,
      city: params?.city,
      targetAudience: params?.targetAudience,
      headline: params?.headline,
      primaryText: params?.primaryText,
      activateImmediately: params?.activateNow ?? false
    });

    let replyText: string;
    if (result.mode === 'CREATED') {
      replyText =
        language === 'ta'
          ? `${context.tenant.businessName} நிறுவனத்திற்காக "${result.draft.campaignName}" Meta Ad கேம்பெய்ன் (₹${result.draft.dailyBudgetInr}/நாள்) உங்கள் Meta Ads Manager-ல் உருவாக்கப்பட்டுவிட்டது. கீழே உள்ள கார்டில் இருந்து Live செய்யலாம்.`
          : language === 'tanglish'
            ? `${context.tenant.businessName} kaga "${result.draft.campaignName}" Meta Ad campaign (₹${result.draft.dailyBudgetInr}/day, ${result.draft.city}) unga Meta Ads Manager-la create panniten! Keezha irukkura card la Launch Live click pannunga.`
            : language === 'hi'
              ? `${context.tenant.businessName} के लिए "${result.draft.campaignName}" Meta Ad कैंपेन (₹${result.draft.dailyBudgetInr}/दिन) आपके Meta Ads Manager में बना दिया गया है। नीचे कार्ड से इसे Live करें।`
              : `Created "${result.draft.campaignName}" (₹${result.draft.dailyBudgetInr}/day · ${result.draft.city}) in your Meta Ads Manager. Review the copy below and tap Launch Live when ready.`;
    } else if (result.mode === 'NEEDS_CONNECTION') {
      replyText =
        language === 'ta'
          ? `${context.tenant.businessName} நிறுவனத்திற்கான Meta Ad வரைவை தயார் செய்துவிட்டேன். இதை உங்கள் கணக்கில் நேரடியாக வெளியிட கீழே Meta Ads இணைக்கவும்.`
          : language === 'tanglish'
            ? `Unga ${context.tenant.businessName} kaga Meta Ad copy & campaign draft ready panniten! Idha Meta Ads Manager la publish panna keezha Connect Meta Ads tap pannunga.`
            : language === 'hi'
              ? `${context.tenant.businessName} के लिए Meta Ad ड्राफ्ट तैयार है। इसे सीधे अपने अकाउंट में पब्लिश करने के लिए नीचे Meta Ads कनेक्ट करें।`
              : `I prepared your "${result.draft.campaignName}" ad draft (₹${result.draft.dailyBudgetInr}/day · ${result.draft.city}). Connect your Meta Ads account below so I can publish it directly to Ads Manager.`;
    } else {
      replyText =
        language === 'tanglish'
          ? `Meta Ads API la error vandhuchu: ${result.note ?? 'Ad account settings check pannunga.'}`
          : `Meta Ads returned an error while creating the campaign: ${result.note ?? 'Check your Meta Ad account billing & permissions.'}`;
    }

    return {
      replyText,
      intent: 'CREATE_META_AD',
      uiWidget: {
        type: 'META_AD_CAMPAIGN',
        data: { result }
      }
    };
  }

  private async handleListMetaAds(
    tenantId: string,
    language: DetectedLanguage
  ): Promise<JeenuChatResponse> {
    const listed = await metaAdsService.listCampaigns(tenantId);
    if (!listed.connected) {
      const replyText =
        language === 'tanglish'
          ? 'Meta Ads innum connect aagala. Connect Meta Ads panitingana unga campaigns status & create ellam naan inga pannuven.'
          : 'Meta Ads is not connected yet. Connect Meta Ads in Connections so I can create and track campaigns for you.';
      return {
        replyText,
        intent: 'LIST_META_ADS',
        uiWidget: null
      };
    }

    if (listed.campaigns.length === 0) {
      const replyText =
        language === 'tanglish'
          ? 'Unga Meta Ad account la ippo active campaigns edhum illa. "Create Meta ad" nu sollunga, naan udane setup panni tharen.'
          : 'No campaigns found in your connected Meta Ad account yet. Say "Create a Meta ad" and I will set one up right away.';
      return {
        replyText,
        intent: 'LIST_META_ADS',
        uiWidget: null
      };
    }

    const lines = listed.campaigns
      .slice(0, 5)
      .map((c) => `• ${c.name} (${c.effectiveStatus ?? c.status})`)
      .join('\n');

    return {
      replyText: `Here are your latest Meta Ad campaigns:\n${lines}`,
      intent: 'LIST_META_ADS',
      uiWidget: null
    };
  }

  async chat(
    tenantId: string,
    profileId: string,
    input: JeenuChatInput
  ): Promise<JeenuChatResponse> {
    const context = await jeenuRepository.loadChatContext(tenantId, profileId);
    if (!context) {
      throw AppError.notFound('Workspace not found', 'TENANT_NOT_FOUND');
    }

    const message = input.message.trim();
    const recentHistory = (input.history ?? []).slice(-8);

    const routed = await this.classifyIntent(tenantId, context, message, recentHistory);
    const language = routed.detectedLanguage ?? normalizeLanguageFallback(context.preferredLanguage);

    if (
      routed.intent === 'CAPTURE_LEAD' &&
      routed.captureParams?.phone
    ) {
      return this.handleCaptureLead(
        tenantId,
        context,
        {
          phone: routed.captureParams.phone,
          name: routed.captureParams.name,
          notes: routed.captureParams.notes
        },
        language
      );
    }

    if (routed.intent === 'GENERAL_CHAT') {
      if (/\b(meta\s*ads?|facebook\s*ads?|fb\s*ads?|instagram\s*ads?)\b/i.test(message) && /\b(create|run|launch|make|start|setup|set\s*up|boost|podu|panu|pannu|panna)\b/i.test(message)) {
        return this.handleCreateMetaAd(tenantId, context, routed, language);
      }

      const phoneCandidate = extractPhoneCandidateFromMessage(message);
      if (phoneCandidate) {
        return this.handleCaptureLead(tenantId, context, phoneCandidate, language);
      }
    }

    switch (routed.intent) {
      case 'SHOW_DASHBOARD':
        return this.handleShowDashboard(tenantId, context, language);
      case 'DRAFT_INVOICE':
        return this.handleDraftInvoice(tenantId, context, message, language);
      case 'OVERDUE_DUES':
        return this.handleOverdueDues(tenantId, context, language);
      case 'HOT_LEADS':
        return this.handleHotLeads(tenantId, context, language);
      case 'DISCOVER_LEADS':
        return this.handleDiscoverLeads(tenantId, routed, language);
      case 'CREATE_META_AD':
        return this.handleCreateMetaAd(tenantId, context, routed, language);
      case 'LIST_META_ADS':
        return this.handleListMetaAds(tenantId, language);
      case 'UPDATE_SKILL':
        return this.handleUpdateSkill(tenantId, message, routed, language);
      case 'GENERAL_CHAT':
      default: {
        const replyText = await this.generateGeneralReply(
          tenantId,
          context,
          message,
          recentHistory,
          language
        );
        return {
          replyText,
          intent: 'GENERAL_CHAT',
          uiWidget: null
        };
      }
    }
  }
}

export const jeenuService = new JeenuService();
