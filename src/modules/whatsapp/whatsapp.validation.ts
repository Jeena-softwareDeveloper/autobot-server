import { z } from 'zod';

export const whatsappCallbackQuerySchema = z.object({
  code: z.string().min(1).optional(),
  state: z.string().min(1),
  error: z.string().optional(),
  error_description: z.string().optional()
});

export type WhatsAppCallbackQuery = z.infer<typeof whatsappCallbackQuerySchema>;
