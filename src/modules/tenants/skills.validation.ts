import { z } from 'zod';

export const skillCategorySchema = z.enum([
  'PRICING',
  'CATALOG',
  'FAQ',
  'POLICY',
  'WORKFLOW'
]);

export const createTenantSkillBodySchema = z.object({
  title: z.string().trim().min(2).max(120),
  category: skillCategorySchema.default('WORKFLOW'),
  customPrompt: z.string().trim().min(5).max(2000),
  isEnabled: z.boolean().default(true)
});

export const updateTenantSkillBodySchema = z
  .object({
    title: z.string().trim().min(2).max(120).optional(),
    category: skillCategorySchema.optional(),
    customPrompt: z.string().trim().min(5).max(2000).optional(),
    isEnabled: z.boolean().optional()
  })
  .refine((val) => Object.keys(val).length > 0, {
    message: 'Provide at least one field to update'
  });

export const tenantSkillParamsSchema = z.object({
  skillId: z.string().uuid()
});

export type CreateTenantSkillInput = z.infer<typeof createTenantSkillBodySchema>;
export type UpdateTenantSkillInput = z.infer<typeof updateTenantSkillBodySchema>;
export type TenantSkillParams = z.infer<typeof tenantSkillParamsSchema>;
