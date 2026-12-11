import { z } from 'zod';

export const jeenuChatMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string().trim().min(1).max(2000)
});

export const JEENU_CHAT_IMAGE_MAX_BASE64_CHARS = 6_000_000;

export const jeenuChatImageSchema = z.object({
  base64: z
    .string()
    .min(100)
    .max(JEENU_CHAT_IMAGE_MAX_BASE64_CHARS)
    .regex(/^[A-Za-z0-9+/=\r\n]+$/, 'Image must be base64 encoded'),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'])
});

export const jeenuChatBodySchema = z
  .object({
    message: z.string().trim().max(2000).optional().default(''),
    sessionId: z.string().uuid().optional(),
    history: z.array(jeenuChatMessageSchema).max(12).optional().default([]),
    image: jeenuChatImageSchema.optional(),
    documentFileId: z.string().uuid().optional()
  })
  .refine((body) => body.message.length > 0 || Boolean(body.image) || Boolean(body.documentFileId), {
    message: 'Message, image or document is required',
    path: ['message']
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
