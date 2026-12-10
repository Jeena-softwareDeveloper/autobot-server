import { z } from 'zod';
import { askDeepSeekJson } from '../lib/deepseek.js';

export interface GenerateOutreachMessageParams {
  tenantId?: string;
  businessName: string;
  businessCategory: string;
  businessDetails?: string | null;
  preferredLanguage?: string;
  aiSystemTone: string;
  skillCustomPrompt?: string | null;
  leadName: string;
  leadNotes?: string | null;
  leadSource?: string | null;
  companyName?: string | null;
  city?: string | null;
  knowledgeContext: string[];
  playbooks?: string[];
}

export interface GenerateCloserReplyParams {
  tenantId?: string;
  businessName: string;
  businessCategory?: string | null;
  businessDetails?: string | null;
  aiSystemTone: string;
  knowledgeContext: string[];
  activeSkills?: string[];
  playbooks?: string[];
  leadName?: string | null;
  leadSource?: string | null;
  leadMetadata?: unknown;
  conversationHistory: Array<{
    senderType: string;
    content: string;
  }>;
  latestCustomerMessage: string;
}

export interface GenerateFollowUpMessageParams {
  tenantId?: string;
  businessName: string;
  businessCategory: string;
  businessDetails?: string | null;
  preferredLanguage?: string;
  aiSystemTone: string;
  skillCustomPrompt?: string | null;
  leadName: string;
  leadNotes?: string | null;
  leadSource?: string | null;
  stepIndex: number;
  totalSteps: number;
  delayLabel: string;
  recentMessages: Array<{ senderType: string; content: string }>;
  knowledgeContext: string[];
  playbooks?: string[];
}

export interface CloserReplyResult {
  replyText: string;
  isHotLead: boolean;
  leadSummary: string;
  confidenceScore: number;
}

export interface ParseVoiceToInvoiceDraftParams {
  tenantId?: string;
  transcript: string;
  businessName: string;
  catalogChunks: string[];
}

export interface VoiceInvoiceDraftItem {
  itemName: string;
  quantity: number;
  unitPricePaise: number;
  taxRateBps: number;
}

export interface VoiceInvoiceDraft {
  customerName: string;
  customerPhone: string | null;
  dueDays: number;
  items: VoiceInvoiceDraftItem[];
}

interface VoiceInvoiceDraftResponse {
  customerName: string;
  customerPhone: string | null;
  dueDays: number;
  items: VoiceInvoiceDraftItem[];
}

const outreachOutputSchema = z.object({
  messageText: z.string().trim().min(1).max(2000)
});

const closerOutputSchema = z.object({
  replyText: z.string().trim().min(1).max(2000),
  isHotLead: z.boolean(),
  leadSummary: z.string().trim().min(1).max(1000),
  confidenceScore: z.number().min(0).max(1)
});

const voiceInvoiceDraftSchema = z.object({
  customerName: z.string().trim().min(1).max(160),
  customerPhone: z.string().trim().nullable(),
  dueDays: z.number().int().min(0).max(365),
  items: z
    .array(
      z.object({
        itemName: z.string().trim().min(1).max(200),
        quantity: z.number().positive(),
        unitPricePaise: z.number().int().min(0),
        taxRateBps: z.number().int().min(0).max(5000)
      })
    )
    .min(1)
});

