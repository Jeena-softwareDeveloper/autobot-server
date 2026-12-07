import { type LeadStatus, type OAuthProvider, OAuthStatus } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { getIstDateWindow } from '../recovery/recovery.repository.js';
import type { CreateLeadInput, UpdateLeadInput } from './lead.validation.js';

const CANONICAL_SOURCES: Record<string, { id: number; label: string }> = {
  meta_ad: { id: 1, label: 'Meta Ad' },
  maps_search: { id: 2, label: 'Google Maps Search' },
  manual: { id: 3, label: 'Manual Entry' },
  whatsapp_inbound: { id: 4, label: 'WhatsApp Inbound' },
  DISCOVERY: { id: 5, label: 'Discovery' },
  CALL: { id: 6, label: 'Call' },
  MANUAL: { id: 7, label: 'Manual' },
  CHAT: { id: 8, label: 'Chat' }
};

const LEAD_LIST_SELECT = {
  id: true,
  tenantId: true,
  contactName: true,
  contactPhone: true,
  companyName: true,
  city: true,
  status: true,
  aiAutoReply: true,
  aiSummary: true,
  lastContactedAt: true,
  createdAt: true,
  updatedAt: true,
  source: {
    select: {
      code: true,
      label: true
    }
  },
  assignedTo: {
    select: {
      id: true,
      fullName: true,
      avatarUrl: true
    }
  }
} as const;

export interface LeadListItem {
  id: string;
  tenantId: string;
  contactName: string;
  contactPhone: string;
  companyName: string | null;
  city: string | null;
  status: LeadStatus;
  aiAutoReply: boolean;
  aiSummary: string | null;
  lastContactedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  source: {
    code: string;
    label: string;
  };
  assignedProfile: {
    id: string;
    fullName: string;
    avatarUrl: string | null;
  } | null;
}

export class LeadRepository {
  async resolveSourceIdByCode(code: string): Promise<number | null> {
    const source = await prisma.leadSource.findUnique({
      where: { code },
      select: { id: true }
    });
    if (source) {
      return source.id;
    }

    const meta = CANONICAL_SOURCES[code];
    if (!meta) {
      return null;
    }

    const existingById = await prisma.leadSource.findUnique({
      where: { id: meta.id },
      select: { id: true }
    });

    if (!existingById) {
      const created = await prisma.leadSource.upsert({
        where: { code },
        update: { label: meta.label },
        create: { id: meta.id, code, label: meta.label },
        select: { id: true }
      });
      return created.id;
    }

    const maxRow = await prisma.leadSource.aggregate({ _max: { id: true } });
    const nextId = (maxRow._max.id ?? 8) + 1;
    const created = await prisma.leadSource.upsert({
      where: { code },
      update: { label: meta.label },
      create: { id: nextId, code, label: meta.label },
      select: { id: true }
    });
    return created.id;
  }

