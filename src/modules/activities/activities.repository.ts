import {
  InvoiceStatus,
  MessageType,
  OAuthProvider,
  OAuthStatus,
  SenderType
} from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { getIstDateWindow } from '../recovery/recovery.repository.js';

export type BotActivityChannel = 'meta_ads' | 'whatsapp' | 'instagram' | 'upi_pay';
export type BotActivityRange = 'today' | '7d' | 'all';

function resolveSinceDate(range: BotActivityRange): Date | undefined {
  if (range === 'all') {
    return undefined;
  }
  const { istDayStartUtc } = getIstDateWindow();
  if (range === 'today') {
    return istDayStartUtc;
  }
  return new Date(istDayStartUtc.getTime() - 6 * 24 * 60 * 60 * 1000);
}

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
    const { istDayStartUtc, istDayEndUtc } = getIstDateWindow();

    const [
      baseState,
      totalLeadsCount,
      hotLeadsCount,
      leadsTodayCount,
      activeChatsCount,
      waitingChatsCount,
      billedTodayAgg,
      paidTodayCount,
      pendingDuesAgg,
      collectedTodayAgg,
      recentLeads,
      recentConversations,
      recentRecoveryLogs,
      recentUnpaidInvoices,
      metaAdsLeadCount
    ] = await Promise.all([
      loadChannelConnectionAndConfig(tenantId),
      prisma.lead.count({ where: { tenantId } }),
      prisma.lead.count({ where: { tenantId, status: 'HOT' } }),
      prisma.lead.count({
        where: {
          tenantId,
          createdAt: { gte: istDayStartUtc, lt: istDayEndUtc }
        }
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
      }),
      prisma.lead.count({
        where: {
          tenantId,
          source: { code: 'meta_ad' }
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
        metaAdsLeadCount,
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

  async getChannelActivityData(
    tenantId: string,
    channel: BotActivityChannel,
    range: BotActivityRange,
    limit: number
  ) {
    const baseState = await loadChannelConnectionAndConfig(tenantId);
    if (!baseState) {
      return null;
    }

    const sinceDate = resolveSinceDate(range);

    if (channel === 'meta_ads') {
      const baseWhere = {
        tenantId,
        source: { code: 'meta_ad' },
        ...(sinceDate ? { createdAt: { gte: sinceDate } } : {})
      };

      const [leadsCreatedCount, qualifiedCount, handoffsCount, leads] =
        await Promise.all([
          prisma.lead.count({ where: baseWhere }),
          prisma.lead.count({
            where: {
              ...baseWhere,
              status: { in: ['HOT', 'CONVERTED'] }
            }
          }),
          prisma.lead.count({
            where: {
              ...baseWhere,
              conversation: { isNot: null }
            }
          }),
          prisma.lead.findMany({
            where: baseWhere,
            orderBy: { createdAt: 'desc' },
            take: limit,
            include: {
              source: { select: { code: true, label: true } },
              conversation: {
                select: {
                  id: true,
                  lastMessageAt: true,
                  unreadCount: true
                }
              }
            }
          })
        ]);

      return {
        channel,
        baseState,
        metaAds: {
          leadsCreatedCount,
          qualifiedCount,
          handoffsCount,
          leads
        }
      };
    }

    if (channel === 'whatsapp') {
      const botMsgWhere = {
        tenantId,
        senderType: SenderType.AI_BOT,
        ...(sinceDate ? { createdAt: { gte: sinceDate } } : {})
      };
      const inboundMsgWhere = {
        tenantId,
        senderType: SenderType.LEAD,
        ...(sinceDate ? { createdAt: { gte: sinceDate } } : {})
      };
      const invoiceWhere = {
        tenantId,
        status: {
          in: [
            InvoiceStatus.SENT,
            InvoiceStatus.PAID,
            InvoiceStatus.OVERDUE,
            InvoiceStatus.PARTIALLY_PAID
          ]
        },
        ...(sinceDate ? { createdAt: { gte: sinceDate } } : {})
      };

      const [
        repliesSentCount,
        inquiriesCount,
        billsSharedCount,
        botMessages,
        sharedInvoices,
        inboundConversations
      ] = await Promise.all([
        prisma.message.count({ where: botMsgWhere }),
        prisma.message.count({ where: inboundMsgWhere }),
        prisma.invoice.count({ where: invoiceWhere }),
        prisma.message.findMany({
          where: botMsgWhere,
          orderBy: { createdAt: 'desc' },
          take: limit,
          include: {
            conversation: {
              select: {
                id: true,
                lead: {
                  select: {
                    id: true,
                    contactName: true,
                    contactPhone: true,
                    status: true
                  }
                }
              }
            }
          }
        }),
        prisma.invoice.findMany({
          where: invoiceWhere,
          orderBy: { createdAt: 'desc' },
          take: limit,
          include: {
            lead: {
              select: {
                id: true,
                contactName: true
              }
            }
          }
        }),
        prisma.conversation.findMany({
          where: {
            tenantId,
            ...(sinceDate ? { lastMessageAt: { gte: sinceDate } } : {})
          },
          orderBy: [{ lastMessageAt: 'desc' }, { updatedAt: 'desc' }],
          take: Math.min(limit, 20),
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
        })
      ]);

      return {
        channel,
        baseState,
        whatsapp: {
          repliesSentCount,
          inquiriesCount,
          billsSharedCount,
          botMessages,
          sharedInvoices,
          inboundConversations
        }
      };
    }

    if (channel === 'instagram') {
      const igLeadWhere = {
        tenantId,
        source: { code: 'meta_ad' },
        ...(sinceDate ? { createdAt: { gte: sinceDate } } : {})
      };
      const igReplyWhere = {
        tenantId,
        senderType: SenderType.AI_BOT,
        messageType: MessageType.TEXT,
        conversation: {
          lead: {
            source: { code: 'meta_ad' }
          }
        },
        ...(sinceDate ? { createdAt: { gte: sinceDate } } : {})
      };

      const [leadsCapturedCount, dmRepliesCount, qualifiedCount, leads, replies] =
        await Promise.all([
          prisma.lead.count({ where: igLeadWhere }),
          prisma.message.count({ where: igReplyWhere }),
          prisma.lead.count({
            where: {
              ...igLeadWhere,
              status: { in: ['HOT', 'CONVERTED'] }
            }
          }),
          prisma.lead.findMany({
            where: igLeadWhere,
            orderBy: { createdAt: 'desc' },
            take: limit
          }),
          prisma.message.findMany({
            where: igReplyWhere,
            orderBy: { createdAt: 'desc' },
            take: limit,
            include: {
              conversation: {
                select: {
                  id: true,
                  lead: {
                    select: {
                      id: true,
                      contactName: true,
                      contactPhone: true,
                      status: true
                    }
                  }
                }
              }
            }
          })
        ]);

      return {
        channel,
        baseState,
        instagram: {
          leadsCapturedCount,
          dmRepliesCount,
          qualifiedCount,
          leads,
          replies
        }
      };
    }

    const recoveryWhere = {
      tenantId,
      ...(sinceDate ? { sentAt: { gte: sinceDate } } : {})
    };
    const paymentLinkWhere = {
      tenantId,
      ...(sinceDate ? { createdAt: { gte: sinceDate } } : {})
    };
    const paidWhere = {
      tenantId,
      status: InvoiceStatus.PAID,
      ...(sinceDate ? { updatedAt: { gte: sinceDate } } : {})
    };

    const [
      remindersSentCount,
      linksGeneratedCount,
      paidAgg,
      recoveryLogs,
      paymentLinks,
      paidInvoices
    ] = await Promise.all([
      prisma.recoveryLog.count({ where: recoveryWhere }),
      prisma.paymentLink.count({ where: paymentLinkWhere }),
      prisma.invoice.aggregate({
        where: paidWhere,
        _sum: { totalPaise: true },
        _count: { id: true }
      }),
      prisma.recoveryLog.findMany({
        where: recoveryWhere,
        orderBy: { sentAt: 'desc' },
        take: limit,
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
      prisma.paymentLink.findMany({
        where: paymentLinkWhere,
        orderBy: { createdAt: 'desc' },
        take: limit,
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
        where: paidWhere,
        orderBy: { updatedAt: 'desc' },
        take: limit,
        include: {
          lead: { select: { contactName: true } }
        }
      })
    ]);

    return {
      channel: 'upi_pay' as const,
      baseState,
      upiPay: {
        remindersSentCount,
        linksGeneratedCount,
        collectedPaise: paidAgg._sum.totalPaise ?? 0n,
        paidCount: paidAgg._count.id,
        recoveryLogs,
        paymentLinks,
        paidInvoices
      }
    };
  }
}

export const activitiesRepository = new ActivitiesRepository();
