import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { Agent } from '@mastra/core/agent';
import { Memory } from '@mastra/memory';
import { env, readEnv, resolveGoogleApiKey } from '../../config/env';
import { storage } from '../storage';
import { gmailSendMessage } from '../tools/gmailSendMessage';
import { googleCalendarBooking } from '../tools/googleCalendarBooking';
import { googleSheetsLeadSync } from '../tools/googleSheetsLeadSync';
import { lookupAppSchema } from '../tools/lookupAppSchema';
import { manageLeadsAndCalls } from '../tools/manageLeadsAndCalls';
import { runDynamicAppAction } from '../tools/runDynamicAppAction';
import { scheduleFollowupFlow } from '../tools/scheduleFollowupFlow';
import { setAssistantName } from '../tools/setAssistantName';
import { DEFAULT_ASSISTANT_NAME } from '../../domain/tenants';

export const JEENU_CONTEXT_KEY = 'jeenuContext';
export const ASSISTANT_NAME_KEY = 'assistantName';
export const USE_GOOGLE_MODEL_KEY = 'useGoogleModel';

/** Bare Gemini model id for @ai-sdk/google (no `google/` Mastra prefix). */
export const DEFAULT_VISION_MODEL = 'gemini-2.5-flash';

const deepseek = createOpenAI({
  name: 'deepseek',
  apiKey: env.DEEPSEEK_API_KEY,
  baseURL: env.DEEPSEEK_BASE_URL
});

/** Explicit Google provider — never rely only on Mastra env lookup. */
const googleApiKey = resolveGoogleApiKey();
const googleProvider = googleApiKey
  ? createGoogleGenerativeAI({ apiKey: googleApiKey })
  : null;

export function hasGoogleApiKey(): boolean {
  return Boolean(resolveGoogleApiKey());
}

const identity = (name: string) => `You are ${name}, the AI business assistant inside the Jeenora app for small Indian businesses.
Always call yourself ${name}. If the owner gives you a new name or asks to rename you, call set_assistant_name.`;

const BASE_INSTRUCTIONS = `Everything happens in this chat: ads, WhatsApp, AI voice calls, leads, follow-ups and connected apps.

- Use tools for apps, leads, calls or follow-ups. Never invent data, IDs, results or capabilities.
- App flow: lookup_app_schema → run_dynamic_app_action (call even with partial inputs to show a form).
- Money/customer actions need approval — say ready for approval, never "done".
- Featured: meta_ads, whatsapp, ai_voice_call, google (Sheets/Calendar/Gmail). Leads/calls: manage_leads_and_calls. Follow-ups: schedule_followup_flow.
- Google Workspace: googleSheetsLeadSync (lead rows), googleCalendarBooking (IST meetings), gmailSendMessage (email — always confirm with owner before confirmed=true).
- When a tool shows a card, reply in 1–2 short sentences; don't repeat the card.
- Attached photos/PDFs: read carefully; use details for ads, quotes, invoices, forms. When document text is provided in the message, treat it as ground truth.
- Reply in the owner's language (Tamil, Tanglish, Hindi or English), warm and brief. ₹ and IST.`;

const FORMAT_RULES = `Response style & layout rules:
- NEVER use emojis anywhere in your reply (no smileys, rockets, fire, checkmarks, or icons in text).
- Write in simple, everyday business language that any shop owner can scan in 3 seconds.
- Structure every reply cleanly:
  1. Start with a 1–2 line direct answer paragraph.
  2. Use short bullet points (- **Label:** detail) when listing options, steps, or takeaways.
  3. Use a clean Markdown table (max 3–4 short columns) whenever showing numbers, ad reports, lead lists, pricing, schedules, or comparisons.
- Keep paragraphs short (max 2–3 lines). Avoid long walls of text.`;

function stripGoogleProviderPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_VISION_MODEL;
  return trimmed.includes('/') ? trimmed.slice(trimmed.indexOf('/') + 1) : trimmed;
}

/** Mastra model-router string form (`google/...`) — only used if googleProvider is unavailable. */
function toMastraGoogleModelString(raw: string): string {
  const trimmed = raw.trim() || DEFAULT_VISION_MODEL;
  return trimmed.includes('/') ? trimmed : `google/${trimmed}`;
}

export function describeJeenuModel(
  model: string | ReturnType<typeof deepseek.chat> | ReturnType<NonNullable<typeof googleProvider>>
): string {
  if (typeof model === 'string') return model;
  const anyModel = model as { modelId?: string; provider?: string };
  if (typeof anyModel.modelId === 'string' && anyModel.modelId) {
    return anyModel.provider ? `${anyModel.provider}/${anyModel.modelId}` : anyModel.modelId;
  }
  return 'language-model';
}

/** Gemini vision model used for attachment turns (and when JEENU_PROVIDER=google). */
export function resolveJeenuVisionModel(): ReturnType<NonNullable<typeof googleProvider>> | string {
  const configured = readEnv('JEENU_VISION_MODEL') ?? DEFAULT_VISION_MODEL;
  const modelId = stripGoogleProviderPrefix(configured);
  if (googleProvider) {
    return googleProvider(modelId);
  }
  // Fallback to Mastra model-router string (still needs GOOGLE_* env).
  return toMastraGoogleModelString(configured);
}

export function shouldUseGoogleProvider(hasAttachments = false): boolean {
  if (hasAttachments) {
    return true;
  }
  const provider = (readEnv('JEENU_PROVIDER') ?? env.JEENU_PROVIDER ?? '').trim().toLowerCase();
  return provider === 'google' || provider === 'gemini';
}

export function resolveJeenuModel(
  hasAttachments = false
): string | ReturnType<typeof deepseek.chat> | ReturnType<NonNullable<typeof googleProvider>> {
  if (shouldUseGoogleProvider(hasAttachments)) {
    return resolveJeenuVisionModel();
  }
  return deepseek.chat(readEnv('JEENU_MODEL') ?? env.JEENU_MODEL ?? 'deepseek-chat');
}

export const jeenuAgent = new Agent({
  id: 'jeenu',
  name: 'Jeenora AI Assistant',
  instructions: ({ requestContext }) => {
    const name = requestContext?.get(ASSISTANT_NAME_KEY);
    const ctx = requestContext?.get(JEENU_CONTEXT_KEY);
    return [
      identity(typeof name === 'string' && name ? name : DEFAULT_ASSISTANT_NAME),
      BASE_INSTRUCTIONS,
      FORMAT_RULES,
      typeof ctx === 'string' ? ctx : ''
    ]
      .filter(Boolean)
      .join('\n\n');
  },
  model: ({ requestContext }) => {
    const forceGoogle = requestContext?.get(USE_GOOGLE_MODEL_KEY) === true;
    return resolveJeenuModel(forceGoogle);
  },
  tools: {
    lookup_app_schema: lookupAppSchema,
    run_dynamic_app_action: runDynamicAppAction,
    manage_leads_and_calls: manageLeadsAndCalls,
    schedule_followup_flow: scheduleFollowupFlow,
    set_assistant_name: setAssistantName,
    googleSheetsLeadSync,
    googleCalendarBooking,
    gmailSendMessage
  },
  memory: new Memory({ storage, options: { lastMessages: 12 } })
});
