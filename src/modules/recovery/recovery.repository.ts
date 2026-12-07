import {
  Prisma,
  RecoveryChannel,
  ReminderStage
} from '@prisma/client';
import { prisma } from '../../config/prisma.js';

const IST_OFFSET_MS = 330 * 60 * 1000;

export function getIstDateWindow(reference = new Date()): {
  todayDate: Date;
  istDayStartUtc: Date;
  istDayEndUtc: Date;
} {
  const istShifted = new Date(reference.getTime() + IST_OFFSET_MS);
  const datePart = istShifted.toISOString().slice(0, 10);
  const todayDate = new Date(`${datePart}T00:00:00.000Z`);
  const istDayStartUtc = new Date(todayDate.getTime() - IST_OFFSET_MS);
  const istDayEndUtc = new Date(istDayStartUtc.getTime() + 24 * 60 * 60 * 1000);
  return { todayDate, istDayStartUtc, istDayEndUtc };
}

export class RecoveryRepository {
  async getRecoverySummary(tenantId: string) {
    const { todayDate, istDayStartUtc, istDayEndUtc } = getIstDateWindow();

    const [
      collectedTodayAgg,
      dueTodayAgg,
      overdueAgg,
      unpaidCount,
      overdueCount
    ] = await Promise.all([
      prisma.invoice.aggregate({
        where: {
          tenantId,
          status: 'PAID',
          updatedAt: {
            gte: istDayStartUtc,
            lt: istDayEndUtc
          }
        },
        _sum: { totalPaise: true }
      }),
      prisma.invoice.aggregate({
        where: {
          tenantId,
          status: { in: ['SENT', 'OVERDUE', 'PARTIALLY_PAID'] },
          dueDate: todayDate
        },
        _sum: { totalPaise: true }
      }),
      prisma.invoice.aggregate({
        where: {
          tenantId,
          OR: [
            { status: 'OVERDUE' },
            {
              status: { in: ['SENT', 'PARTIALLY_PAID'] },
              dueDate: { lt: todayDate }
            }
          ]
        },
        _sum: { totalPaise: true }
      }),
      prisma.invoice.count({
        where: {
          tenantId,
          status: { in: ['SENT', 'OVERDUE', 'PARTIALLY_PAID'] }
        }
      }),
      prisma.invoice.count({
        where: {
          tenantId,
          OR: [
            { status: 'OVERDUE' },
            {
              status: { in: ['SENT', 'PARTIALLY_PAID'] },
              dueDate: { lt: todayDate }
            }
          ]
        }
      })
    ]);

    return {
      collectedTodayPaise: collectedTodayAgg._sum.totalPaise ?? 0n,
      dueTodayPaise: dueTodayAgg._sum.totalPaise ?? 0n,
      overdueTotalPaise: overdueAgg._sum.totalPaise ?? 0n,
      unpaidCount,
      overdueCount
    };
  }

