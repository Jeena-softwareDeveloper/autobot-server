import type { InvoiceSourceType, InvoiceStatus } from '@prisma/client';
import { prisma } from '../../config/prisma.js';

export interface ComputedInvoiceLine {
  itemName: string;
  quantityDecimal: string;
  unitPricePaise: bigint;
  taxRateBps: number;
  lineSubtotalPaise: bigint;
  lineTaxPaise: bigint;
  lineTotalPaise: bigint;
}

export class BillingRepository {
  async findTenantBasic(tenantId: string) {
    return prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        businessName: true,
        gstin: true,
        businessAddress: true
      }
    });
  }

  async findFuzzyMatchedLead(
    tenantId: string,
    normalizedPhone: string | null,
    customerName: string
  ) {
    if (normalizedPhone) {
      const byPhone = await prisma.lead.findUnique({
        where: {
          tenantId_contactPhone: {
            tenantId,
            contactPhone: normalizedPhone
          }
        },
        select: {
          id: true,
          contactName: true,
          contactPhone: true
        }
      });
      if (byPhone) {
        return byPhone;
      }
    }

    return prisma.lead.findFirst({
      where: {
        tenantId,
        OR: [
          { contactName: { contains: customerName, mode: 'insensitive' } },
          { companyName: { contains: customerName, mode: 'insensitive' } }
        ]
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        contactName: true,
        contactPhone: true
      }
    });
  }

  async createInvoiceAtomic(params: {
    tenantId: string;
    createdByProfileId: string;
    leadId?: string;
    customer?: { contactName: string; contactPhone: string };
    dueDate: Date;
    subtotalPaise: bigint;
    taxPaise: bigint;
    totalPaise: bigint;
    sourceType: InvoiceSourceType;
    rawVoiceTranscript?: string;
    items: ComputedInvoiceLine[];
  }) {
    const now = new Date();
    const yearMonth = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const prefix = `INV-${yearMonth}-`;

    return prisma.$transaction(async (tx) => {
      let resolvedLeadId = params.leadId;

      if (resolvedLeadId) {
        const existingLead = await tx.lead.findFirst({
          where: { id: resolvedLeadId, tenantId: params.tenantId },
          select: { id: true }
        });
        if (!existingLead) {
          return null;
        }
      } else if (params.customer) {
        const manualSource = await tx.leadSource.findUnique({
          where: { code: 'manual' },
          select: { id: true }
        });
        if (!manualSource) {
          throw new Error('Manual lead source is not seeded');
        }
        const lead = await tx.lead.upsert({
          where: {
            tenantId_contactPhone: {
              tenantId: params.tenantId,
              contactPhone: params.customer.contactPhone
            }
          },
          update: {},
          create: {
            tenantId: params.tenantId,
            sourceId: manualSource.id,
            contactName: params.customer.contactName,
            contactPhone: params.customer.contactPhone,
            status: 'NEW'
          },
          select: { id: true }
        });
        resolvedLeadId = lead.id;
      }

      if (!resolvedLeadId) {
        return null;
      }

      const latestWithPrefix = await tx.invoice.findFirst({
        where: {
          tenantId: params.tenantId,
          invoiceNumber: { startsWith: prefix }
        },
        orderBy: { invoiceNumber: 'desc' },
        select: { invoiceNumber: true }
      });

      const lastSeq = latestWithPrefix
        ? Number.parseInt(latestWithPrefix.invoiceNumber.slice(prefix.length), 10)
        : 0;
      const nextSeq = Number.isFinite(lastSeq) ? lastSeq + 1 : 1;
      const invoiceNumber = `${prefix}${String(nextSeq).padStart(4, '0')}`;

      const invoice = await tx.invoice.create({
        data: {
          tenantId: params.tenantId,
          leadId: resolvedLeadId,
          createdByProfileId: params.createdByProfileId,
          invoiceNumber,
          subtotalPaise: params.subtotalPaise,
          taxPaise: params.taxPaise,
          totalPaise: params.totalPaise,
          dueDate: params.dueDate,
          status: 'DRAFT',
          sourceType: params.sourceType,
          rawVoiceTranscript: params.rawVoiceTranscript ?? null,
          items: {
            create: params.items.map((item) => ({
              itemName: item.itemName,
              quantity: item.quantityDecimal,
              unitPricePaise: item.unitPricePaise,
              taxRateBps: item.taxRateBps,
              lineTotalPaise: item.lineTotalPaise
            }))
          }
        },
        include: {
          items: true,
          lead: {
            select: {
              id: true,
              contactName: true,
              contactPhone: true,
              companyName: true
            }
          },
          createdBy: {
            select: {
              id: true,
              fullName: true
            }
          }
        }
      });

      return {
        ...invoice,
        createdByProfile: invoice.createdBy
      };
    });
  }

  async listInvoicesCursor(
    tenantId: string,
    options: {
      cursor?: string;
      limit: number;
      status?: InvoiceStatus;
      leadId?: string;
    }
  ) {
    const rows = await prisma.invoice.findMany({
      where: {
        tenantId,
        ...(options.status ? { status: options.status } : {}),
        ...(options.leadId ? { leadId: options.leadId } : {})
      },
      take: options.limit + 1,
      ...(options.cursor
        ? {
            cursor: { id: options.cursor },
            skip: 1
          }
        : {}),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        tenantId: true,
        invoiceNumber: true,
        subtotalPaise: true,
        taxPaise: true,
        totalPaise: true,
        dueDate: true,
        pdfUrl: true,
        status: true,
        sourceType: true,
        createdAt: true,
        updatedAt: true,
        lead: {
          select: {
            id: true,
            contactName: true,
            contactPhone: true,
            companyName: true
          }
        },
        createdBy: {
          select: {
            id: true,
            fullName: true
          }
        }
      }
    });

    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenantId,
      invoiceNumber: row.invoiceNumber,
      subtotalPaise: row.subtotalPaise,
      taxPaise: row.taxPaise,
      totalPaise: row.totalPaise,
      dueDate: row.dueDate,
      pdfUrl: row.pdfUrl,
      status: row.status,
      sourceType: row.sourceType,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lead: row.lead,
      createdByProfile: row.createdBy
    }));
  }

  async findInvoiceDetailsScoped(tenantId: string, invoiceId: string) {
    const invoice = await prisma.invoice.findFirst({
      where: {
        id: invoiceId,
        tenantId
      },
      include: {
        items: true,
        lead: {
          select: {
            id: true,
            contactName: true,
            contactPhone: true,
            companyName: true
          }
        },
        createdBy: {
          select: {
            id: true,
            fullName: true
          }
        },
        paymentLinks: {
          orderBy: { createdAt: 'desc' }
        },
        recoveryLogs: {
          orderBy: { sentAt: 'desc' }
        }
      }
    });

    if (!invoice) {
      return null;
    }

    return {
      ...invoice,
      createdByProfile: invoice.createdBy
    };
  }

  async findInvoiceForPdfOrDispatch(tenantId: string, invoiceId: string) {
    return prisma.invoice.findFirst({
      where: {
        id: invoiceId,
        tenantId
      },
      include: {
        items: true,
        tenant: {
          select: {
            id: true,
            businessName: true,
            gstin: true,
            businessAddress: true,
            upiId: true,
            upiPayeeName: true,
            bankName: true,
            bankAccountHolder: true,
            bankAccountNumber: true,
            bankIfscCode: true
          }
        },
        lead: {
          select: {
            id: true,
            contactName: true,
            contactPhone: true
          }
        }
      }
    });
  }

  async updateInvoicePdfUrl(tenantId: string, invoiceId: string, pdfUrl: string): Promise<void> {
    await prisma.invoice.updateMany({
      where: { id: invoiceId, tenantId },
      data: { pdfUrl }
    });
  }

  async findConnectedWhatsAppOAuth(tenantId: string) {
    return prisma.oAuthConnection.findUnique({
      where: {
        tenantId_provider: {
          tenantId,
          provider: 'WHATSAPP_CLOUD'
        }
      }
    });
  }

  async recordDispatchedInvoiceMessage(params: {
    tenantId: string;
    invoiceId: string;
    leadId: string;
    currentStatus: InvoiceStatus;
    caption: string;
    externalMessageId: string;
  }): Promise<void> {
    const now = new Date();
    const preview = params.caption.slice(0, 160);

    await prisma.$transaction(async (tx) => {
      const conversation = await tx.conversation.upsert({
        where: { leadId: params.leadId },
        update: {
          lastMessagePreview: preview,
          lastMessageAt: now
        },
        create: {
          tenantId: params.tenantId,
          leadId: params.leadId,
          unreadCount: 0,
          lastMessagePreview: preview,
          lastMessageAt: now
        }
      });

      await tx.message.create({
        data: {
          tenantId: params.tenantId,
          conversationId: conversation.id,
          senderType: 'AI_BOT',
          messageType: 'DOCUMENT',
          content: params.caption,
          externalMessageId: params.externalMessageId,
          deliveryStatus: 'SENT'
        }
      });

      if (params.currentStatus !== 'PAID') {
        await tx.invoice.update({
          where: { id: params.invoiceId },
          data: { status: 'SENT' }
        });
      }
    });
  }
}

export const billingRepository = new BillingRepository();
