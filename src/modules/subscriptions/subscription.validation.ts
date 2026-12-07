import { z } from 'zod';

const PLAN_CODE_REGEX = /^[A-Z0-9_]{3,50}$/;

const quotasObjectSchema = z.object({
  leads: z.coerce.number().int().min(1).max(10_000_000),
  aiReplies: z.coerce.number().int().min(1).max(10_000_000),
  invoices: z.coerce.number().int().min(1).max(10_000_000),
  reminders: z.coerce.number().int().min(1).max(10_000_000)
});

export const planIdParamsSchema = z.object({
  planId: z.string().uuid()
});

export const orderIdParamsSchema = z.object({
  orderId: z.string().uuid()
});

export const createPlanBodySchema = z
  .object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(
        PLAN_CODE_REGEX,
        'Code must be 3-50 uppercase alphanumeric or underscore characters'
      ),
    name: z.string().trim().min(2).max(80),
    description: z.string().trim().max(300).nullable().optional(),
    billingCycle: z.enum(['MONTHLY', 'QUARTERLY', 'YEARLY']).optional(),
    durationDays: z.coerce.number().int().min(1).max(3650).optional(),
    billingCycleDays: z.coerce.number().int().min(1).max(3650).optional(),
    priceInr: z.coerce.number().int().min(1).max(10_000_000).optional(),
    priceUsd: z.coerce.number().int().min(1).max(1_000_000).nullable().optional(),
    pricePaise: z.coerce
      .bigint()
      .refine((v) => v >= 100n && v <= 100_000_000_00n, {
        message: 'pricePaise must be between 100 and 10000000000'
      })
      .optional(),
    badgeText: z.string().trim().max(40).nullable().optional(),
    features: z.array(z.string().trim().min(1).max(160)).max(15).optional(),
    featuresJson: z.array(z.string().trim().min(1).max(160)).max(15).optional(),
    quotasJson: quotasObjectSchema.optional(),
    monthlyLeadScrapeLimit: z.coerce.number().int().min(1).max(10_000_000).optional(),
    monthlyAiReplyLimit: z.coerce.number().int().min(1).max(10_000_000).optional(),
    monthlyVoiceBillLimit: z.coerce.number().int().min(1).max(10_000_000).optional(),
    monthlySmsLimit: z.coerce.number().int().min(1).max(10_000_000).optional(),
    isPopular: z.boolean().default(false),
    isActive: z.boolean().default(true),
    sortOrder: z.coerce.number().int().min(0).max(10000).default(0)
  })
  .refine((data) => data.priceInr !== undefined || data.pricePaise !== undefined, {
    message: 'priceInr or pricePaise is required'
  });

export const updatePlanBodySchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(300).nullable().optional(),
    billingCycle: z.enum(['MONTHLY', 'QUARTERLY', 'YEARLY']).optional(),
    durationDays: z.coerce.number().int().min(1).max(3650).optional(),
    billingCycleDays: z.coerce.number().int().min(1).max(3650).optional(),
    priceInr: z.coerce.number().int().min(1).max(10_000_000).optional(),
    priceUsd: z.coerce.number().int().min(1).max(1_000_000).nullable().optional(),
    pricePaise: z.coerce
      .bigint()
      .refine((v) => v >= 100n && v <= 100_000_000_00n, {
        message: 'pricePaise must be between 100 and 10000000000'
      })
      .optional(),
    badgeText: z.string().trim().max(40).nullable().optional(),
    features: z.array(z.string().trim().min(1).max(160)).max(15).optional(),
    featuresJson: z.array(z.string().trim().min(1).max(160)).max(15).optional(),
    quotasJson: quotasObjectSchema.optional(),
    monthlyLeadScrapeLimit: z.coerce.number().int().min(1).max(10_000_000).optional(),
    monthlyAiReplyLimit: z.coerce.number().int().min(1).max(10_000_000).optional(),
    monthlyVoiceBillLimit: z.coerce.number().int().min(1).max(10_000_000).optional(),
    monthlySmsLimit: z.coerce.number().int().min(1).max(10_000_000).optional(),
    isPopular: z.boolean().optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.coerce.number().int().min(0).max(10000).optional()
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.description !== undefined ||
      data.billingCycle !== undefined ||
      data.durationDays !== undefined ||
      data.billingCycleDays !== undefined ||
      data.priceInr !== undefined ||
      data.priceUsd !== undefined ||
      data.pricePaise !== undefined ||
      data.badgeText !== undefined ||
      data.features !== undefined ||
      data.featuresJson !== undefined ||
      data.quotasJson !== undefined ||
      data.monthlyLeadScrapeLimit !== undefined ||
      data.monthlyAiReplyLimit !== undefined ||
      data.monthlyVoiceBillLimit !== undefined ||
      data.monthlySmsLimit !== undefined ||
      data.isPopular !== undefined ||
      data.isActive !== undefined ||
      data.sortOrder !== undefined,
    { message: 'At least one plan field must be provided' }
  );

export const createCheckoutBodySchema = z.object({
  planId: z.string().uuid()
});

export const demoCheckoutActionQuerySchema = z.object({
  action: z.enum(['pay', 'cancel']).default('pay')
});

export const callbackRedirectQuerySchema = z.object({
  orderId: z.string().uuid().optional(),
  status: z.string().trim().max(40).optional()
});

export type CreatePlanInput = z.infer<typeof createPlanBodySchema>;
export type UpdatePlanInput = z.infer<typeof updatePlanBodySchema>;
export type CreateCheckoutInput = z.infer<typeof createCheckoutBodySchema>;
