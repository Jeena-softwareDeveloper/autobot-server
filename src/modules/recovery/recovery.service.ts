import type { ReminderStage } from '@prisma/client';
import { boss } from '../../config/queue.js';
import { AppError } from '../../utils/appError.js';
import {
  buildCursorPage,
  normalizeCursorPagination
} from '../../utils/cursorPagination.js';
import { buildUpiFollowUpMessage, buildUpiPaymentUri } from '../../utils/upi.js';
import { invalidateDashboardSummaryCache } from '../tenants/tenant.service.js';
import { workflowEngine } from '../workflows/workflowEngine.js';
import { recoveryRepository } from './recovery.repository.js';
import type {
  CreatePaymentLinkInput,
  ListDuesQuery,
  MarkPaidInput
} from './recovery.validation.js';

export const RECOVERY_QUEUE_NAMES = {
  DAILY_SWEEP: 'recovery.daily_sweep',
  SEND_PAYMENT_LINK: 'recovery.send_payment_link',
  SEND_RECEIPT: 'recovery.send_receipt'
} as const;

export type SendPaymentLinkJob = {
  tenantId: string;
  invoiceId: string;
  reminderStage: ReminderStage;
  sendNow: boolean;
};

export type SendReceiptJob = {
  tenantId: string;
  invoiceId: string;
};

export class RecoveryService {
  async getSummary(tenantId: string) {
    return recoveryRepository.getRecoverySummary(tenantId);
  }

  async listDues(tenantId: string, query: ListDuesQuery) {
    const pagination = normalizeCursorPagination(query.cursor, query.limit);
    const rows = await recoveryRepository.listDuesCursor(tenantId, {
      cursor: pagination.cursor,
      limit: pagination.limit,
      bucket: query.bucket
    });
    return buildCursorPage(rows, pagination.limit);
  }

  async enqueuePaymentLink(
    tenantId: string,
    invoiceId: string,
    input: CreatePaymentLinkInput
  ): Promise<{
    jobId: string | null;
    invoiceId: string;
    upiId: string;
    upiUri: string;
    messagePreview: string;
  }> {
    const invoice = await recoveryRepository.findInvoiceForPaymentLink(tenantId, invoiceId);
    if (!invoice) {
      throw AppError.notFound('Invoice not found', 'INVOICE_NOT_FOUND');
    }

    if (invoice.status === 'PAID' || invoice.status === 'CANCELLED') {
      throw AppError.badRequest(
        `Cannot send UPI follow-up for ${invoice.status} invoice`,
        'INVOICE_NOT_PAYABLE'
      );
    }

    const upiId = invoice.tenant.upiId?.trim();
    if (!upiId) {
      throw AppError.badRequest(
        'Please add your UPI ID in Connected Apps before sending payment follow-ups.',
        'UPI_ID_NOT_CONFIGURED'
      );
    }

    const payeeName = invoice.tenant.upiPayeeName?.trim() || invoice.tenant.businessName;
    const upiUri = buildUpiPaymentUri({
      upiId,
      payeeName,
      amountPaise: invoice.totalPaise,
      invoiceNumber: invoice.invoiceNumber
    });

    await recoveryRepository.upsertDirectUpiPaymentLinkRecord({
      tenantId,
      invoiceId: invoice.id,
      upiUri,
      amountPaise: invoice.totalPaise
    });

    const dueDateStr = invoice.dueDate.toISOString().slice(0, 10);
    const messagePreview = buildUpiFollowUpMessage({
      customerName: invoice.lead.contactName,
      businessName: invoice.tenant.businessName,
      invoiceNumber: invoice.invoiceNumber,
      amountPaise: invoice.totalPaise,
      dueDateStr,
      upiId,
      upiUri
    });

    const jobId = await boss.send(
      RECOVERY_QUEUE_NAMES.SEND_PAYMENT_LINK,
      {
        tenantId,
        invoiceId,
        reminderStage: 'DUE_DAY',
        sendNow: input.sendNow
      } satisfies SendPaymentLinkJob,
      {
        retryLimit: 3,
        retryDelay: 10,
        expireInMinutes: 20
      }
    );

    return { jobId, invoiceId, upiId, upiUri, messagePreview };
  }

  async markPaidManually(
    tenantId: string,
    invoiceId: string,
    input: MarkPaidInput = { sendReceipt: true }
  ) {
    const updated = await recoveryRepository.markInvoicePaidManually(
      tenantId,
      invoiceId,
      input.utrNumber
    );
    if (!updated) {
      throw AppError.notFound('Invoice not found', 'INVOICE_NOT_FOUND');
    }
    invalidateDashboardSummaryCache(tenantId);
    await workflowEngine.emit(tenantId, 'invoice.paid', {
      invoiceId,
      data: { totalPaise: updated.totalPaise.toString() }
    });

    if (input.sendReceipt !== false) {
      await boss.send(
        RECOVERY_QUEUE_NAMES.SEND_RECEIPT,
        {
          tenantId,
          invoiceId
        } satisfies SendReceiptJob,
        {
          retryLimit: 3,
          retryDelay: 10,
          expireInMinutes: 15
        }
      );
    }

    return updated;
  }
}

export const recoveryService = new RecoveryService();