export async function generateOutreachMessage(
  params: GenerateOutreachMessageParams
): Promise<{ messageText: string }> {
  const lang = params.preferredLanguage ?? 'auto';
  const toneGuide =
    params.aiSystemTone === 'formal_english'
      ? 'Formal English (polite, crisp, respectful)'
      : params.aiSystemTone === 'friendly_local'
        ? 'Friendly Local (warm, approachable everyday Indian conversational style)'
        : params.aiSystemTone === 'professional_hindi_english'
          ? 'Hindi + English (warm natural Hinglish or Hindi + English business chat style)'
          : params.aiSystemTone === 'professional_tamil_english'
            ? 'Tamil + English (warm natural Tanglish or Tamil + English mix)'
            : 'Match the customer or lead language naturally; if no specific language cue exists in notes/context, use clear warm Indian business English';

  const languageRule =
    lang === 'auto'
      ? `Language mode: Auto-match (use the language inferred from lead notes/city/context, otherwise clear Indian business English). Reply style: ${toneGuide}.`
      : `Language preference: ${lang}. Reply style: ${toneGuide}.`;

  const systemPrompt = [
    `You are writing a first WhatsApp message on behalf of "${params.businessName}" (${params.businessCategory}).`,
    languageRule,
    params.businessDetails ? `About the business: ${params.businessDetails}.` : '',
    params.skillCustomPrompt ? `Special outreach rule: ${params.skillCustomPrompt}.` : '',
    'Write a short, natural, human-sounding WhatsApp message (2-3 sentences max).',
    'Start with a warm greeting using the lead name or shop name when natural.',
    'Reference their context/notes or business category naturally so it feels like a real person texting, never a bot.',
    'NEVER say "Dear Sir/Madam", NEVER include URLs/spammy links, NEVER sound scripted, and NEVER claim to be an AI bot.',
    'End with one gentle, low-pressure question (e.g., asking if they are looking for stock/quote or open to a quick chat).',
    'Do not fabricate prices or guarantees outside businessContext.',
    'Respond strictly as valid JSON: {"messageText": string}.'
  ]
    .filter(Boolean)
    .join(' ');

  const contextSection =
    params.knowledgeContext.length > 0
      ? params.knowledgeContext.join('\n---\n')
      : 'No additional catalog snippets provided.';

  const userPrompt = JSON.stringify({
    prospect: {
      name: params.leadName,
      company: params.companyName ?? null,
      city: params.city ?? null,
      notes: params.leadNotes ?? null,
      source: params.leadSource ?? null
    },
    businessContext: contextSection,
    salesPlaybooks: params.playbooks ?? []
  });

  return askDeepSeekJson({
    systemPrompt,
    userPrompt,
    temperature: 0.45,
    schema: outreachOutputSchema,
    tenantId: params.tenantId,
    operation: 'lead_outreach'
  });
}

export async function generateCloserReply(
  params: GenerateCloserReplyParams
): Promise<CloserReplyResult> {
  const replyStyleInstruction =
    params.aiSystemTone === 'formal_english'
      ? 'Reply in polite, crisp Formal English.'
      : params.aiSystemTone === 'friendly_local'
        ? 'Adopt a warm Friendly Local style while matching the language of the customer message.'
        : params.aiSystemTone === 'professional_hindi_english'
          ? 'Reply in warm Hindi/Hinglish unless the customer clearly writes in another language, in which case match the customer language.'
          : params.aiSystemTone === 'professional_tamil_english'
            ? 'Reply in warm Tamil/English unless the customer clearly writes in another language, in which case match the customer language.'
            : 'Auto-detect the language and script of latestCustomerMessage (English, Tamil, Tanglish, Hindi, Telugu, Kannada, Malayalam, etc.) and ALWAYS reply naturally in that exact same language and style.';

  const systemPrompt = [
    `You are Jeenu, the friendly and knowledgeable AI assistant for "${params.businessName}"${params.businessCategory ? ` (${params.businessCategory})` : ''}.`,
    params.businessDetails ? `Business profile: ${params.businessDetails}.` : '',
    replyStyleInstruction,
    'Never describe yourself as a generic AI language model; respond warmly and concisely like a trusted business teammate.',
    'Follow every rule and pricing guideline listed in activeSkills strictly.',
    'Apply conversion, objection-handling, and follow-up tactics from salesPlaybooks when relevant.',
    'Qualify the customer politely (understand their requirement, budget/quantity, or callback timing) and move interested prospects toward booking, payment, or a quick phone call.',
    'Answer customer queries accurately using only the provided activeSkills, knowledgeContext, and conversation history.',
    'Mark isHotLead=true as soon as buying intent or qualification criteria is captured (e.g., asking pricing, quotes, eligibility, booking, callback, bulk order, loan/product requirements, or sharing clear requirement details).',
    'Respond strictly as valid JSON with keys: {"replyText": string, "isHotLead": boolean, "leadSummary": string, "confidenceScore": number (0..1)}.'
  ]
    .filter(Boolean)
    .join(' ');

  const userPrompt = JSON.stringify({
    leadProfile: {
      name: params.leadName ?? null,
      source: params.leadSource ?? null,
      metadata: params.leadMetadata ?? null
    },
    activeSkills: params.activeSkills ?? [],
    salesPlaybooks: params.playbooks ?? [],
    knowledgeContext: params.knowledgeContext,
    conversationHistory: params.conversationHistory,
    latestCustomerMessage: params.latestCustomerMessage
  });

  return askDeepSeekJson({
    systemPrompt,
    userPrompt,
    temperature: 0.3,
    schema: closerOutputSchema,
    tenantId: params.tenantId,
    operation: 'inbox_closer_reply'
  });
}

