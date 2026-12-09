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
  sessionId: z.string().uuid().optional()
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

export type JeenuChatMessageInput = z.infer<typeof jeenuChatMessageSchema>;
export type JeenuChatInput = z.infer<typeof jeenuChatBodySchema>;
export type JeenuHistoryQueryInput = z.infer<typeof jeenuHistoryQuerySchema>;
export type JeenuRecordHistoryInput = z.infer<typeof jeenuRecordHistoryBodySchema>;
export type JeenuSessionParamsInput = z.infer<typeof jeenuSessionParamsSchema>;
export type JeenuApproveInput = z.infer<typeof jeenuApproveBodySchema>;
