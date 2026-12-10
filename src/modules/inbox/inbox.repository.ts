import { LeadStatus, MessageType, Prisma, SenderType } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { ensureLeadPipelineTablesOnce } from '../leads/leadFollowUp.service.js';

export interface ConversationListItem {
  id: string;
  tenantId: string;
  unreadCount: number;
  lastMessagePreview: string | null;
  lastMessageAt: Date | null;
  updatedAt: Date;
  lead: {
    id: string;
    contactName: string;
    contactPhone: string;
    companyName: string | null;
    status: LeadStatus;
    aiAutoReply: boolean;
    aiSummary: string | null;
  };
}

export interface MessageListItem {
  id: string;
  tenantId: string;
  conversationId: string;
  senderType: SenderType;
  messageType: MessageType;
  content: string;
  mediaUrl: string | null;
  externalMessageId: string | null;
  deliveryStatus: string;
  createdAt: Date;
  senderProfile: {
    id: string;
    fullName: string;
    avatarUrl: string | null;
  } | null;
}

export class InboxRepository {
  async listConversationsCursor(
    tenantId: string,
    options: {
      cursor?: string;
      limit: number;
      onlyHot?: boolean;
      unreadOnly?: boolean;
    }
  ): Promise<ConversationListItem[]> {
    return prisma.conversation.findMany({
      where: {
        tenantId,
        ...(options.onlyHot ? { lead: { status: { in: ['HOT', 'QUALIFIED'] } } } : {}),
        ...(options.unreadOnly ? { unreadCount: { gt: 0 } } : {})
      },
      take: options.limit + 1,
      ...(options.cursor
        ? {
            cursor: { id: options.cursor },
            skip: 1
          }
        : {}),
      orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
      select: {
        id: true,
        tenantId: true,
        unreadCount: true,
        lastMessagePreview: true,
        lastMessageAt: true,
        updatedAt: true,
        lead: {
          select: {
            id: true,
            contactName: true,
            contactPhone: true,
            companyName: true,
            status: true,
            aiAutoReply: true,
            aiSummary: true
          }
        }
      }
    });
  }

  async findConversationScoped(tenantId: string, conversationId: string) {
    return prisma.conversation.findFirst({
      where: {
        id: conversationId,
        tenantId
      },
      select: {
        id: true,
        tenantId: true,
        leadId: true,
        lead: {
          select: {
            id: true,
            contactName: true,
            contactPhone: true,
            status: true,
            aiAutoReply: true
          }
        }
      }
    });
  }

