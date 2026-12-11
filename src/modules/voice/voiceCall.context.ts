import { z } from 'zod';

export const AI_CALL_OUTCOMES = [
  'INTERESTED',
  'CALLBACK_REQUESTED',
  'NOT_INTERESTED',
  'NO_ANSWER'
] as const;

export type AiCallOutcome = (typeof AI_CALL_OUTCOMES)[number];

export type AiCallStatus = 'INITIATED' | 'COMPLETED' | 'FAILED';

export type VoiceLanguageStyle = 'TAMIL' | 'TANGLISH' | 'ENGLISH';

export interface VoiceCallBusinessProfile {
  businessName: string;
  businessCategory?: string | null;
  city?: string | null;
  productsOrServices?: string | null;
  priceRange?: string | null;
  primaryGoal?: string | null;
  brandTone?: string | null;
  customerLanguages?: string[] | null;
  paymentLink?: string | null;
}

export interface VoiceCallPersona {
  name?: string;
  role?: string;
  intro?: string;
  tone?: string;
  languages?: string[];
  doList?: string[];
  dontList?: string[];
}

export interface VoiceCallPlaybook {
  persona?: VoiceCallPersona;
  faqs?: Array<{ question: string; answer: string }>;
  objections?: Array<{ objection: string; response: string }>;
  offerIdeas?: string[];
}

export interface VoiceCallLeadSnapshot {
  contactName: string;
  contactPhone: string;
  companyName?: string | null;
  city?: string | null;
  status: string;
  aiSummary?: string | null;
  lastOutcome?: string | null;
}

export interface VoiceCallHistoryItem {
  at: Date;
  kind: 'ACTIVITY' | 'LEAD_MESSAGE' | 'BUSINESS_MESSAGE';
  text: string;
}

export interface BuildVoiceCallContextInput {
  business: VoiceCallBusinessProfile;
  playbook?: VoiceCallPlaybook | null;
  lead: VoiceCallLeadSnapshot;
  history?: VoiceCallHistoryItem[];
  customObjective?: string | null;
}

export interface VoiceCallContext {
  languageCode: 'ta-IN' | 'en-IN';
  languageStyle: VoiceLanguageStyle;
  agentName: string;
  objective: string;
  openingLine: string;
  systemPrompt: string;
  /** Flat string map sent to the provider as template variables. */
  variables: Record<string, string>;
}

const MAX_HISTORY_ITEMS = 8;
const MAX_PROMPT_CHARS = 6000;