  async listDuesCursor(
    tenantId: string,
    options: {
      cursor?: string;
      limit: number;
      bucket: 'all' | 'due_today' | 'overdue' | 'paid';
    }
  ) {
    const { todayDate } = getIstDateWindow();

    let whereClause: Prisma.InvoiceWhereInput = {
      tenantId,
      status: { in: ['SENT', 'OVERDUE', 'PARTIALLY_PAID'] }
    };

    if (options.bucket === 'due_today') {
      whereClause = {
        tenantId,
        status: { in: ['SENT', 'OVERDUE', 'PARTIALLY_PAID'] },
        dueDate: todayDate
      };
    } else if (options.bucket === 'overdue') {
      whereClause = {
        tenantId,
        OR: [
          { status: 'OVERDUE' },
          {
            status: { in: ['SENT', 'PARTIALLY_PAID'] },
            dueDate: { lt: todayDate }
          }
        ]
      };
    } else if (options.bucket === 'paid') {
      whereClause = {
        tenantId,
        status: 'PAID'
      };
    }

    return prisma.invoice.findMany({
      where: whereClause,
      take: options.limit + 1,
      ...(options.cursor
        ? {
            cursor: { id: options.cursor },
            skip: 1
          }
        : {}),
      orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        tenantId: true,
        invoiceNumber: true,
        totalPaise: true,
        dueDate: true,
        status: true,
        pdfUrl: true,
        utrNumber: true,
        paidMarkedAt: true,
        createdAt: true,
        lead: {
          select: {
            id: true,
            contactName: true,
            contactPhone: true,
            companyName: true
          }
        },
        paymentLinks: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            provider: true,
            shortUrl: true,
            amountPaise: true,
            status: true,
            paidAt: true,
            createdAt: true
          }
        }
      }
    });
  }

  async findInvoiceForPaymentLink(tenantId: string, invoiceId: string) {
    return prisma.invoice.findFirst({
      where: {
        id: invoiceId,
        tenantId
      },
      include: {
        tenant: {
          select: {
            id: true,
            businessName: true,
            upiId: true,
            upiPayeeName: true
          }
        },
        lead: {
          select: {
            id: true,
            contactName: true,
            contactPhone: true
          }
        },
        paymentLinks: {
          where: { status: 'CREATED' },
          orderBy: { createdAt: 'desc' },
          take: 1
        }
      }
    });
  }

  async upsertDirectUpiPaymentLinkRecord(params: {
    tenantId: string;
    invoiceId: string;
    upiUri: string;
    amountPaise: bigint;
  }) {
    const providerLinkId = `upi_${params.invoiceId}`;
    return prisma.paymentLink.upsert({
      where: { providerLinkId },
      update: {
        shortUrl: params.upiUri,
        amountPaise: params.amountPaise,
        status: 'CREATED'
      },
      create: {
        tenantId: params.tenantId,
        invoiceId: params.invoiceId,
        provider: 'DIRECT_UPI',
        providerLinkId,
        shortUrl: params.upiUri,
        amountPaise: params.amountPaise,
        status: 'CREATED'
      }
    });
  }

  async markInvoicePaidManually(
    tenantId: string,
    invoiceId: string,
    utrNumber?: string
  ) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.invoice.findFirst({
        where: { id: invoiceId, tenantId },
        select: { id: true, leadId: true, status: true }
      });

      if (!existing) {
        return null;
      }

      const paidMarkedAt = new Date();
      const updatedInvoice = await tx.invoice.update({
        where: { id: existing.id },
        data: {
          status: 'PAID',
          utrNumber: utrNumber ?? null,
          paidMarkedAt
        },
        select: {
          id: true,
          invoiceNumber: true,
          status: true,
          totalPaise: true,
          utrNumber: true,
          paidMarkedAt: true,
          updatedAt: true
        }
      });

      await tx.paymentLink.updateMany({
        where: {
          invoiceId: existing.id,
          tenantId,
          status: 'CREATED'
        },
        data: {
          status: 'PAID',
          paidAt: paidMarkedAt
        }
      });

      await tx.lead.update({
        where: { id: existing.leadId },
        data: { status: 'CONVERTED' }
      });

      return updatedInvoice;
    });
  }

  async markSentInvoicesOverdue(todayDate: Date): Promise<number> {
    const result = await prisma.invoice.updateMany({
      where: {
        status: 'SENT',
        dueDate: { lt: todayDate }
      },
      data: {
        status: 'OVERDUE'
      }
    });
    return result.count;
  }

  async findAutoRecoveryTenants() {
    return prisma.botConfig.findMany({
      where: {
        autoRecoveryEnabled: true
      },
      select: {
        tenantId: true,
        reminderDaysBefore: true
      }
    });
  }

  async findEligibleInvoicesForRecovery(tenantId: string) {
    return prisma.invoice.findMany({
      where: {
        tenantId,
        status: { in: ['SENT', 'OVERDUE', 'PARTIALLY_PAID'] }
      },
      select: {
        id: true,
        dueDate: true,
        recoveryLogs: {
          select: {
            reminderStage: true
          }
        }
      }
    });
  }

  async createRecoveryLog(params: {
    tenantId: string;
    invoiceId: string;
    channel: RecoveryChannel;
    reminderStage: ReminderStage;
    deliveryStatus: string;
  }): Promise<void> {
    await prisma.recoveryLog.create({
      data: {
        tenantId: params.tenantId,
        invoiceId: params.invoiceId,
        channel: params.channel,
        reminderStage: params.reminderStage,
        deliveryStatus: params.deliveryStatus
      }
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

  async recordWhatsAppRecoveryMessage(params: {
    tenantId: string;
    leadId: string;
    content: string;
    externalMessageId: string;
  }): Promise<void> {
    const now = new Date();
    const preview = params.content.slice(0, 160);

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
          messageType: 'PAYMENT_LINK',
          content: params.content,
          externalMessageId: params.externalMessageId,
          deliveryStatus: 'SENT'
        }
      });
    });
  }
}

export const recoveryRepository = new RecoveryRepository();
