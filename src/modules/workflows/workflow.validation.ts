import { z } from 'zod';

export const workflowParamsSchema = z.object({
  id: z.string().uuid()
});

export const updateWorkflowBodySchema = z
  .object({
    enabled: z.boolean().optional(),
    messages: z.record(z.string().min(1).max(60), z.string().trim().min(2).max(700)).optional()
  })
  .refine((val) => val.enabled !== undefined || (val.messages && Object.keys(val.messages).length > 0), {
    message: 'Provide enabled or messages'
  });

export const listWorkflowRunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional().default(20)
});

export type WorkflowParamsInput = z.infer<typeof workflowParamsSchema>;
export type UpdateWorkflowInput = z.infer<typeof updateWorkflowBodySchema>;
export type ListWorkflowRunsQuery = z.infer<typeof listWorkflowRunsQuerySchema>;
