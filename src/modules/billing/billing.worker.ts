import type PgBoss from 'pg-boss';
import { logger } from '../../config/logger.js';
import { generateInvoicePdf } from '../../integrations/pdfGenerator.js';
import { sendDocumentMessage, uploadMedia } from '../../integrations/whatsappClient.js';
import { decryptSecret } from '../../utils/crypto.js';
import { invalidateDashboardSummaryCache } from '../tenants/tenant.service.js';
import { billingRepository } from './billing.repository.js';
import type { DispatchInvoiceJob } from './billing.service.js';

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

function formatTotalInr(totalPaise: bigint): string {
  const rupees = totalPaise / 100n;
  const rem = totalPaise % 100n;
  return `Rs. ${Number(rupees).toLocaleString('en-IN')}.${rem.toString().padStart(2, '0')}`;
}

export async function processDispatchInvoiceJobs(
  jobs: PgBoss.Job<DispatchInvoiceJob>[]
): Promise<void> {
  for (const job of jobs) {
    const { tenantId, invoiceId } = job.data;

    const invoice = await billingRepository.findInvoiceForPdfOrDispatch(tenantId, invoiceId);
    if (!invoice) {
      logger.warn({ jobId: job.id, tenantId, invoiceId }, 'Invoice missing for dispatch');
      continue;
    }

    const pdf = await generateInvoicePdf({
      tenantId,
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      businessName: invoice.tenant.businessName,
      gstin: invoice.tenant.gstin,
      businessAddress: invoice.tenant.businessAddress,
      upiId: invoice.tenant.upiId,
      bankName: invoice.tenant.bankName,
      bankAccountHolder: invoice.tenant.bankAccountHolder,
      bankAccountNumber: invoice.tenant.bankAccountNumber,
      bankIfscCode: invoice.tenant.bankIfscCode,
      customerName: invoice.lead.contactName,
      customerPhone: invoice.lead.contactPhone,
      issueDate: invoice.createdAt,
      dueDate: invoice.dueDate,
      subtotalPaise: invoice.subtotalPaise,
      taxPaise: invoice.taxPaise,
      totalPaise: invoice.totalPaise,
      items: invoice.items.map((item) => ({
        itemName: item.itemName,
        quantity: item.quantity.toString(),
        unitPricePaise: item.unitPricePaise,
        taxRateBps: item.taxRateBps,
        lineTotalPaise: item.lineTotalPaise
      }))
    });

    const pdfUrl = `/api/v1/billing/invoices/${invoice.id}/pdf`;
    await billingRepository.updateInvoicePdfUrl(tenantId, invoice.id, pdfUrl);

    const waConnection = await billingRepository.findConnectedWhatsAppOAuth(tenantId);
    if (!waConnection || waConnection.status !== 'CONNECTED' || !waConnection.accessTokenEncrypted) {
      logger.info(
        { jobId: job.id, tenantId, invoiceId },
        'Invoice PDF generated without WhatsApp dispatch'
      );
      continue;
    }

    const accessToken = decryptSecret(waConnection.accessTokenEncrypted);
    const phoneNumberId = extractPhoneNumberId(
      waConnection.externalAccountId,
      waConnection.metadataJson
    );
    const creds = { phoneNumberId, accessToken };
    const filename = `${invoice.invoiceNumber}.pdf`;

    const uploaded = await uploadMedia(creds, pdf.buffer, 'application/pdf', filename);
    const caption = `Invoice ${invoice.invoiceNumber} from ${invoice.tenant.businessName} for ${formatTotalInr(invoice.totalPaise)}. Due date: ${invoice.dueDate.toISOString().slice(0, 10)}.`;

    const sent = await sendDocumentMessage(
      creds,
      invoice.lead.contactPhone,
      uploaded.mediaId,
      filename,
      caption
    );

    await billingRepository.recordDispatchedInvoiceMessage({
      tenantId,
      invoiceId: invoice.id,
      leadId: invoice.lead.id,
      currentStatus: invoice.status,
      caption,
      externalMessageId: sent.externalMessageId
    });

    invalidateDashboardSummaryCache(tenantId);

    logger.info({ jobId: job.id, tenantId, invoiceId }, 'Invoice PDF dispatched via WhatsApp');
  }
}
