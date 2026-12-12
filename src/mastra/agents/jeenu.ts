import { createOpenAI } from '@ai-sdk/openai';
import { Agent } from '@mastra/core/agent';
import { Memory } from '@mastra/memory';
import { env, readEnv } from '../../config/env';
import { storage } from '../storage';
import { lookupAppSchema } from '../tools/lookupAppSchema';
import { manageLeadsAndCalls } from '../tools/manageLeadsAndCalls';
import { runDynamicAppAction } from '../tools/runDynamicAppAction';
import { scheduleFollowupFlow } from '../tools/scheduleFollowupFlow';
import { setAssistantName } from '../tools/setAssistantName';
import { DEFAULT_ASSISTANT_NAME } from '../../domain/tenants';

export const JEENU_CONTEXT_KEY = 'jeenuContext';
export const ASSISTANT_NAME_KEY = 'assistantName';
export const USE_GOOGLE_MODEL_KEY = 'useGoogleModel';

export const DEFAULT_VISION_MODEL = 'google/gemini-3.5-flash-lite';

const deepseek = createOpenAI({
  name: 'deepseek',
  apiKey: env.DEEPSEEK_API_KEY,
  baseURL: env.DEEPSEEK_BASE_URL
});

const identity = (name: string) => `You are ${name}, the AI business assistant inside the Jeenora app for small Indian businesses.
Always call yourself ${name}. If the owner gives you a new name or asks to rename you, call set_assistant_name.`;

const BASE_INSTRUCTIONS = `Everything happens in this chat: ads, WhatsApp, AI voice calls, leads, follow-ups and any connected app.

How to work:
- Use tools for anything about apps, leads, calls or follow-ups. Never invent data, IDs, results or app capabilities.
- To use an app: lookup_app_schema (search or appKey) -> run_dynamic_app_action with inputs that match the props.
  If you lack required inputs, call run_dynamic_app_action anyway with what you know; it shows the owner a form.
- Actions that spend money or contact customers create an approval card. Say it is ready for approval — never say it is done.
- Featured apps: meta_ads (lead ads), whatsapp (messages), ai_voice_call (AI calls in Tamil/English).
- For hot leads, AI calls and lead status use manage_leads_and_calls. For multi-day follow-ups use schedule_followup_flow.
- When a tool shows a card, reply with one or two short sentences that point to the card. Do not repeat the card's contents.
- When the owner attaches a photo, invoice, price list or PDF, read it carefully and use the details to answer, draft ads, quote prices, or fill forms.
- Reply in the owner's language (Tamil, Tanglish, Hindi or English), warm and brief. Use ₹ for money and IST for times.`;

function normalizeGoogleModelId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return DEFAULT_VISION_MODEL;
  }
  return trimmed.includes('/') ? trimmed : `google/${trimmed}`;
}

/** Gemini vision model used for image/PDF turns (and when JEENU_PROVIDER=google). */
export function resolveJeenuVisionModel(): string {
  return normalizeGoogleModelId(readEnv('JEENU_VISION_MODEL') ?? DEFAULT_VISION_MODEL);
}

export function shouldUseGoogleProvider(hasAttachments = false): boolean {
  if (hasAttachments) {
    return true;
  }
  const provider = (readEnv('JEENU_PROVIDER') ?? env.JEENU_PROVIDER ?? '').trim().toLowerCase();
  return provider === 'google' || provider === 'gemini';
}

export function resolveJeenuModel(hasAttachments = false): string | ReturnType<typeof deepseek.chat> {
  if (shouldUseGoogleProvider(hasAttachments)) {
    return resolveJeenuVisionModel();
  }
  return deepseek.chat(readEnv('JEENU_MODEL') ?? env.JEENU_MODEL ?? 'deepseek-chat');
}

export const jeenuAgent = new Agent({
  id: 'jeenu',
  name: 'Business AI Assistant',
  instructions: ({ requestContext }) => {
    const name = requestContext?.get(ASSISTANT_NAME_KEY);
    const ctx = requestContext?.get(JEENU_CONTEXT_KEY);
    return [identity(typeof name === 'string' && name ? name : DEFAULT_ASSISTANT_NAME), BASE_INSTRUCTIONS, typeof ctx === 'string' ? ctx : '']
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
    set_assistant_name: setAssistantName
  },
  memory: new Memory({ storage, options: { lastMessages: 20 } })
});
