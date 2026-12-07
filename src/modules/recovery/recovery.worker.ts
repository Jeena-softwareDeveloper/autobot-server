import type { ReminderStage } from '@prisma/client';
import type PgBoss from 'pg-boss';
import { logger } from '../../config/logger.js';
import { boss } from '../../config/queue.js';
import { sendRecoveryReminderSms } from '../../integrations/fast2smsClient.js';
import { sendTextMessage } from '../../integrations/whatsappClient.js';
import { decryptSecret } from '../../utils/crypto.js';
import {
  buildUpiFollowUpMessage,
  buildUpiPaymentUri,
  formatPaiseToInr
} from '../../utils/upi.js';
import { consumeQuota } from '../admin/quota.service.js';
import { getIstDateWindow, recoveryRepository } from './recovery.repository.js';
import {
  RECOVERY_QUEUE_NAMES,
  type SendPaymentLinkJob,
  type SendReceiptJob
} from './recovery.service.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function extractPhoneNumberId(
  externalAccountId: string,
  metadataJson: unknown
): string {
  if (
    metadataJson &&
    typeof metadataJson === 'object' &&
    'phoneNumberId' in metadataJson &&
    typeof (metadataJson as Record<string, unknown>)['phoneNumberId'] === 'string'
  ) {
    return (metadataJson as Record<string, string>)['phoneNumberId'] ?? externalAccountId;
  }
  return externalAccountId;
}

function formatPaiseAsInr(paise: bigint): string {
  const rupees = paise / 100n;
  const rem = paise % 100n;
  return `Rs. ${Number(rupees).toLocaleString('en-IN')}.${rem.toString().padStart(2, '0')}`;
}

function determineReminderStage(
  dueDate: Date,
  todayDate: Date,
  reminderDaysBefore: number
): ReminderStage | null {
  const diffDays = Math.round((dueDate.getTime() - todayDate.getTime()) / MS_PER_DAY);
  if (diffDays === reminderDaysBefore) {
    return 'PRE_DUE';
  }
  if (diffDays === 0) {
    return 'DUE_DAY';
  }
  if (diffDays < 0 && diffDays >= -3) {
    return 'OVERDUE_1';
  }
  if (diffDays < -3) {
    return 'OVERDUE_2';
  }
  return null;
}

export async function processDailyRecoverySweepJobs(
  jobs: PgBoss.Job<Record<string, unknown>>[]
): Promise<void> {
  for (const job of jobs) {
    const { todayDate } = getIstDateWindow();
    const markedOverdue = await recoveryRepository.markSentInvoicesOverdue(todayDate);
    const autoConfigs = await recoveryRepository.findAutoRecoveryTenants();

    let enqueuedReminders = 0;

    for (const config of autoConfigs) {
      const invoices = await recoveryRepository.findEligibleInvoicesForRecovery(config.tenantId);

      for (const invoice of invoices) {
        const stage = determineReminderStage(
          invoice.dueDate,
          todayDate,
          config.reminderDaysBefore
        );
        if (!stage) {
          continue;
        }

        const alreadySentStage = invoice.recoveryLogs.some(
          (log) => log.reminderStage === stage
        );
        if (alreadySentStage) {
          continue;
        }

        await boss.send(
          RECOVERY_QUEUE_NAMES.SEND_PAYMENT_LINK,
          {
            tenantId: config.tenantId,
            invoiceId: invoice.id,
            reminderStage: stage,
            sendNow: true
          } satisfies SendPaymentLinkJob,
          {
            retryLimit: 2,
            retryDelay: 15,
            expireInMinutes: 30
          }
        );
        enqueuedReminders += 1;
      }
    }

    logger.info(
      { jobId: job.id, markedOverdue, enqueuedReminders },
      'Daily recovery sweep completed'
    );
  }
}

