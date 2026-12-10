import { z } from 'zod';

export const jeenuChatMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string().trim().min(1).max(2000)
});

export const jeenuChatBodySchema = z.object({
  message: z.string().trim().min(1).max(2000),
  sessionId: z.string().uuid().optional(),
  history: z.array(jeenuChatMessageSchema).max(12).optional().default([])
});

export const jeenuHistoryQuerySchema = z.object({
  sessionId: z.string().uuid().optional(),
  beforeId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(5).max(50).optional().default(20),
  sessionsLimit: z.coerce.number().int().min(5).max(30).optional().default(15)
});

export const jeenuRecordHistoryBodySchema = z.object({
  sessionId: z.string().uuid().optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        text: z.string().trim().min(1).max(4000),
        intent: z.string().trim().optional(),
        uiWidget: z.record(z.unknown()).nullable().optional()
      })
    )
    .min(1)
    .max(6)
});

export const jeenuSessionParamsSchema = z.object({
  sessionId: z.string().uuid()
});

export const jeenuApproveBodySchema = z.object({
  pendingActionId: z.string().uuid(),
  decision: z.enum(['APPROVE', 'REJECT']).default('APPROVE')
});

export const jeenuMemoryParamsSchema = z.object({
  id: z.string().uuid()
});

export type JeenuChatMessageInput = z.infer<typeof jeenuChatMessageSchema>;
export type JeenuChatInput = z.infer<typeof jeenuChatBodySchema>;
export type JeenuHistoryQueryInput = z.infer<typeof jeenuHistoryQuerySchema>;
export type JeenuRecordHistoryInput = z.infer<typeof jeenuRecordHistoryBodySchema>;
export type JeenuSessionParamsInput = z.infer<typeof jeenuSessionParamsSchema>;
export type JeenuApproveInput = z.infer<typeof jeenuApproveBodySchema>;
export type JeenuMemoryParamsInput = z.infer<typeof jeenuMemoryParamsSchema>;
