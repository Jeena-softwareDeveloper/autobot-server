import { PlanStatus } from '@prisma/client';
import { z } from 'zod';

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const INDIAN_E164_REGEX = /^\+91[6-9]\d{9}$/;

const isoDateOrDatetimeSchema = z
  .string()
  .trim()
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: 'planExpiresAt must be a valid ISO date or datetime string'
  });

export const adminTenantIdParamsSchema = z.object({
  tenantId: z.string().uuid()
});

export const adminJobIdParamsSchema = z.object({
  jobId: z.string().uuid()
});

export const listAdminTenantsQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  planStatus: z.nativeEnum(PlanStatus).optional(),
  search: z.string().trim().min(1).max(120).optional()
});

export const createTenantAdminBodySchema = z.object({
  ownerFullName: z.string().trim().min(2).max(120),
  ownerPhone: z.string().trim().regex(INDIAN_E164_REGEX, 'ownerPhone must be +91XXXXXXXXXX'),
  businessName: z.string().trim().min(2).max(160),
  businessCategory: z.string().trim().min(2).max(100),
  gstin: z
    .string()
    .trim()
    .toUpperCase()
    .regex(GSTIN_REGEX, 'Invalid GSTIN format')
    .nullable()
    .optional(),
  businessAddress: z.string().trim().min(5).max(500).nullable().optional(),
  planId: z.string().uuid().nullable().optional(),
  planStatus: z.nativeEnum(PlanStatus).default('TRIAL'),
  planExpiresAt: isoDateOrDatetimeSchema.nullable().optional(),
  monthlyLeadScrapeLimit: z.number().int().min(1).max(1000000).optional(),
  monthlyAiReplyLimit: z.number().int().min(1).max(1000000).optional(),
  monthlyVoiceBillLimit: z.number().int().min(1).max(1000000).optional(),
  monthlySmsLimit: z.number().int().min(1).max(1000000).optional()
});

export const updateTenantFullBodySchema = z
  .object({
    businessName: z.string().trim().min(2).max(160).optional(),
    businessCategory: z.string().trim().min(2).max(100).optional(),
    gstin: z
      .string()
      .trim()
      .toUpperCase()
      .regex(GSTIN_REGEX, 'Invalid GSTIN format')
      .nullable()
      .optional(),
    businessAddress: z.string().trim().min(5).max(500).nullable().optional(),
    planId: z.string().uuid().nullable().optional(),
    planStatus: z.nativeEnum(PlanStatus).optional(),
    planExpiresAt: isoDateOrDatetimeSchema.nullable().optional(),
    monthlyLeadScrapeLimit: z.number().int().min(1).max(1000000).optional(),
    monthlyAiReplyLimit: z.number().int().min(1).max(1000000).optional(),
    monthlyVoiceBillLimit: z.number().int().min(1).max(1000000).optional(),
    monthlySmsLimit: z.number().int().min(1).max(1000000).optional()
  })
  .refine(
    (data) =>
      data.businessName !== undefined ||
      data.businessCategory !== undefined ||
      data.gstin !== undefined ||
      data.businessAddress !== undefined ||
      data.planId !== undefined ||
      data.planStatus !== undefined ||
      data.planExpiresAt !== undefined ||
      data.monthlyLeadScrapeLimit !== undefined ||
      data.monthlyAiReplyLimit !== undefined ||
      data.monthlyVoiceBillLimit !== undefined ||
      data.monthlySmsLimit !== undefined,
    {
      message: 'At least one tenant field must be provided'
    }
  );

export const updateTenantPlanBodySchema = z.object({
  planStatus: z.nativeEnum(PlanStatus),
  planExpiresAt: isoDateOrDatetimeSchema.nullable()
});

export const updateTenantQuotaBodySchema = z
  .object({
    monthlyLeadScrapeLimit: z.number().int().min(1).max(1000000).optional(),
    monthlyAiReplyLimit: z.number().int().min(1).max(1000000).optional(),
    monthlyVoiceBillLimit: z.number().int().min(1).max(1000000).optional(),
    monthlySmsLimit: z.number().int().min(1).max(1000000).optional()
  })
  .refine(
    (data) =>
      data.monthlyLeadScrapeLimit !== undefined ||
      data.monthlyAiReplyLimit !== undefined ||
      data.monthlyVoiceBillLimit !== undefined ||
      data.monthlySmsLimit !== undefined,
    {
      message: 'At least one quota limit must be provided'
    }
  );

export const listAdminJobsQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  state: z.enum(['failed', 'active', 'created', 'retry', 'completed']).optional(),
  name: z.string().trim().min(1).max(120).optional()
});

export const listAuditLogsQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  targetTenantId: z.string().uuid().optional()
});

export type AdminTenantIdParams = z.infer<typeof adminTenantIdParamsSchema>;
export type AdminJobIdParams = z.infer<typeof adminJobIdParamsSchema>;
export type ListAdminTenantsQuery = z.infer<typeof listAdminTenantsQuerySchema>;
export type CreateTenantAdminInput = z.infer<typeof createTenantAdminBodySchema>;
export type UpdateTenantFullInput = z.infer<typeof updateTenantFullBodySchema>;
export type UpdateTenantPlanInput = z.infer<typeof updateTenantPlanBodySchema>;
export type UpdateTenantQuotaInput = z.infer<typeof updateTenantQuotaBodySchema>;
export type ListAdminJobsQuery = z.infer<typeof listAdminJobsQuerySchema>;
export type ListAuditLogsQuery = z.infer<typeof listAuditLogsQuerySchema>;
