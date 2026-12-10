import fs from 'node:fs/promises';
import { boss } from '../../config/queue.js';
import { parseVoiceToInvoiceDraft } from '../../integrations/deepseekClient.js';
import { createEmbeddings } from '../../integrations/embeddingClient.js';
import { generateInvoicePdf, getInvoicePdfPath } from '../../integrations/pdfGenerator.js';
import { normalizeIndianPhoneE164 } from '../../integrations/serperClient.js';
import { transcribeAudio } from '../../integrations/speechClient.js';
import { AppError } from '../../utils/appError.js';
import {
  buildCursorPage,
  normalizeCursorPagination
} from '../../utils/cursorPagination.js';
import { consumeQuota } from '../admin/quota.service.js';
import { knowledgeRepository } from '../tenants/knowledge.repository.js';
import { invalidateDashboardSummaryCache } from '../tenants/tenant.service.js';
import { workflowEngine } from '../workflows/workflowEngine.js';
import { billingRepository, type ComputedInvoiceLine } from './billing.repository.js';
import type {
  CreateInvoiceInput,
  ListInvoicesQuery
} from './billing.validation.js';

export const BILLING_QUEUE_NAMES = {
  DISPATCH_INVOICE: 'billing.dispatch_invoice'
} as const;

export type DispatchInvoiceJob = {
  tenantId: string;
  invoiceId: string;
};

function computeExactInvoiceLines(
  items: Array<{
    itemName: string;
    quantity: number;
    unitPricePaise: bigint;
    taxRateBps: number;
  }>
): {
  lines: ComputedInvoiceLine[];
  subtotalPaise: bigint;
  taxPaise: bigint;
  totalPaise: bigint;
} {
  let subtotalPaise = 0n;
  let taxPaise = 0n;
  const lines: ComputedInvoiceLine[] = [];

  for (const item of items) {
    const quantityCenti = BigInt(Math.round(item.quantity * 100));
    const quantityDecimal = (Number(quantityCenti) / 100).toFixed(2);
    const lineSubtotalPaise = (item.unitPricePaise * quantityCenti + 50n) / 100n;
    const lineTaxPaise =
      (lineSubtotalPaise * BigInt(item.taxRateBps) + 5000n) / 10000n;
    const lineTotalPaise = lineSubtotalPaise + lineTaxPaise;

    subtotalPaise += lineSubtotalPaise;
    taxPaise += lineTaxPaise;

    lines.push({
      itemName: item.itemName,
      quantityDecimal,
      unitPricePaise: item.unitPricePaise,
      taxRateBps: item.taxRateBps,
      lineSubtotalPaise,
      lineTaxPaise,
      lineTotalPaise
    });
  }

  return {
    lines,
    subtotalPaise,
    taxPaise,
    totalPaise: subtotalPaise + taxPaise
  };
}

