import { InvoiceStatus, OAuthProvider, OAuthStatus } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { ensureLeadPipelineTablesOnce } from '../leads/leadFollowUp.service.js';
import { getIstDateWindow } from '../recovery/recovery.repository.js';

async function loadChannelConnectionAndConfig(tenantId: string) {
  const [tenant, botConfig, oauthConnections, whatsappConnection] =
    await Promise.all([
      prisma.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          businessName: true,
          currencyCode: true,
          upiId: true
        }
      }),
      prisma.botConfig.findUnique({
        where: { tenantId },
        select: {
          autoOutreachEnabled: true,
          aiCloserEnabled: true,
          autoRecoveryEnabled: true
        }
      }),
      prisma.oAuthConnection.findMany({
        where: {
          tenantId,
          status: OAuthStatus.CONNECTED
        },
        select: {
          provider: true,
          externalAccountId: true,
          metadataJson: true
        }
      }),
      prisma.whatsAppConnection.findUnique({
        where: { tenantId },
        select: {
          status: true,
          displayPhoneNumber: true,
          verifiedName: true
        }
      })
    ]);

  if (!tenant) {
    return null;
  }

  const metaConn = oauthConnections.find(
    (item) => item.provider === OAuthProvider.META_ADS
  );
  const whatsappOAuth = oauthConnections.find(
    (item) => item.provider === OAuthProvider.WHATSAPP_CLOUD
  );

  const metaMetadata =
    metaConn?.metadataJson && typeof metaConn.metadataJson === 'object'
      ? (metaConn.metadataJson as Record<string, unknown>)
      : null;
  const instagramConnected = Boolean(
    metaConn &&
      (metaMetadata?.['instagramConnected'] === true ||
        metaMetadata?.['igAccountId'] ||
        metaConn.externalAccountId)
  );

  return {
    tenant,
    channels: {
      metaConnected: Boolean(metaConn),
      whatsappConnected:
        Boolean(whatsappOAuth) || whatsappConnection?.status === OAuthStatus.CONNECTED,
      instagramConnected,
      upiConnected: Boolean(tenant.upiId && tenant.upiId.trim().length > 0)
    },
    botConfig: {
      autoOutreachEnabled: botConfig?.autoOutreachEnabled ?? false,
      aiCloserEnabled: botConfig?.aiCloserEnabled ?? true,
      autoRecoveryEnabled: botConfig?.autoRecoveryEnabled ?? false
    }
  };
}

export class ActivitiesRepository {
  async getLiveWorkspaceSnapshot(tenantId: string) {
    await ensureLeadPipelineTablesOnce();
    const { istDayStartUtc, istDayEndUtc } = getIstDateWindow();

    const [
      baseState,
      totalLeadsCount,
      hotLeadsCount,
      leadsTodayCount,
      pendingFollowUpsCount,
      wonTodayAgg,
      activeChatsCount,
      waitingChatsCount,
      billedTodayAgg,
      paidTodayCount,
      pendingDuesAgg,
      collectedTodayAgg,
      recentLeads,
      recentConversations,
      recentRecoveryLogs,
      recentUnpaidInvoices
    ] = await Promise.all([
      loadChannelConnectionAndConfig(tenantId),
      prisma.lead.count({ where: { tenantId } }),
      prisma.lead.count({ where: { tenantId, status: { in: ['HOT', 'QUALIFIED'] } } }),
      prisma.lead.count({
        where: {
          tenantId,
          createdAt: { gte: istDayStartUtc, lt: istDayEndUtc }
        }
      }),
      prisma.lead.count({
        where: {
          tenantId,
          OR: [{ status: 'FOLLOW_UP' }, { nextFollowUpAt: { not: null } }]
        }
      }),
      prisma.lead.aggregate({
        where: {
          tenantId,
          status: { in: ['WON', 'CONVERTED'] },
          closedAt: { gte: istDayStartUtc, lt: istDayEndUtc }
        },
        _sum: { dealAmountPaise: true },
        _count: { id: true }
      }),
      prisma.conversation.count({ where: { tenantId } }),
      prisma.conversation.count({
        where: { tenantId, unreadCount: { gt: 0 } }
      }),
      prisma.invoice.aggregate({
        where: {
          tenantId,
          status: { not: InvoiceStatus.CANCELLED },
          createdAt: { gte: istDayStartUtc, lt: istDayEndUtc }
        },
        _sum: { totalPaise: true }
      }),
      prisma.invoice.count({
        where: {
          tenantId,
          status: InvoiceStatus.PAID,
          updatedAt: { gte: istDayStartUtc, lt: istDayEndUtc }
        }
      }),
      prisma.invoice.aggregate({
        where: {
          tenantId,
          status: {
            in: [
              InvoiceStatus.SENT,
              InvoiceStatus.OVERDUE,
              InvoiceStatus.PARTIALLY_PAID
            ]
          }
        },
        _sum: { totalPaise: true },
        _count: { id: true }
      }),
      prisma.invoice.aggregate({
        where: {
          tenantId,
          status: InvoiceStatus.PAID,
          updatedAt: { gte: istDayStartUtc, lt: istDayEndUtc }
        },
        _sum: { totalPaise: true }
      }),
      prisma.lead.findMany({
        where: { tenantId },
        orderBy: [{ lastContactedAt: 'desc' }, { updatedAt: 'desc' }],
        take: 12,
        include: {
          source: { select: { code: true, label: true } }
        }
      }),
      prisma.conversation.findMany({
        where: { tenantId },
        orderBy: [{ lastMessageAt: 'desc' }, { updatedAt: 'desc' }],
        take: 12,
        include: {
          lead: {
            select: {
              id: true,
              contactName: true,
              contactPhone: true,
              status: true
            }
          }
        }
      }),
      prisma.recoveryLog.findMany({
        where: { tenantId },
        orderBy: { sentAt: 'desc' },
        take: 12,
        include: {
          invoice: {
            select: {
              id: true,
              invoiceNumber: true,
              totalPaise: true,
              lead: { select: { contactName: true } }
            }
          }
        }
      }),
      prisma.invoice.findMany({
        where: {
          tenantId,
          status: {
            in: [
              InvoiceStatus.SENT,
              InvoiceStatus.OVERDUE,
              InvoiceStatus.PARTIALLY_PAID
            ]
          }
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
        include: {
          lead: { select: { contactName: true } },
          paymentLinks: {
            orderBy: { createdAt: 'desc' },
            take: 1
          }
        }
      })
    ]);

    if (!baseState) {
      return null;
    }

    return {
      tenant: baseState.tenant,
      channels: baseState.channels,
      botConfig: baseState.botConfig,
      pipeline: {
        activeLeadsCount: totalLeadsCount,
        hotLeadsCount,
        leadsTodayCount,
        pendingFollowUpsCount,
        wonTodayCount: wonTodayAgg._count.id,
        wonRevenueTodayPaise: wonTodayAgg._sum.dealAmountPaise ?? 0n,
        liveChatsCount: activeChatsCount,
        waitingChatsCount,
        billedTodayPaise: billedTodayAgg._sum.totalPaise ?? 0n,
        paidTodayCount,
        pendingDuesPaise: pendingDuesAgg._sum.totalPaise ?? 0n,
        dueInvoicesCount: pendingDuesAgg._count.id,
        collectedTodayPaise: collectedTodayAgg._sum.totalPaise ?? 0n
      },
      recentLeads,
      recentConversations,
      recentRecoveryLogs,
      recentUnpaidInvoices
    };
  }
}

export const activitiesRepository = new ActivitiesRepository();
