import { LeadStatus } from '@prisma/client';
import { z } from 'zod';
import { normalizeIndianPhoneE164 } from '../../integrations/serperClient.js';

const indianPhoneSchema = z
  .string()
  .trim()
  .transform((val, ctx) => {
    const normalized = normalizeIndianPhoneE164(val);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Phone must be a valid Indian mobile number'
      });
      return z.NEVER;
    }
    return normalized;
  });

export const discoverLeadsBodySchema = z.object({
  category: z.string().trim().min(2).max(120),
  city: z.string().trim().min(2).max(120),
  limit: z.coerce.number().int().min(1).max(50).default(20)
});

export const captureLeadSourceSchema = z.enum(['CALL', 'MANUAL', 'CHAT']);

export const captureLeadBodySchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  phone: indianPhoneSchema,
  notes: z.string().trim().max(1000).optional(),
  companyName: z.string().trim().min(1).max(160).optional(),
  city: z.string().trim().min(1).max(120).optional(),
  source: captureLeadSourceSchema.default('MANUAL')
});

export const createLeadBodySchema = z.object({
  contactName: z.string().trim().min(1).max(160),
  contactPhone: indianPhoneSchema,
  companyName: z.string().trim().min(1).max(160).optional(),
  city: z.string().trim().min(1).max(120).optional(),
  assignedProfileId: z.string().uuid().optional()
});

const queryBooleanSchema = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((val) => val === true || val === 'true' || val === '1')
  .optional();

export const listLeadsQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  status: z.nativeEnum(LeadStatus).optional(),
  hasPendingFollowUp: queryBooleanSchema,
  closedToday: queryBooleanSchema,
  sourceCode: z
    .enum([
      'meta_ad',
      'maps_search',
      'manual',
      'whatsapp_inbound',
      'DISCOVERY',
      'CALL',
      'MANUAL',
      'CHAT'
    ])
    .optional(),
  search: z.string().trim().min(1).max(120).optional()
});

export const leadOutcomeSchema = z.enum([
  'ANSWERED_INTERESTED',
  'CALL_BACK_LATER',
  'NO_ANSWER',
  'CLOSED_WON',
  'CLOSED_LOST'
]);

export const logLeadActivityBodySchema = z.object({
  outcome: leadOutcomeSchema,
  notes: z.string().trim().max(1000).optional(),
  nextFollowUpAt: z.string().datetime().optional(),
  dealAmount: z.coerce.number().nonnegative().max(100000000).optional()
});

export const leadIdParamsSchema = z.object({
  leadId: z.string().uuid()
});

export const aiCallBodySchema = z
  .object({
    objective: z.string().trim().min(3).max(400).optional()
  })
  .default({});

export type AiCallInput = z.infer<typeof aiCallBodySchema>;

export const updateLeadBodySchema = z
  .object({
    status: z.nativeEnum(LeadStatus).optional(),
    aiAutoReply: z.boolean().optional(),
    assignedProfileId: z.string().uuid().nullable().optional(),
    contactName: z.string().trim().min(1).max(160).optional(),
    companyName: z.string().trim().min(1).max(160).nullable().optional(),
    city: z.string().trim().min(1).max(120).nullable().optional()
  })
  .refine(
    (data) =>
      data.status !== undefined ||
      data.aiAutoReply !== undefined ||
      data.assignedProfileId !== undefined ||
      data.contactName !== undefined ||
      data.companyName !== undefined ||
      data.city !== undefined,
    {
      message: 'At least one updatable lead field must be provided'
    }
  );

export const outreachBodySchema = z.object({
  leadIds: z.array(z.string().uuid()).min(1).max(50)
});

export const metaWebhookVerifyQuerySchema = z.object({
  'hub.mode': z.string().optional(),
  'hub.verify_token': z.string().optional(),
  'hub.challenge': z.string().optional()
});

export const metaWebhookPayloadSchema = z.object({
  object: z.string().optional(),
  entry: z
    .array(
      z.object({
        id: z.string().optional(),
        changes: z
          .array(
            z.object({
              field: z.string().optional(),
              value: z
                .object({
                  page_id: z.string().optional(),
                  leadgen_id: z.string().optional(),
                  form_id: z.string().optional(),
                  ad_id: z.string().optional(),
                  adgroup_id: z.string().optional(),
                  campaign_id: z.string().optional()
                })
                .optional()
            })
          )
          .optional()
      })
    )
    .optional()
});

export type DiscoverLeadsInput = z.infer<typeof discoverLeadsBodySchema>;
export type CaptureLeadInput = z.infer<typeof captureLeadBodySchema>;
export type CreateLeadInput = z.infer<typeof createLeadBodySchema>;
export type ListLeadsQuery = z.infer<typeof listLeadsQuerySchema>;
export type LeadIdParams = z.infer<typeof leadIdParamsSchema>;
export type UpdateLeadInput = z.infer<typeof updateLeadBodySchema>;
export type OutreachInput = z.infer<typeof outreachBodySchema>;
export type LogLeadActivityInput = z.infer<typeof logLeadActivityBodySchema>;
export type MetaWebhookVerifyQuery = z.infer<typeof metaWebhookVerifyQuerySchema>;
export type MetaWebhookPayload = z.infer<typeof metaWebhookPayloadSchema>;
