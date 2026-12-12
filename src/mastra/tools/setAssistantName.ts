import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { MAX_ASSISTANT_NAME_LENGTH, setAssistantName as saveAssistantName } from '../../domain/tenants';
import { chatTurn } from './context';

export const setAssistantName = createTool({
  id: 'set_assistant_name',
  description:
    "Rename the business's AI assistant (you). Use when the owner gives you a name or asks to change it, e.g. 'call yourself Priya'. " +
    'The new name is used in this chat, WhatsApp replies and AI calls.',
  inputSchema: z.object({
    name: z.string().min(1).max(MAX_ASSISTANT_NAME_LENGTH).describe('The new assistant name, exactly as the owner wants it')
  }),
  execute: async (input, context) => {
    const turn = chatTurn(context);
    const name = await saveAssistantName(turn.tenantId, input.name);
    turn.assistantName = name;
    return { ok: true, assistantName: name };
  }
});
