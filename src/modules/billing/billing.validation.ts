import { InvoiceSourceType, InvoiceStatus } from '@prisma/client';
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

const nonNegativeBigIntSchema = z.union([
  z.bigint().min(0n),
  z.number().int().min(0).transform((n) => BigInt(n)),
  z.string().regex(/^\d+$/).transform((s) => BigInt(s))
]);

export const voiceParseBodySchema = z.object({
  textTranscript: z.string().trim().min(2).max(10000),
  language: z.enum(['ta', 'en']).optional()
});

export const invoiceItemInputSchema = z.object({
  itemName: z.string().trim().min(1).max(200),
  quantity: z.coerce.number().positive().max(1000000),
  unitPricePaise: nonNegativeBigIntSchema,
  taxRateBps: z.coerce.number().int().min(0).max(5000).default(1800)
});

export const createInvoiceBodySchema = z
  .object({
    leadId: z.string().uuid().optional(),
    customer: z
      .object({
        contactName: z.string().trim().min(1).max(160),
        contactPhone: indianPhoneSchema
      })
      .optional(),
    dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'dueDate must be YYYY-MM-DD'),
    items: z.array(invoiceItemInputSchema).min(1).max(100),
    sourceType: z.nativeEnum(InvoiceSourceType).default('MANUAL'),
    rawVoiceTranscript: z.string().trim().max(10000).optional(),
    sendImmediately: z.boolean().default(false)
  })
  .refine((data) => Boolean(data.leadId) || Boolean(data.customer), {
    message: 'Either leadId or customer details must be provided'
  });

export const listInvoicesQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  status: z.nativeEnum(InvoiceStatus).optional(),
  leadId: z.string().uuid().optional()
});

export const invoiceIdParamsSchema = z.object({
  invoiceId: z.string().uuid()
});

export type VoiceParseInput = z.infer<typeof voiceParseBodySchema>;
export type InvoiceItemInput = z.infer<typeof invoiceItemInputSchema>;
export type CreateInvoiceInput = z.infer<typeof createInvoiceBodySchema>;
export type ListInvoicesQuery = z.infer<typeof listInvoicesQuerySchema>;
export type InvoiceIdParams = z.infer<typeof invoiceIdParamsSchema>;
