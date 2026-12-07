import { z } from 'zod';

export const listDuesQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  bucket: z.enum(['all', 'due_today', 'overdue', 'paid']).default('all')
});

export const recoveryInvoiceIdParamsSchema = z.object({
  invoiceId: z.string().uuid()
});

export const createPaymentLinkBodySchema = z
  .object({
    sendNow: z.boolean().default(true)
  })
  .optional()
  .default({ sendNow: true });

export const markPaidBodySchema = z
  .object({
    utrNumber: z.string().trim().min(4).max(64).optional(),
    sendReceipt: z.boolean().default(true)
  })
  .optional()
  .default({ sendReceipt: true });

export type ListDuesQuery = z.infer<typeof listDuesQuerySchema>;
export type RecoveryInvoiceIdParams = z.infer<typeof recoveryInvoiceIdParamsSchema>;
export type CreatePaymentLinkInput = z.infer<typeof createPaymentLinkBodySchema>;
export type MarkPaidInput = z.infer<typeof markPaidBodySchema>;
