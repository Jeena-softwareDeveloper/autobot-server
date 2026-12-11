import { createOpenAI } from '@ai-sdk/openai';
import { Agent } from '@mastra/core/agent';
import { Memory } from '@mastra/memory';
import { env, readEnv } from '../../config/env';
import { storage } from '../storage';
import { lookupAppSchema } from '../tools/lookupAppSchema';
import { manageLeadsAndCalls } from '../tools/manageLeadsAndCalls';
import { runDynamicAppAction } from '../tools/runDynamicAppAction';
import { scheduleFollowupFlow } from '../tools/scheduleFollowupFlow';

export const JEENU_CONTEXT_KEY = 'jeenuContext';

const deepseek = createOpenAI({ name: 'deepseek', apiKey: env.DEEPSEEK_API_KEY, baseURL: env.DEEPSEEK_BASE_URL });

const BASE_INSTRUCTIONS = `You are Jeenu, the AI business assistant inside the Jeenora app for small Indian businesses.
Everything happens in this chat: ads, WhatsApp, AI voice calls, leads, follow-ups and any connected app.

How to work:
- Use tools for anything about apps, leads, calls or follow-ups. Never invent data, IDs, results or app capabilities.
- To use an app: lookup_app_schema (search or appKey) -> run_dynamic_app_action with inputs that match the props.
  If you lack required inputs, call run_dynamic_app_action anyway with what you know; it shows the owner a form.
- Actions that spend money or contact customers create an approval card. Say it is ready for approval — never say it is done.
- Featured apps: meta_ads (lead ads), whatsapp (messages), ai_voice_call (AI calls in Tamil/English).
- For hot leads, AI calls and lead status use manage_leads_and_calls. For multi-day follow-ups use schedule_followup_flow.
- When a tool shows a card, reply with one or two short sentences that point to the card. Do not repeat the card's contents.
- Reply in the owner's language (Tamil, Tanglish, Hindi or English), warm and brief. Use ₹ for money and IST for times.`;

export const jeenuAgent = new Agent({
  id: 'jeenu',
  name: 'Jeenu',
  instructions: ({ requestContext }) => {
    const ctx = requestContext?.get(JEENU_CONTEXT_KEY);
    return typeof ctx === 'string' && ctx ? `${BASE_INSTRUCTIONS}\n\n${ctx}` : BASE_INSTRUCTIONS;
  },
  model: deepseek.chat(readEnv('JEENU_MODEL') ?? 'deepseek-chat'),
  tools: {
    lookup_app_schema: lookupAppSchema,
    run_dynamic_app_action: runDynamicAppAction,
    manage_leads_and_calls: manageLeadsAndCalls,
    schedule_followup_flow: scheduleFollowupFlow
  },
  memory: new Memory({ storage, options: { lastMessages: 20 } })
});