export async function generateFollowUpMessage(
  params: GenerateFollowUpMessageParams
): Promise<{ messageText: string }> {
  const lang = params.preferredLanguage ?? 'auto';
  const toneGuide =
    params.aiSystemTone === 'formal_english'
      ? 'Formal English (polite, crisp)'
      : params.aiSystemTone === 'friendly_local'
        ? 'Friendly Local (warm, natural Indian conversational tone)'
        : params.aiSystemTone === 'professional_hindi_english'
          ? 'Hindi + English (warm Hinglish)'
          : params.aiSystemTone === 'professional_tamil_english'
            ? 'Tamil + English (warm Tanglish mix)'
            : 'Match the customer language inferred from recentMessages or notes; otherwise warm Indian business English';

  const stepStrategy =
    params.stepIndex === 1
      ? 'Gentle first check-in: ask if they had a chance to look at our message and offer quick answers.'
      : params.stepIndex === 2
        ? 'Helpful value check-in: share one practical benefit or ask what exact requirement/budget they have in mind.'
        : params.stepIndex === 3
          ? 'Offer a quick 2-minute callback or customized quote if they are still evaluating.'
          : 'Polite final check-in: ask if this requirement is still active or if you should close the ticket for now.';

  const systemPrompt = [
    `You are writing WhatsApp follow-up #${params.stepIndex} of ${params.totalSteps} (${params.delayLabel}) on behalf of "${params.businessName}" (${params.businessCategory}).`,
    `Language preference: ${lang}. Tone: ${toneGuide}.`,
    params.businessDetails ? `Business profile: ${params.businessDetails}.` : '',
    params.skillCustomPrompt ? `Follow-up skill instruction: ${params.skillCustomPrompt}.` : '',
    `Follow-up angle: ${stepStrategy}`,
    'Write 2 short, warm, human-sounding sentences (no spam, no links, never claim to be an AI).',
    'Respond strictly as valid JSON: {"messageText": string}.'
  ]
    .filter(Boolean)
    .join(' ');

  const userPrompt = JSON.stringify({
    leadName: params.leadName,
    leadSource: params.leadSource ?? null,
    leadNotes: params.leadNotes ?? null,
    recentMessages: params.recentMessages,
    businessContext: params.knowledgeContext,
    salesPlaybooks: params.playbooks ?? []
  });

  return askDeepSeekJson({
    systemPrompt,
    userPrompt,
    temperature: 0.4,
    schema: outreachOutputSchema,
    tenantId: params.tenantId,
    operation: 'lead_follow_up'
  });
}

export async function parseVoiceToInvoiceDraft(
  params: ParseVoiceToInvoiceDraftParams
): Promise<VoiceInvoiceDraft> {
  const systemPrompt = [
    `You are an AI GST billing assistant for "${params.businessName}".`,
    'Extract an itemized invoice draft from the spoken transcript (which may be Tamil, English, or Tanglish).',
    'Ground item names, unit prices (in integer paise, 1 INR = 100 paise), and GST rates (in basis points, e.g. 18% = 1800 bps) strictly against catalogChunks when matched.',
    'If no due period is stated, set dueDays to 7. If phone is unavailable, return customerPhone as null.',
    'Respond strictly as valid JSON: {"customerName": string, "customerPhone": string | null, "dueDays": number, "items": [{"itemName": string, "quantity": number, "unitPricePaise": number, "taxRateBps": number}]}.'
  ].join(' ');

  const userPrompt = JSON.stringify({
    transcript: params.transcript,
    catalogChunks: params.catalogChunks
  });

  return askDeepSeekJson<VoiceInvoiceDraftResponse>({
    systemPrompt,
    userPrompt,
    temperature: 0.2,
    schema: voiceInvoiceDraftSchema,
    tenantId: params.tenantId,
    operation: 'voice_invoice_parse'
  });
}