function clean(value: string | null | undefined, max = 400): string {
  return (value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function firstName(full: string): string {
  const name = clean(full, 60).split(' ')[0] ?? '';
  return name.length > 1 ? name : '';
}

export function resolveVoiceLanguage(languages: string[]): {
  languageCode: 'ta-IN' | 'en-IN';
  languageStyle: VoiceLanguageStyle;
} {
  const normalized = languages.map((l) => l.trim().toLowerCase());
  const tamil = normalized.some((l) => l.includes('tamil') || l === 'ta' || l.startsWith('ta-') || l.includes('tanglish'));
  const english = normalized.some((l) => l.includes('english') || l === 'en' || l.startsWith('en-') || l.includes('tanglish'));
  if (tamil && english) {
    return { languageCode: 'ta-IN', languageStyle: 'TANGLISH' };
  }
  if (tamil) {
    return { languageCode: 'ta-IN', languageStyle: 'TAMIL' };
  }
  return { languageCode: 'en-IN', languageStyle: 'ENGLISH' };
}

function defaultObjective(lead: VoiceCallLeadSnapshot, business: VoiceCallBusinessProfile): string {
  if (lead.status === 'FOLLOW_UP' || lead.lastOutcome === 'CALLBACK_REQUESTED') {
    return `Follow up on the earlier conversation, answer questions about ${clean(business.productsOrServices, 120) || 'our offer'} and book the next step.`;
  }
  return `Understand what ${firstName(lead.contactName) || 'the customer'} needs, explain ${clean(business.productsOrServices, 120) || 'our offer'} briefly and get a clear yes, a callback time, or a no.`;
}

function openingFor(style: VoiceLanguageStyle, agent: string, customer: string, businessName: string): string {
  const who = customer ? ` ${customer}` : '';
  if (style === 'TAMIL') {
    return `வணக்கம்${who}! நான் ${businessName} இருந்து ${agent} பேசுறேன். உங்க enquiry பத்தி இரண்டு நிமிஷம் பேசலாமா?`;
  }
  if (style === 'TANGLISH') {
    return `Vanakkam${who}! Naan ${businessName} la irundhu ${agent} pesuren. Unga enquiry pathi rendu nimisham pesalaama?`;
  }
  return `Hello${who}! This is ${agent} calling from ${businessName}. Do you have two minutes to talk about your enquiry?`;
}

function styleInstruction(style: VoiceLanguageStyle): string {
  if (style === 'TAMIL') {
    return 'Speak in simple spoken Tamil. Use common English words for prices, products and numbers.';
  }
  if (style === 'TANGLISH') {
    return 'Speak natural Chennai-style Tanglish (Tamil mixed with everyday English). Switch fully to English or Tamil if the customer does.';
  }
  return 'Speak in clear, friendly Indian English. Switch to Tamil if the customer prefers it.';
}

function formatHistory(history: VoiceCallHistoryItem[]): string {
  return [...history]
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, MAX_HISTORY_ITEMS)
    .reverse()
    .map((item) => {
      const who = item.kind === 'LEAD_MESSAGE' ? 'Customer' : item.kind === 'BUSINESS_MESSAGE' ? 'Business' : 'Note';
      return `- ${who}: ${clean(item.text, 220)}`;
    })
    .join('\n');
}

export function buildVoiceCallContext(input: BuildVoiceCallContextInput): VoiceCallContext {
  const { business, lead } = input;
  const persona = input.playbook?.persona ?? {};
  const languages = [
    ...(business.customerLanguages ?? []),
    ...(persona.languages ?? [])
  ];
  const { languageCode, languageStyle } = resolveVoiceLanguage(languages.length > 0 ? languages : ['English']);
  const businessName = clean(business.businessName, 80) || 'our business';
  const agentName = clean(persona.name, 40) || 'Jeenu';
  const customer = firstName(lead.contactName);
  const objective = clean(input.customObjective, 400) || defaultObjective(lead, business);
  const tone = clean(business.brandTone, 120) || clean(persona.tone, 120) || 'warm, respectful and to the point';
  const openingLine = openingFor(languageStyle, agentName, customer, businessName);

  const faqs = (input.playbook?.faqs ?? [])
    .slice(0, 5)
    .map((f) => `- Q: ${clean(f.question, 160)} A: ${clean(f.answer, 260)}`)
    .join('\n');
  const objections = (input.playbook?.objections ?? [])
    .slice(0, 4)
    .map((o) => `- "${clean(o.objection, 140)}" -> ${clean(o.response, 240)}`)
    .join('\n');
  const history = formatHistory(input.history ?? []);

  const sections = [
    `You are ${agentName}, a phone sales assistant for ${businessName}${business.city ? ` in ${clean(business.city, 60)}` : ''}.`,
    `${styleInstruction(languageStyle)} Tone: ${tone}. Keep each turn under two short sentences.`,
    `Goal of this call: ${objective}`,
    business.productsOrServices ? `What we sell: ${clean(business.productsOrServices, 500)}` : '',
    business.priceRange ? `Price range: ${clean(business.priceRange, 120)}` : '',
    `Customer: ${clean(lead.contactName, 80)}${lead.companyName ? ` (${clean(lead.companyName, 80)})` : ''}${lead.city ? `, ${clean(lead.city, 60)}` : ''}. Pipeline stage: ${lead.status}.`,
    lead.aiSummary ? `What we know so far: ${clean(lead.aiSummary, 500)}` : '',
    history ? `Recent history:\n${history}` : '',
    faqs ? `FAQs:\n${faqs}` : '',
    objections ? `Objection handling:\n${objections}` : '',
    (persona.doList ?? []).length > 0 ? `Always: ${(persona.doList ?? []).slice(0, 4).map((d) => clean(d, 120)).join('; ')}` : '',
    (persona.dontList ?? []).length > 0 ? `Never: ${(persona.dontList ?? []).slice(0, 4).map((d) => clean(d, 120)).join('; ')}` : '',
    'Never invent prices, discounts or promises that are not listed above. If unsure, offer a callback from the owner.',
    'If the customer says they are busy, ask for a good callback time and end politely. If they are not interested, thank them and end the call.',
    'At the end, classify the call as one of: INTERESTED, CALLBACK_REQUESTED, NOT_INTERESTED, NO_ANSWER, and write a 2-line summary.'
  ].filter((s) => s.length > 0);

  const systemPrompt = sections.join('\n\n').slice(0, MAX_PROMPT_CHARS);

  return {
    languageCode,
    languageStyle,
    agentName,
    objective,
    openingLine,
    systemPrompt,
    variables: {
      business_name: businessName,
      agent_name: agentName,
      customer_name: customer || clean(lead.contactName, 80),
      language: languageCode,
      language_style: languageStyle,
      objective,
      opening_line: openingLine,
      products: clean(business.productsOrServices, 300),
      lead_stage: lead.status,
      call_context: systemPrompt
    }
  };
}

/* ------------------------------------------------------------------ */
/* Webhook normalization                                               */
/* ------------------------------------------------------------------ */

export const voiceWebhookBodySchema = z.record(z.unknown());

export interface NormalizedVoiceWebhook {
  providerCallId: string | null;
  callId: string | null;
  status: AiCallStatus;
  outcome: AiCallOutcome | null;
  durationSec: number | null;
  transcript: string | null;
  summary: string | null;
  recordingUrl: string | null;
}

function pick(source: Record<string, unknown>, path: string): unknown {
  let current: unknown = source;
  for (const part of path.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function firstString(source: Record<string, unknown>, paths: string[]): string | null {
  for (const path of paths) {
    const value = pick(source, path);
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
  }
  return null;
}

function firstNumber(source: Record<string, unknown>, paths: string[]): number | null {
  for (const path of paths) {
    const value = pick(source, path);
    const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
    if (Number.isFinite(num) && num >= 0) {
      return Math.round(num);
    }
  }
  return null;
}

function transcriptText(source: Record<string, unknown>): string | null {
  for (const path of ['transcript', 'data.transcript', 'conversation.transcript', 'Transcript']) {
    const value = pick(source, path);
    if (typeof value === 'string' && value.trim()) {
      return value.trim().slice(0, 20000);
    }
    if (Array.isArray(value) && value.length > 0) {
      const lines = value
        .map((turn) => {
          if (typeof turn === 'string') {
            return turn;
          }
          if (turn && typeof turn === 'object') {
            const t = turn as Record<string, unknown>;
            const role = typeof t['role'] === 'string' ? t['role'] : typeof t['speaker'] === 'string' ? t['speaker'] : '';
            const text = typeof t['content'] === 'string' ? t['content'] : typeof t['text'] === 'string' ? t['text'] : '';
            return text ? `${role ? `${role}: ` : ''}${text}` : '';
          }
          return '';
        })
        .filter((line) => line.length > 0);
      if (lines.length > 0) {
        return lines.join('\n').slice(0, 20000);
      }
    }
  }
  return null;
}

const OUTCOME_ALIASES: Record<string, AiCallOutcome> = {
  INTERESTED: 'INTERESTED',
  HOT: 'INTERESTED',
  QUALIFIED: 'INTERESTED',
  YES: 'INTERESTED',
  CALLBACK: 'CALLBACK_REQUESTED',
  CALLBACK_REQUESTED: 'CALLBACK_REQUESTED',
  CALL_BACK: 'CALLBACK_REQUESTED',
  BUSY: 'CALLBACK_REQUESTED',
  NOT_INTERESTED: 'NOT_INTERESTED',
  NO: 'NOT_INTERESTED',
  REJECTED: 'NOT_INTERESTED',
  NO_ANSWER: 'NO_ANSWER',
  'NO-ANSWER': 'NO_ANSWER',
  NOANSWER: 'NO_ANSWER',
  UNANSWERED: 'NO_ANSWER',
  MISSED: 'NO_ANSWER',
  FAILED: 'NO_ANSWER',
  CANCELED: 'NO_ANSWER',
  CANCELLED: 'NO_ANSWER'
};

export function parseCallOutcome(raw: string | null | undefined): AiCallOutcome | null {
  if (!raw) {
    return null;
  }
  const key = raw.trim().toUpperCase().replace(/\s+/g, '_');
  return OUTCOME_ALIASES[key] ?? null;
}

const TERMINAL_STATUSES = new Set([
  'COMPLETED',
  'COMPLETE',
  'ENDED',
  'DONE',
  'NO-ANSWER',
  'NO_ANSWER',
  'BUSY',
  'FAILED',
  'CANCELED',
  'CANCELLED',
  'ERROR'
]);

/**
 * Accepts the documented `{ providerCallId, durationSec, transcript, summary, outcome }` shape
 * as well as Bolna execution payloads and Exotel form callbacks.
 */
export function normalizeVoiceWebhook(body: Record<string, unknown>): NormalizedVoiceWebhook {
  const providerCallId = firstString(body, [
    'providerCallId',
    'execution_id',
    'executionId',
    'id',
    'call_id',
    'CallSid',
    'data.execution_id',
    'data.id'
  ]);
  const callId = firstString(body, [
    'callId',
    'context_details.recipient_data.jeenu_call_id',
    'user_data.jeenu_call_id',
    'CustomField'
  ]);
  const rawStatus = (firstString(body, ['status', 'Status', 'CallStatus', 'data.status']) ?? '').toUpperCase();
  const outcome =
    parseCallOutcome(
      firstString(body, [
        'outcome',
        'extracted_data.outcome',
        'data.outcome',
        'disposition',
        'extracted_data.call_outcome'
      ])
    ) ??
    (['NO-ANSWER', 'NO_ANSWER', 'BUSY', 'FAILED', 'CANCELED', 'CANCELLED'].includes(rawStatus)
      ? 'NO_ANSWER'
      : null);

  const summary = firstString(body, ['summary', 'data.summary', 'extracted_data.summary', 'Summary']);
  const transcript = transcriptText(body);
  const isTerminal = outcome !== null || TERMINAL_STATUSES.has(rawStatus) || Boolean(summary || transcript);
  const status: AiCallStatus = !isTerminal
    ? 'INITIATED'
    : rawStatus === 'ERROR' && !outcome
      ? 'FAILED'
      : 'COMPLETED';

  return {
    providerCallId,
    callId: callId && /^[0-9a-f-]{36}$/i.test(callId) ? callId : null,
    status,
    outcome,
    durationSec: firstNumber(body, [
      'durationSec',
      'duration',
      'conversation_duration',
      'telephony_data.duration',
      'ConversationDuration',
      'Duration'
    ]),
    transcript,
    summary: summary ? summary.slice(0, 2000) : null,
    recordingUrl: firstString(body, ['recordingUrl', 'recording_url', 'telephony_data.recording_url', 'RecordingUrl'])
  };
}

/** INTERESTED -> QUALIFIED, NOT_INTERESTED -> LOST, CALLBACK -> FOLLOW_UP, NO_ANSWER keeps the stage. */
export function leadStatusForOutcome(outcome: AiCallOutcome | null): 'QUALIFIED' | 'LOST' | 'FOLLOW_UP' | null {
  if (outcome === 'INTERESTED') {
    return 'QUALIFIED';
  }
  if (outcome === 'NOT_INTERESTED') {
    return 'LOST';
  }
  if (outcome === 'CALLBACK_REQUESTED') {
    return 'FOLLOW_UP';
  }
  return null;
}

/** TRAI-friendly calling window: 9 AM – 8 PM IST. */
export const AI_CALL_WINDOW_IST = { startHour: 9, endHour: 20 } as const;
