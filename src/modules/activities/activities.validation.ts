import { z } from 'zod';

export const liveActivitiesQuerySchema = z.object({
  type: z.enum(['all', 'leads', 'dues']).optional().default('all')
});

export const botChannelParamsSchema = z.object({
  channel: z.enum(['meta_ads', 'whatsapp', 'instagram', 'upi_pay'])
});

export const botChannelQuerySchema = z.object({
  range: z.enum(['today', '7d', 'all']).optional().default('all'),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50)
});

export type LiveActivitiesQuery = z.infer<typeof liveActivitiesQuerySchema>;
export type BotChannelParams = z.infer<typeof botChannelParamsSchema>;
export type BotChannelQuery = z.infer<typeof botChannelQuerySchema>;