  async listMessagesAndResetUnread(
    tenantId: string,
    conversationId: string,
    options: { cursor?: string; limit: number }
  ): Promise<MessageListItem[] | null> {
    const conversation = await prisma.conversation.findFirst({
      where: { id: conversationId, tenantId },
      select: { id: true }
    });
    if (!conversation) {
      return null;
    }

    const [rows] = await prisma.$transaction([
      prisma.message.findMany({
        where: {
          tenantId,
          conversationId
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
          conversationId: true,
          senderType: true,
          messageType: true,
          content: true,
          mediaUrl: true,
          externalMessageId: true,
          deliveryStatus: true,
          createdAt: true,
          sender: {
            select: {
              id: true,
              fullName: true,
              avatarUrl: true
            }
          }
        }
      }),
      prisma.conversation.update({
        where: { id: conversationId },
        data: { unreadCount: 0 }
      })
    ]);

    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenantId,
      conversationId: row.conversationId,
      senderType: row.senderType,
      messageType: row.messageType,
      content: row.content,
      mediaUrl: row.mediaUrl,
      externalMessageId: row.externalMessageId,
      deliveryStatus: row.deliveryStatus,
      createdAt: row.createdAt,
      senderProfile: row.sender
    }));
  }

  async findWhatsAppOAuthByPhoneNumberId(phoneNumberId: string) {
    const waConn = await prisma.whatsAppConnection.findFirst({
      where: {
        phoneNumberId,
        status: 'CONNECTED'
      },
      select: {
        id: true,
        tenantId: true,
        phoneNumberId: true
      }
    });

    if (waConn) {
      return {
        id: waConn.id,
        tenantId: waConn.tenantId,
        externalAccountId: waConn.phoneNumberId
      };
    }

    return prisma.oAuthConnection.findFirst({
      where: {
        provider: 'WHATSAPP_CLOUD',
        status: 'CONNECTED',
        externalAccountId: phoneNumberId
      }
    });
  }

  async recordOutboundMessage(params: {
    tenantId: string;
    conversationId: string;
    senderType: SenderType;
    senderProfileId: string | null;
    content: string;
    externalMessageId: string;
    leadUpdate?: {
      leadId: string;
      aiSummary: string;
      promoteToHot: boolean;
      currentStatus: LeadStatus;
    };
  }) {
    const now = new Date();
    const preview = params.content.slice(0, 160);

    return prisma.$transaction(async (tx) => {
      const message = await tx.message.create({
        data: {
          tenantId: params.tenantId,
          conversationId: params.conversationId,
          senderType: params.senderType,
          senderProfileId: params.senderProfileId,
          messageType: 'TEXT',
          content: params.content,
          externalMessageId: params.externalMessageId,
          deliveryStatus: 'SENT'
        },
        select: {
          id: true,
          tenantId: true,
          conversationId: true,
          senderType: true,
          messageType: true,
          content: true,
          mediaUrl: true,
          externalMessageId: true,
          deliveryStatus: true,
          createdAt: true,
          sender: {
            select: {
              id: true,
              fullName: true,
              avatarUrl: true
            }
          }
        }
      });

      await tx.conversation.update({
        where: { id: params.conversationId },
        data: {
          lastMessagePreview: preview,
          lastMessageAt: now
        }
      });

      if (params.leadUpdate) {
        const isClosed =
          params.leadUpdate.currentStatus === 'CONVERTED' ||
          params.leadUpdate.currentStatus === 'WON' ||
          params.leadUpdate.currentStatus === 'LOST';
        const nextStatus =
          params.leadUpdate.promoteToHot && !isClosed
            ? 'QUALIFIED'
            : params.leadUpdate.currentStatus === 'NEW'
              ? 'AI_CHATTING'
              : params.leadUpdate.currentStatus;

        await tx.lead.update({
          where: { id: params.leadUpdate.leadId },
          data: {
            aiSummary: params.leadUpdate.aiSummary,
            status: nextStatus,
            lastContactedAt: now
          }
        });
      }

      return {
        id: message.id,
        tenantId: message.tenantId,
        conversationId: message.conversationId,
        senderType: message.senderType,
        messageType: message.messageType,
        content: message.content,
        mediaUrl: message.mediaUrl,
        externalMessageId: message.externalMessageId,
        deliveryStatus: message.deliveryStatus,
        createdAt: message.createdAt,
        senderProfile: message.sender
      };
    });
  }

  async toggleLeadAiAutoReply(
    tenantId: string,
    conversationId: string,
    aiAutoReply: boolean
  ) {
    const conversation = await prisma.conversation.findFirst({
      where: { id: conversationId, tenantId },
      select: { leadId: true }
    });
    if (!conversation) {
      return null;
    }

    return prisma.lead.update({
      where: { id: conversation.leadId },
      data: { aiAutoReply },
      select: {
        id: true,
        aiAutoReply: true,
        status: true
      }
    });
  }

  async resolveWhatsAppInboundSourceId(): Promise<number | null> {
    const source = await prisma.leadSource.findUnique({
      where: { code: 'whatsapp_inbound' },
      select: { id: true }
    });
    return source?.id ?? null;
  }

  async persistInboundWhatsAppMessage(params: {
    tenantId: string;
    sourceId: number;
    contactPhone: string;
    contactName: string;
    externalMessageId: string;
    content: string;
  }): Promise<{
    isDuplicate: boolean;
    conversationId: string;
    leadId: string;
    isNewLead: boolean;
    shouldTriggerAiReply: boolean;
  }> {
    await ensureLeadPipelineTablesOnce();
    const now = new Date();
    const preview = params.content.slice(0, 160);

    try {
      return await prisma.$transaction(async (tx) => {
        const existingMessage = await tx.message.findUnique({
          where: { externalMessageId: params.externalMessageId },
          select: { id: true, conversationId: true }
        });

        if (existingMessage) {
          return {
            isDuplicate: true,
            conversationId: existingMessage.conversationId,
            leadId: '',
            isNewLead: false,
            shouldTriggerAiReply: false
          };
        }

        const lead = await tx.lead.upsert({
          where: {
            tenantId_contactPhone: {
              tenantId: params.tenantId,
              contactPhone: params.contactPhone
            }
          },
          update: {
            lastContactedAt: now
          },
          create: {
            tenantId: params.tenantId,
            sourceId: params.sourceId,
            contactName: params.contactName,
            contactPhone: params.contactPhone,
            status: 'NEW',
            aiAutoReply: true,
            metadataJson: {
              source: 'WHATSAPP',
              firstInboundAt: now.toISOString()
            } as Prisma.InputJsonValue,
            lastContactedAt: now
          }
        });

        const conversation = await tx.conversation.upsert({
          where: { leadId: lead.id },
          update: {
            unreadCount: { increment: 1 },
            lastMessagePreview: preview,
            lastMessageAt: now
          },
          create: {
            tenantId: params.tenantId,
            leadId: lead.id,
            unreadCount: 1,
            lastMessagePreview: preview,
            lastMessageAt: now
          }
        });

        await tx.message.create({
          data: {
            tenantId: params.tenantId,
            conversationId: conversation.id,
            senderType: 'LEAD',
            messageType: 'TEXT',
            content: params.content,
            externalMessageId: params.externalMessageId,
            deliveryStatus: 'RECEIVED'
          }
        });

        await tx.leadActivity.create({
          data: {
            tenantId: params.tenantId,
            leadId: lead.id,
            activityType: 'WHATSAPP_INBOUND',
            notes: params.content.slice(0, 250)
          }
        });

        const botConfig = await tx.botConfig.findUnique({
          where: { tenantId: params.tenantId },
          select: { aiCloserEnabled: true }
        });

        return {
          isDuplicate: false,
          conversationId: conversation.id,
          leadId: lead.id,
          isNewLead: Math.abs(lead.createdAt.getTime() - now.getTime()) < 10_000,
          shouldTriggerAiReply: Boolean(botConfig?.aiCloserEnabled && lead.aiAutoReply)
        };
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return {
          isDuplicate: true,
          conversationId: '',
          leadId: '',
          isNewLead: false,
          shouldTriggerAiReply: false
        };
      }
      throw error;
    }
  }

  async loadAiReplyContext(tenantId: string, conversationId: string) {
    const [conversation, tenant, recentMessages] = await Promise.all([
      prisma.conversation.findFirst({
        where: { id: conversationId, tenantId },
        select: {
          id: true,
          lead: {
            select: {
              id: true,
              contactName: true,
              contactPhone: true,
              status: true,
              aiAutoReply: true,
              metadataJson: true,
              source: {
                select: {
                  label: true
                }
              }
            }
          }
        }
      }),
      prisma.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          businessName: true,
          businessCategory: true,
          businessDetails: true,
          botConfig: {
            select: {
              aiCloserEnabled: true,
              aiSystemTone: true
            }
          },
          skills: {
            where: { isEnabled: true },
            orderBy: { updatedAt: 'desc' }
          }
        }
      }),
      prisma.message.findMany({
        where: { tenantId, conversationId },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: {
          senderType: true,
          content: true
        }
      })
    ]);

    return {
      conversation,
      tenant,
      recentMessages: recentMessages.reverse()
    };
  }
}

export const inboxRepository = new InboxRepository();