  async findLeadByPhoneScoped(
    tenantId: string,
    contactPhone: string
  ): Promise<LeadListItem | null> {
    const row = await prisma.lead.findUnique({
      where: {
        tenantId_contactPhone: {
          tenantId,
          contactPhone
        }
      },
      select: LEAD_LIST_SELECT
    });

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      tenantId: row.tenantId,
      contactName: row.contactName,
      contactPhone: row.contactPhone,
      companyName: row.companyName,
      city: row.city,
      status: row.status,
      aiAutoReply: row.aiAutoReply,
      aiSummary: row.aiSummary,
      lastContactedAt: row.lastContactedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      source: row.source,
      assignedProfile: row.assignedTo
    };
  }

  async findExistingPhonesScoped(
    tenantId: string,
    phones: string[]
  ): Promise<Set<string>> {
    if (phones.length === 0) {
      return new Set();
    }
    const existing = await prisma.lead.findMany({
      where: {
        tenantId,
        contactPhone: { in: phones }
      },
      select: { contactPhone: true }
    });
    return new Set(existing.map((item) => item.contactPhone));
  }

  async createDiscoveredLeadsAndReturn(
    tenantId: string,
    sourceId: number,
    leads: Array<{
      contactName: string;
      contactPhone: string;
      companyName?: string;
      city: string;
      address?: string;
    }>
  ): Promise<LeadListItem[]> {
    if (leads.length === 0) {
      return [];
    }

    const phones = leads.map((item) => item.contactPhone);
    const existingSet = await this.findExistingPhonesScoped(tenantId, phones);
    const freshLeads = leads.filter((item) => !existingSet.has(item.contactPhone));

    if (freshLeads.length === 0) {
      return [];
    }

    await prisma.lead.createMany({
      data: freshLeads.map((lead) => ({
        tenantId,
        sourceId,
        contactName: lead.contactName,
        contactPhone: lead.contactPhone,
        companyName: lead.companyName ?? null,
        city: lead.city,
        aiSummary: lead.address ?? null,
        status: 'NEW'
      })),
      skipDuplicates: true
    });

    const inserted = await prisma.lead.findMany({
      where: {
        tenantId,
        contactPhone: { in: freshLeads.map((item) => item.contactPhone) }
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: LEAD_LIST_SELECT
    });

    return inserted.map((row) => ({
      id: row.id,
      tenantId: row.tenantId,
      contactName: row.contactName,
      contactPhone: row.contactPhone,
      companyName: row.companyName,
      city: row.city,
      status: row.status,
      aiAutoReply: row.aiAutoReply,
      aiSummary: row.aiSummary,
      lastContactedAt: row.lastContactedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      source: row.source,
      assignedProfile: row.assignedTo
    }));
  }

  async captureLeadWithDedup(
    tenantId: string,
    sourceId: number,
    input: {
      contactName: string;
      contactPhone: string;
      notes?: string;
      companyName?: string;
      city?: string;
      assignedProfileId?: string;
    }
  ): Promise<{ lead: LeadListItem; isNew: boolean }> {
    const existing = await this.findLeadByPhoneScoped(tenantId, input.contactPhone);
    if (existing) {
      const shouldUpdateName =
        input.contactName &&
        input.contactName !== input.contactPhone &&
        existing.contactName === existing.contactPhone;
      const shouldUpdateNotes = Boolean(input.notes && !existing.aiSummary);

      if (shouldUpdateName || shouldUpdateNotes) {
        const updated = await prisma.lead.update({
          where: { id: existing.id },
          data: {
            ...(shouldUpdateName ? { contactName: input.contactName } : {}),
            ...(shouldUpdateNotes ? { aiSummary: input.notes } : {})
          },
          select: LEAD_LIST_SELECT
        });
        return {
          isNew: false,
          lead: {
            id: updated.id,
            tenantId: updated.tenantId,
            contactName: updated.contactName,
            contactPhone: updated.contactPhone,
            companyName: updated.companyName,
            city: updated.city,
            status: updated.status,
            aiAutoReply: updated.aiAutoReply,
            aiSummary: updated.aiSummary,
            lastContactedAt: updated.lastContactedAt,
            createdAt: updated.createdAt,
            updatedAt: updated.updatedAt,
            source: updated.source,
            assignedProfile: updated.assignedTo
          }
        };
      }

      return { lead: existing, isNew: false };
    }

    const created = await prisma.lead.create({
      data: {
        tenantId,
        sourceId,
        assignedProfileId: input.assignedProfileId ?? null,
        contactName: input.contactName,
        contactPhone: input.contactPhone,
        companyName: input.companyName ?? null,
        city: input.city ?? null,
        aiSummary: input.notes ?? null,
        status: 'NEW'
      },
      select: LEAD_LIST_SELECT
    });

    return {
      isNew: true,
      lead: {
        id: created.id,
        tenantId: created.tenantId,
        contactName: created.contactName,
        contactPhone: created.contactPhone,
        companyName: created.companyName,
        city: created.city,
        status: created.status,
        aiAutoReply: created.aiAutoReply,
        aiSummary: created.aiSummary,
        lastContactedAt: created.lastContactedAt,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
        source: created.source,
        assignedProfile: created.assignedTo
      }
    };
  }

  async verifyTenantMember(tenantId: string, profileId: string): Promise<boolean> {
    const membership = await prisma.tenantMember.findUnique({
      where: {
        tenantId_profileId: {
          tenantId,
          profileId
        }
      },
      select: { id: true }
    });
    return membership !== null;
  }

  async createLead(tenantId: string, sourceId: number, input: CreateLeadInput) {
    const created = await prisma.lead.create({
      data: {
        tenantId,
        sourceId,
        assignedProfileId: input.assignedProfileId ?? null,
        contactName: input.contactName,
        contactPhone: input.contactPhone,
        companyName: input.companyName ?? null,
        city: input.city ?? null
      },
      select: {
        id: true,
        tenantId: true,
        contactName: true,
        contactPhone: true,
        companyName: true,
        city: true,
        status: true,
        aiAutoReply: true,
        aiSummary: true,
        lastContactedAt: true,
        createdAt: true,
        updatedAt: true,
        source: {
          select: {
            code: true,
            label: true
          }
        },
        assignedTo: {
          select: {
            id: true,
            fullName: true,
            avatarUrl: true
          }
        }
      }
    });

    return {
      id: created.id,
      tenantId: created.tenantId,
      contactName: created.contactName,
      contactPhone: created.contactPhone,
      companyName: created.companyName,
      city: created.city,
      status: created.status,
      aiAutoReply: created.aiAutoReply,
      aiSummary: created.aiSummary,
      lastContactedAt: created.lastContactedAt,
      createdAt: created.createdAt,
      updatedAt: created.updatedAt,
      source: created.source,
      assignedProfile: created.assignedTo
    };
  }

  async listLeadsCursor(
    tenantId: string,
    options: {
      cursor?: string;
      limit: number;
      status?: LeadStatus;
      sourceCode?: string;
      search?: string;
    }
  ): Promise<LeadListItem[]> {
    const rows = await prisma.lead.findMany({
      where: {
        tenantId,
        ...(options.status ? { status: options.status } : {}),
        ...(options.sourceCode ? { source: { code: options.sourceCode } } : {}),
        ...(options.search
          ? {
              OR: [
                { contactName: { contains: options.search, mode: 'insensitive' } },
                { contactPhone: { contains: options.search } },
                { companyName: { contains: options.search, mode: 'insensitive' } },
                { city: { contains: options.search, mode: 'insensitive' } }
              ]
            }
          : {})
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
        contactName: true,
        contactPhone: true,
        companyName: true,
        city: true,
        status: true,
        aiAutoReply: true,
        aiSummary: true,
        lastContactedAt: true,
        createdAt: true,
        updatedAt: true,
        source: {
          select: {
            code: true,
            label: true
          }
        },
        assignedTo: {
          select: {
            id: true,
            fullName: true,
            avatarUrl: true
          }
        }
      }
    });

    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenantId,
      contactName: row.contactName,
      contactPhone: row.contactPhone,
      companyName: row.companyName,
      city: row.city,
      status: row.status,
      aiAutoReply: row.aiAutoReply,
      aiSummary: row.aiSummary,
      lastContactedAt: row.lastContactedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      source: row.source,
      assignedProfile: row.assignedTo
    }));
  }

  async findLeadByIdScoped(tenantId: string, leadId: string) {
    const lead = await prisma.lead.findFirst({
      where: {
        id: leadId,
        tenantId
      },
      select: {
        id: true,
        tenantId: true,
        contactName: true,
        contactPhone: true,
        companyName: true,
        city: true,
        status: true,
        aiAutoReply: true,
        aiSummary: true,
        lastContactedAt: true,
        createdAt: true,
        updatedAt: true,
        source: {
          select: {
            code: true,
            label: true
          }
        },
        assignedTo: {
          select: {
            id: true,
            fullName: true,
            avatarUrl: true
          }
        },
        conversation: {
          select: {
            id: true,
            unreadCount: true,
            lastMessagePreview: true,
            lastMessageAt: true
          }
        }
      }
    });

    if (!lead) {
      return null;
    }

    return {
      id: lead.id,
      tenantId: lead.tenantId,
      contactName: lead.contactName,
      contactPhone: lead.contactPhone,
      companyName: lead.companyName,
      city: lead.city,
      status: lead.status,
      aiAutoReply: lead.aiAutoReply,
      aiSummary: lead.aiSummary,
      lastContactedAt: lead.lastContactedAt,
      createdAt: lead.createdAt,
      updatedAt: lead.updatedAt,
      source: lead.source,
      assignedProfile: lead.assignedTo,
      conversation: lead.conversation
    };
  }

  async updateLeadScoped(tenantId: string, leadId: string, input: UpdateLeadInput) {
    const existing = await prisma.lead.findFirst({
      where: { id: leadId, tenantId },
      select: { id: true }
    });
    if (!existing) {
      return null;
    }

    const updated = await prisma.lead.update({
      where: { id: leadId },
      data: {
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.aiAutoReply !== undefined ? { aiAutoReply: input.aiAutoReply } : {}),
        ...(input.assignedProfileId !== undefined
          ? { assignedProfileId: input.assignedProfileId }
          : {}),
        ...(input.contactName !== undefined ? { contactName: input.contactName } : {}),
        ...(input.companyName !== undefined ? { companyName: input.companyName } : {}),
        ...(input.city !== undefined ? { city: input.city } : {})
      },
      select: {
        id: true,
        tenantId: true,
        contactName: true,
        contactPhone: true,
        companyName: true,
        city: true,
        status: true,
        aiAutoReply: true,
        aiSummary: true,
        lastContactedAt: true,
        createdAt: true,
        updatedAt: true,
        source: {
          select: {
            code: true,
            label: true
          }
        },
        assignedTo: {
          select: {
            id: true,
            fullName: true,
            avatarUrl: true
          }
        }
      }
    });

    return {
      id: updated.id,
      tenantId: updated.tenantId,
      contactName: updated.contactName,
      contactPhone: updated.contactPhone,
      companyName: updated.companyName,
      city: updated.city,
      status: updated.status,
      aiAutoReply: updated.aiAutoReply,
      aiSummary: updated.aiSummary,
      lastContactedAt: updated.lastContactedAt,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
      source: updated.source,
      assignedProfile: updated.assignedTo
    };
  }

  async findConnectedOAuth(tenantId: string, provider: OAuthProvider) {
    return prisma.oAuthConnection.findUnique({
      where: {
        tenantId_provider: {
          tenantId,
          provider
        }
      }
    });
  }

  async findMetaOAuthByExternalAccountId(externalAccountId: string) {
    return prisma.oAuthConnection.findFirst({
      where: {
        provider: 'META_ADS',
        externalAccountId,
        status: 'CONNECTED'
      }
    });
  }

  async bulkInsertDiscoveredLeads(
    tenantId: string,
    sourceId: number,
    leads: Array<{
      contactName: string;
      contactPhone: string;
      companyName?: string;
      city: string;
    }>
  ): Promise<number> {
    if (leads.length === 0) {
      return 0;
    }
    const result = await prisma.lead.createMany({
      data: leads.map((lead) => ({
        tenantId,
        sourceId,
        contactName: lead.contactName,
        contactPhone: lead.contactPhone,
        companyName: lead.companyName ?? null,
        city: lead.city,
        status: 'NEW'
      })),
      skipDuplicates: true
    });
    return result.count;
  }

  async upsertMetaLead(
    tenantId: string,
    sourceId: number,
    data: {
      contactName: string;
      contactPhone: string;
      companyName?: string | null;
      city?: string | null;
    }
  ) {
    return prisma.lead.upsert({
      where: {
        tenantId_contactPhone: {
          tenantId,
          contactPhone: data.contactPhone
        }
      },
      update: {
        contactName: data.contactName,
        ...(data.companyName ? { companyName: data.companyName } : {}),
        ...(data.city ? { city: data.city } : {})
      },
      create: {
        tenantId,
        sourceId,
        contactName: data.contactName,
        contactPhone: data.contactPhone,
        companyName: data.companyName ?? null,
        city: data.city ?? null,
        status: 'NEW'
      }
    });
  }

  async findLeadsForOutreach(tenantId: string, leadIds: string[]) {
    return prisma.lead.findMany({
      where: {
        tenantId,
        id: { in: leadIds }
      },
      include: {
        source: {
          select: {
            code: true,
            label: true
          }
        },
        conversation: {
          select: {
            id: true,
            _count: {
              select: {
                messages: true
              }
            }
          }
        }
      }
    });
  }

  async resolveOutreachEligibility(tenantId: string): Promise<{
    whatsappConnected: boolean;
    skillEnabled: boolean;
    dailySentCount: number;
    dailyOutreachLimit: number;
  }> {
    const { istDayStartUtc, istDayEndUtc } = getIstDateWindow();

    const [waConnection, skills, botConfig, quota, dailySentCount] = await Promise.all([
      prisma.whatsAppConnection.findUnique({
        where: { tenantId },
        select: { status: true }
      }),
      prisma.tenantSkill.findMany({
        where: {
          tenantId,
          skillKey: { in: ['leadOutreach', 'hotLeads'] }
        },
        select: { skillKey: true, isEnabled: true }
      }),
      prisma.botConfig.findUnique({
        where: { tenantId },
        select: { autoOutreachEnabled: true }
      }),
      prisma.tenantQuota.findUnique({
        where: { tenantId },
        select: { monthlyAiReplyLimit: true }
      }),
      prisma.message.count({
        where: {
          tenantId,
          senderType: 'AI_BOT',
          deliveryStatus: 'OUTREACH_SENT',
          createdAt: { gte: istDayStartUtc, lt: istDayEndUtc }
        }
      })
    ]);

    const whatsappConnected = waConnection?.status === OAuthStatus.CONNECTED;
    const leadOutreachSkill = skills.find((item) => item.skillKey === 'leadOutreach');
    const hotLeadsSkill = skills.find((item) => item.skillKey === 'hotLeads');

    const skillEnabled = leadOutreachSkill
      ? leadOutreachSkill.isEnabled
      : Boolean(
          (hotLeadsSkill ? hotLeadsSkill.isEnabled : true) &&
            (botConfig?.autoOutreachEnabled ?? false)
        );

    const monthlyAiLimit = quota?.monthlyAiReplyLimit ?? 1000;
    const dailyOutreachLimit = Math.max(15, Math.min(100, Math.ceil(monthlyAiLimit / 20)));

    return {
      whatsappConnected,
      skillEnabled,
      dailySentCount,
      dailyOutreachLimit
    };
  }

  async findTenantOutreachContext(tenantId: string) {
    return prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        businessName: true,
        businessCategory: true,
        businessDetails: true,
        city: true,
        state: true,
        owner: {
          select: {
            preferredLanguage: true
          }
        },
        botConfig: {
          select: {
            aiSystemTone: true,
            autoOutreachEnabled: true
          }
        },
        skills: {
          where: {
            skillKey: { in: ['leadOutreach', 'hotLeads', 'autoReply'] }
          },
          select: {
            skillKey: true,
            isEnabled: true,
            customPrompt: true,
            configJson: true
          }
        }
      }
    });
  }

  async recordOutreachMessageAndUpdateLead(params: {
    tenantId: string;
    leadId: string;
    messageText: string;
    externalMessageId: string;
    deliveryStatus?: string;
  }): Promise<void> {
    const now = new Date();
    const preview = params.messageText.slice(0, 160);
    const deliveryStatus = params.deliveryStatus ?? 'OUTREACH_SENT';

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
          messageType: 'TEXT',
          content: params.messageText,
          externalMessageId: params.externalMessageId,
          deliveryStatus
        }
      });

      await tx.lead.update({
        where: { id: params.leadId },
        data: {
          status: 'AI_CHATTING',
          lastContactedAt: now
        }
      });
    });
  }
}

export const leadRepository = new LeadRepository();