export async function processSendPaymentLinkJobs(
  jobs: PgBoss.Job<SendPaymentLinkJob>[]
): Promise<void> {
  for (const job of jobs) {
    const { tenantId, invoiceId, reminderStage, sendNow } = job.data;

    const invoice = await recoveryRepository.findInvoiceForPaymentLink(tenantId, invoiceId);
    if (!invoice || invoice.status === 'PAID' || invoice.status === 'CANCELLED') {
      continue;
    }

    const upiId = invoice.tenant.upiId?.trim();
    if (!upiId) {
      logger.warn(
        { jobId: job.id, tenantId, invoiceId },
        'Skipped UPI payment reminder: tenant UPI ID not configured'
      );
      continue;
    }

    const payeeName = invoice.tenant.upiPayeeName?.trim() || invoice.tenant.businessName;
    const upiUri =
      invoice.paymentLinks[0]?.shortUrl ||
      buildUpiPaymentUri({
        upiId,
        payeeName,
        amountPaise: invoice.totalPaise,
        invoiceNumber: invoice.invoiceNumber
      });

    if (!invoice.paymentLinks[0]?.shortUrl) {
      await recoveryRepository.upsertDirectUpiPaymentLinkRecord({
        tenantId,
        invoiceId: invoice.id,
        upiUri,
        amountPaise: invoice.totalPaise
      });
    }

    if (!sendNow) {
      continue;
    }

    const amountFormatted = formatPaiseToInr(invoice.totalPaise);
    const dueDateStr = invoice.dueDate.toISOString().slice(0, 10);
    const waConnection = await recoveryRepository.findConnectedWhatsAppOAuth(tenantId);

    let whatsappDelivered = false;

    if (waConnection && waConnection.status === 'CONNECTED' && waConnection.accessTokenEncrypted) {
      const accessToken = decryptSecret(waConnection.accessTokenEncrypted);
      const phoneNumberId = extractPhoneNumberId(
        waConnection.externalAccountId,
        waConnection.metadataJson
      );

      const messageText = buildUpiFollowUpMessage({
        customerName: invoice.lead.contactName,
        businessName: invoice.tenant.businessName,
        invoiceNumber: invoice.invoiceNumber,
        amountPaise: invoice.totalPaise,
        dueDateStr,
        upiId,
        upiUri
      });

      const sent = await sendTextMessage(
        { phoneNumberId, accessToken },
        invoice.lead.contactPhone,
        messageText
      );

      await recoveryRepository.recordWhatsAppRecoveryMessage({
        tenantId,
        leadId: invoice.lead.id,
        content: messageText,
        externalMessageId: sent.externalMessageId
      });

      await recoveryRepository.createRecoveryLog({
        tenantId,
        invoiceId: invoice.id,
        channel: 'WHATSAPP',
        reminderStage,
        deliveryStatus: 'SENT'
      });

      whatsappDelivered = true;
    }

    if (!whatsappDelivered || reminderStage === 'OVERDUE_1' || reminderStage === 'OVERDUE_2') {
      const smsQuota = await consumeQuota(tenantId, 'smsSentUsed');
      if (!smsQuota.allowed) {
        logger.warn(
          { jobId: job.id, tenantId, invoiceId, used: smsQuota.used, limit: smsQuota.limit },
          'SMS quota exceeded, skipping Fast2SMS DLT dispatch'
        );
      } else {
        const variables = `${invoice.invoiceNumber}|${amountFormatted}|${upiUri}`;
        await sendRecoveryReminderSms(invoice.lead.contactPhone, variables);
        await recoveryRepository.createRecoveryLog({
          tenantId,
          invoiceId: invoice.id,
          channel: 'FAST2SMS_DLT',
          reminderStage,
          deliveryStatus: 'SENT'
        });
      }
    }

    logger.info(
      { jobId: job.id, tenantId, invoiceId, reminderStage },
      'Payment recovery reminder dispatched'
    );
  }
}

export async function processSendReceiptJobs(
  jobs: PgBoss.Job<SendReceiptJob>[]
): Promise<void> {
  for (const job of jobs) {
    const { tenantId, invoiceId } = job.data;

    const [invoice, waConnection] = await Promise.all([
      recoveryRepository.findInvoiceForPaymentLink(tenantId, invoiceId),
      recoveryRepository.findConnectedWhatsAppOAuth(tenantId)
    ]);

    if (
      !invoice ||
      !waConnection ||
      waConnection.status !== 'CONNECTED' ||
      !waConnection.accessTokenEncrypted
    ) {
      continue;
    }

    const accessToken = decryptSecret(waConnection.accessTokenEncrypted);
    const phoneNumberId = extractPhoneNumberId(
      waConnection.externalAccountId,
      waConnection.metadataJson
    );
    const amountFormatted = formatPaiseAsInr(invoice.totalPaise);
    const receiptText = `Thank you ${invoice.lead.contactName}! We have received your payment of ${amountFormatted} for Invoice ${invoice.invoiceNumber} (${invoice.tenant.businessName}).`;

    const sent = await sendTextMessage(
      { phoneNumberId, accessToken },
      invoice.lead.contactPhone,
      receiptText
    );

    await recoveryRepository.recordWhatsAppRecoveryMessage({
      tenantId,
      leadId: invoice.lead.id,
      content: receiptText,
      externalMessageId: sent.externalMessageId
    });

    logger.info({ jobId: job.id, tenantId, invoiceId }, 'Payment receipt sent via WhatsApp');
  }
}
