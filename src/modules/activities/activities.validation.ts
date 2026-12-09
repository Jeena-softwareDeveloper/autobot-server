import { z } from 'zod';

export const liveActivitiesQuerySchema = z.object({
  type: z.enum(['all', 'leads', 'dues']).optional().default('all')
});

export type LiveActivitiesQuery = z.infer<typeof liveActivitiesQuerySchema>;
