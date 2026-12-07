import { z } from 'zod';

export const jeenuChatMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string().trim().min(1).max(2000)
});

export const jeenuChatBodySchema = z.object({
  message: z.string().trim().min(1).max(2000),
  history: z.array(jeenuChatMessageSchema).max(12).optional().default([])
});

export type JeenuChatMessageInput = z.infer<typeof jeenuChatMessageSchema>;
export type JeenuChatInput = z.infer<typeof jeenuChatBodySchema>;