export class BillingService {
  async parseVoiceToInvoice(
    tenantId: string,
    input:
      | { mode: 'audio'; buffer: Buffer; filename: string; mimeType: string; language?: 'ta' | 'en' }
      | { mode: 'text'; textTranscript: string; language?: 'ta' | 'en' }
  ) {
    const tenant = await billingRepository.findTenantBasic(tenantId);
    if (!tenant) {
      throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
    }

    const quota = await consumeQuota(tenantId, 'voiceBillsUsed');
    if (!quota.allowed) {
      throw AppError.tooManyRequests('Monthly voice billing quota exceeded', 'QUOTA_EXCEEDED');
    }

    const transcript =
      input.mode === 'audio'
        ? (
            await transcribeAudio(
              input.buffer,
              input.filename,
              input.mimeType,
              input.language
            )
          ).transcript
        : input.textTranscript;

    const [queryVector] = await createEmbeddings([transcript]);
    const chunks = queryVector
      ? await knowledgeRepository.searchSimilarChunks(tenantId, queryVector, 5)
      : [];

    const draft = await parseVoiceToInvoiceDraft({
      tenantId,
      transcript,
      businessName: tenant.businessName,
      catalogChunks: chunks.map((chunk) => chunk.content)
    });

    const normalizedPhone = normalizeIndianPhoneE164(draft.customerPhone);
    const matchedLead = await billingRepository.findFuzzyMatchedLead(
      tenantId,
      normalizedPhone,
      draft.customerName
    );

    const computed = computeExactInvoiceLines(
      draft.items.map((item) => ({
        itemName: item.itemName,
        quantity: item.quantity,
        unitPricePaise: BigInt(item.unitPricePaise),
        taxRateBps: item.taxRateBps
      }))
    );

    const dueDate = new Date(Date.now() + draft.dueDays * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    return {
      rawVoiceTranscript: transcript,
      matchedLeadId: matchedLead?.id ?? null,
      matchedLead,
      customer: {
        contactName: matchedLead?.contactName ?? draft.customerName,
        contactPhone: matchedLead?.contactPhone ?? normalizedPhone
      },
      dueDate,
      items: computed.lines.map((line) => ({
        itemName: line.itemName,
        quantity: Number(line.quantityDecimal),
        unitPricePaise: line.unitPricePaise,
        taxRateBps: line.taxRateBps,
        lineSubtotalPaise: line.lineSubtotalPaise,
        lineTaxPaise: line.lineTaxPaise,
        lineTotalPaise: line.lineTotalPaise
      })),
      subtotalPaise: computed.subtotalPaise,
      taxPaise: computed.taxPaise,
      totalPaise: computed.totalPaise
    };
  }

  async createInvoice(
    tenantId: string,
    createdByProfileId: string,
    input: CreateInvoiceInput
  ) {
    const computed = computeExactInvoiceLines(input.items);
    const dueDate = new Date(`${input.dueDate}T00:00:00.000Z`);
    if (Number.isNaN(dueDate.getTime())) {
      throw AppError.badRequest('Invalid dueDate', 'INVALID_DUE_DATE');
    }

    if (input.sourceType === 'VOICE_AI' && !input.rawVoiceTranscript) {
      const quota = await consumeQuota(tenantId, 'voiceBillsUsed');
      if (!quota.allowed) {
        throw AppError.tooManyRequests('Monthly voice billing quota exceeded', 'QUOTA_EXCEEDED');
      }
    }

    const invoice = await billingRepository.createInvoiceAtomic({
      tenantId,
      createdByProfileId,
      leadId: input.leadId,
      customer: input.customer,
      dueDate,
      subtotalPaise: computed.subtotalPaise,
      taxPaise: computed.taxPaise,
      totalPaise: computed.totalPaise,
      sourceType: input.sourceType,
      rawVoiceTranscript: input.rawVoiceTranscript,
      items: computed.lines
    });

    if (!invoice) {
      throw AppError.notFound('Target lead not found in tenant', 'LEAD_NOT_FOUND');
    }

    invalidateDashboardSummaryCache(tenantId);
    await workflowEngine.emit(tenantId, 'invoice.created', {
      invoiceId: invoice.id,
      leadId: input.leadId ?? null,
      data: { totalPaise: computed.totalPaise.toString(), dueDate: input.dueDate }
    });

    let dispatchJobId: string | null = null;
    if (input.sendImmediately) {
      dispatchJobId = await this.enqueueDispatchInvoice(tenantId, invoice.id);
    }

    return {
      invoice,
      dispatchJobId
    };
  }

  async listInvoices(tenantId: string, query: ListInvoicesQuery) {
    const pagination = normalizeCursorPagination(query.cursor, query.limit);
    const rows = await billingRepository.listInvoicesCursor(tenantId, {
      cursor: pagination.cursor,
      limit: pagination.limit,
      status: query.status,
      leadId: query.leadId
    });
    return buildCursorPage(rows, pagination.limit);
  }

  async getInvoiceDetails(tenantId: string, invoiceId: string) {
    const invoice = await billingRepository.findInvoiceDetailsScoped(tenantId, invoiceId);
    if (!invoice) {
      throw AppError.notFound('Invoice not found', 'INVOICE_NOT_FOUND');
    }
    return invoice;
  }

  async sendInvoice(tenantId: string, invoiceId: string): Promise<{ jobId: string | null }> {
    const invoice = await billingRepository.findInvoiceForPdfOrDispatch(tenantId, invoiceId);
    if (!invoice) {
      throw AppError.notFound('Invoice not found', 'INVOICE_NOT_FOUND');
    }

    const jobId = await this.enqueueDispatchInvoice(tenantId, invoiceId);
    return { jobId };
  }

  async getOrGenerateInvoicePdf(
    tenantId: string,
    invoiceId: string
  ): Promise<{ buffer: Buffer; filename: string }> {
    const invoice = await billingRepository.findInvoiceForPdfOrDispatch(tenantId, invoiceId);
    if (!invoice) {
      throw AppError.notFound('Invoice not found', 'INVOICE_NOT_FOUND');
    }

    const expectedPath = getInvoicePdfPath(tenantId, invoice.id);
    try {
      const existingBuffer = await fs.readFile(expectedPath);
      return {
        buffer: existingBuffer,
        filename: `${invoice.invoiceNumber}.pdf`
      };
    } catch {
      const generated = await generateInvoicePdf({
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
      if (invoice.pdfUrl !== pdfUrl) {
        await billingRepository.updateInvoicePdfUrl(tenantId, invoice.id, pdfUrl);
      }

      return {
        buffer: generated.buffer,
        filename: `${invoice.invoiceNumber}.pdf`
      };
    }
  }

  private async enqueueDispatchInvoice(
    tenantId: string,
    invoiceId: string
  ): Promise<string | null> {
    return boss.send(
      BILLING_QUEUE_NAMES.DISPATCH_INVOICE,
      {
        tenantId,
        invoiceId
      } satisfies DispatchInvoiceJob,
      {
        retryLimit: 3,
        retryDelay: 10,
        expireInMinutes: 15
      }
    );
  }
}

export const billingService = new BillingService();
