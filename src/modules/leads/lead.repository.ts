import { type LeadStatus, OAuthStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { decryptSecret } from '../../utils/crypto.js';
import { getIstDateWindow } from '../recovery/recovery.repository.js';
import type { CreateLeadInput, UpdateLeadInput } from './lead.validation.js';
import { ensureLeadPipelineTablesOnce } from './leadFollowUp.service.js';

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
  campaignId: true,
  metadataJson: true,
  status: true,
  aiAutoReply: true,
  aiSummary: true,
  lastOutcome: true,
  nextFollowUpAt: true,
  dealAmountPaise: true,
  closedAt: true,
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
} as const;

export interface LeadActivityItem {
  id: string;
  activityType: string;
  outcome: string | null;
  notes: string | null;
  dealAmountPaise: string | null;
  nextFollowUpAt: Date | null;
  createdAt: Date;
}

export interface LeadListItem {
  id: string;
  tenantId: string;
  contactName: string;
  contactPhone: string;
  companyName: string | null;
  city: string | null;
  campaignId: string | null;
  metadataJson: unknown;
  status: LeadStatus;
  aiAutoReply: boolean;
  aiSummary: string | null;
  lastOutcome: string | null;
  nextFollowUpAt: Date | null;
  dealAmountPaise: string | null;
  closedAt: Date | null;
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
  conversation: {
    id: string;
    unreadCount: number;
    lastMessagePreview: string | null;
    lastMessageAt: Date | null;
  } | null;
}

type SelectedLeadRow = Prisma.LeadGetPayload<{ select: typeof LEAD_LIST_SELECT }>;

function mapLeadRow(row: SelectedLeadRow): LeadListItem {
  return {
    id: row.id,
    tenantId: row.tenantId,
    contactName: row.contactName,
    contactPhone: row.contactPhone,
    companyName: row.companyName,
    city: row.city,
    campaignId: row.campaignId,
    metadataJson: row.metadataJson ?? null,
    status: row.status,
    aiAutoReply: row.aiAutoReply,
    aiSummary: row.aiSummary,
    lastOutcome: row.lastOutcome,
    nextFollowUpAt: row.nextFollowUpAt,
    dealAmountPaise: row.dealAmountPaise !== null ? row.dealAmountPaise.toString() : null,
    closedAt: row.closedAt,
    lastContactedAt: row.lastContactedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    source: row.source,
    assignedProfile: row.assignedTo,
    conversation: row.conversation
  };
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
    await ensureLeadPipelineTablesOnce();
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

    return mapLeadRow(row);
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

    return inserted.map(mapLeadRow);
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
          lead: mapLeadRow(updated)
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
      lead: mapLeadRow(created)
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
    await ensureLeadPipelineTablesOnce();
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
      select: LEAD_LIST_SELECT
    });

    return mapLeadRow(created);
  }

  async listLeadsCursor(
    tenantId: string,
    options: {
      cursor?: string;
      limit: number;
      status?: LeadStatus;
      hasPendingFollowUp?: boolean;
      closedToday?: boolean;
      sourceCode?: string;
      search?: string;
    }
  ): Promise<LeadListItem[]> {
    await ensureLeadPipelineTablesOnce();
    const { istDayStartUtc, istDayEndUtc } = getIstDateWindow();

    let statusFilterClause: Prisma.LeadWhereInput = {};
    if (options.status === 'QUALIFIED' || options.status === 'HOT') {
      statusFilterClause = { status: { in: ['QUALIFIED', 'HOT'] } };
    } else if (options.status === 'WON' || options.status === 'CONVERTED') {
      statusFilterClause = { status: { in: ['WON', 'CONVERTED'] } };
    } else if (options.status) {
      statusFilterClause = { status: options.status };
    }

    const rows = await prisma.lead.findMany({
      where: {
        tenantId,
        ...statusFilterClause,
        ...(options.hasPendingFollowUp
          ? {
              OR: [{ status: 'FOLLOW_UP' }, { nextFollowUpAt: { not: null } }]
            }
          : {}),
        ...(options.closedToday
          ? {
              status: { in: ['WON', 'CONVERTED'] },
              closedAt: { gte: istDayStartUtc, lt: istDayEndUtc }
            }
          : {}),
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
      select: LEAD_LIST_SELECT
    });

    return rows.map(mapLeadRow);
  }

  async findLeadByIdScoped(tenantId: string, leadId: string) {
    await ensureLeadPipelineTablesOnce();
    const lead = await prisma.lead.findFirst({
      where: {
        id: leadId,
        tenantId
      },
      select: {
        ...LEAD_LIST_SELECT,
        activities: {
          orderBy: { createdAt: 'desc' },
          take: 25,
          select: {
            id: true,
            activityType: true,
            outcome: true,
            notes: true,
            dealAmountPaise: true,
            nextFollowUpAt: true,
            createdAt: true
          }
        },
        _count: {
          select: {
            followUpJobs: {
              where: { status: 'SCHEDULED' }
            }
          }
        }
      }
    });

    if (!lead) {
      return null;
    }

    return {
      ...mapLeadRow(lead),
      pendingFollowUpsCount: lead._count.followUpJobs,
      activities: lead.activities.map((a) => ({
        id: a.id,
        activityType: a.activityType,
        outcome: a.outcome,
        notes: a.notes,
        dealAmountPaise: a.dealAmountPaise !== null ? a.dealAmountPaise.toString() : null,
        nextFollowUpAt: a.nextFollowUpAt,
        createdAt: a.createdAt
      }))
    };
  }

  async updateLeadScoped(tenantId: string, leadId: string, input: UpdateLeadInput) {
    await ensureLeadPipelineTablesOnce();
    const existing = await prisma.lead.findFirst({
      where: { id: leadId, tenantId },
      select: { id: true, status: true, closedAt: true }
    });
    if (!existing) {
      return null;
    }

    const isWinningStatus = input.status === 'WON' || input.status === 'CONVERTED';
    const wasAlreadyWon = existing.status === 'WON' || existing.status === 'CONVERTED';
    const isLostStatus = input.status === 'LOST';

    const updated = await prisma.lead.update({
      where: { id: leadId },
      data: {
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(isWinningStatus && (!wasAlreadyWon || !existing.closedAt)
          ? { closedAt: new Date(), nextFollowUpAt: null }
          : {}),
        ...(isLostStatus ? { nextFollowUpAt: null } : {}),
        ...(input.aiAutoReply !== undefined ? { aiAutoReply: input.aiAutoReply } : {}),
        ...(input.assignedProfileId !== undefined
          ? { assignedProfileId: input.assignedProfileId }
          : {}),
        ...(input.contactName !== undefined ? { contactName: input.contactName } : {}),
        ...(input.companyName !== undefined ? { companyName: input.companyName } : {}),
        ...(input.city !== undefined ? { city: input.city } : {})
      },
      select: LEAD_LIST_SELECT
    });

    return mapLeadRow(updated);
  }

  async logCallActivityScoped(params: {
    tenantId: string;
    leadId: string;
    profileId: string;
    outcome:
      | 'ANSWERED_INTERESTED'
      | 'CALL_BACK_LATER'
      | 'NO_ANSWER'
      | 'CLOSED_WON'
      | 'CLOSED_LOST';
    nextStatus: LeadStatus;
    notes?: string;
    nextFollowUpAt?: Date | null;
    dealAmountPaise?: bigint | null;
  }) {
    await ensureLeadPipelineTablesOnce();
    const existing = await prisma.lead.findFirst({
      where: { id: params.leadId, tenantId: params.tenantId },
      select: { id: true, status: true, closedAt: true, dealAmountPaise: true }
    });
    if (!existing) {
      return null;
    }
    const wasAlreadyWon = existing.status === 'WON' || existing.status === 'CONVERTED';

    const now = new Date();
    const isWon = params.outcome === 'CLOSED_WON';
    const isLost = params.outcome === 'CLOSED_LOST';
    const isQualified = params.outcome === 'ANSWERED_INTERESTED';

    await prisma.$transaction(async (tx) => {
      await tx.leadActivity.create({
        data: {
          tenantId: params.tenantId,
          leadId: params.leadId,
          profileId: params.profileId,
          activityType: 'CALL_LOG',
          outcome: params.outcome,
          notes: params.notes ?? null,
          dealAmountPaise: params.dealAmountPaise ?? null,
          nextFollowUpAt: params.nextFollowUpAt ?? null
        }
      });

      await tx.lead.update({
        where: { id: params.leadId },
        data: {
          status: params.nextStatus,
          lastOutcome: params.outcome,
          lastContactedAt: now,
          ...(params.nextFollowUpAt !== undefined
            ? { nextFollowUpAt: params.nextFollowUpAt }
            : {}),
          ...(isWon || isLost || isQualified ? { nextFollowUpAt: null } : {}),
          ...(isWon
            ? {
                closedAt: wasAlreadyWon ? (existing.closedAt ?? now) : now,
                ...(params.dealAmountPaise !== undefined && params.dealAmountPaise !== null
                  ? { dealAmountPaise: params.dealAmountPaise }
                  : {})
              }
            : {}),
          ...(isLost ? { closedAt: existing.closedAt ?? now } : {})
        }
      });
    });

    return this.findLeadByIdScoped(params.tenantId, params.leadId);
  }

  async findMetaOAuthByExternalAccountId(externalAccountId: string) {
    const directOAuth = await prisma.oAuthConnection.findFirst({
      where: {
        provider: 'META_ADS',
        externalAccountId,
        status: 'CONNECTED'
      }
    });
    if (directOAuth) {
      return directOAuth;
    }

    const metaIntegrations = await prisma.tenantIntegration.findMany({
      where: {
        appKey: { in: ['meta_ads', 'facebook_pages', 'facebook-leads'] },
        status: 'CONNECTED'
      },
      select: {
        id: true,
        tenantId: true,
        externalAccountId: true,
        accessTokenEncrypted: true,
        metadataJson: true
      }
    });

    const matched = metaIntegrations.find((row) => {
      if (row.externalAccountId === externalAccountId) {
        return true;
      }
      if (row.metadataJson && typeof row.metadataJson === 'object' && !Array.isArray(row.metadataJson)) {
        const meta = row.metadataJson as Record<string, unknown>;
        if (meta['pageId'] === externalAccountId || meta['page_id'] === externalAccountId) {
          return true;
        }
        if (Array.isArray(meta['pages'])) {
          return meta['pages'].some(
            (p) =>
              p &&
              typeof p === 'object' &&
              (p as Record<string, unknown>)['id'] === externalAccountId
          );
        }
      }
      return false;
    });

    if (matched) {
      return {
        id: matched.id,
        tenantId: matched.tenantId
      };
    }

    // Fallback for previously-connected Meta Ads tenants whose stored metadata omitted page IDs:
    for (const row of metaIntegrations) {
      if (!row.accessTokenEncrypted) continue;
      try {
        const token = decryptSecret(row.accessTokenEncrypted);
        const res = await fetch(
          `https://graph.facebook.com/v21.0/me/accounts?fields=id,name&limit=25`,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(5000)
          }
        );
        if (!res.ok) continue;
        const json = (await res.json().catch(() => ({}))) as {
          data?: Array<{ id?: string; name?: string }>;
        };
        const pages = (json.data ?? [])
          .filter((p): p is { id: string; name?: string } => Boolean(p.id))
          .map((p) => ({ id: p.id, name: p.name ?? p.id }));

        if (pages.some((p) => p.id === externalAccountId)) {
          const existingMeta =
            row.metadataJson && typeof row.metadataJson === 'object' && !Array.isArray(row.metadataJson)
              ? (row.metadataJson as Record<string, unknown>)
              : {};
          await prisma.tenantIntegration
            .update({
              where: { id: row.id },
              data: {
                metadataJson: {
                  ...existingMeta,
                  pageId: externalAccountId,
                  pages
                } as Prisma.InputJsonValue
              }
            })
            .catch(() => {});
          return {
            id: row.id,
            tenantId: row.tenantId
          };
        }
      } catch {
        // ignore Graph API timeout/auth mismatch during tenant scan
      }
    }

    return null;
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
      campaignId?: string | null;
      metadataJson?: Prisma.InputJsonValue;
      aiSummary?: string | null;
    }
  ) {
    await ensureLeadPipelineTablesOnce();
    const existing = await prisma.lead.findUnique({
      where: {
        tenantId_contactPhone: {
          tenantId,
          contactPhone: data.contactPhone
        }
      },
      select: { id: true }
    });

    const lead = await prisma.lead.upsert({
      where: {
        tenantId_contactPhone: {
          tenantId,
          contactPhone: data.contactPhone
        }
      },
      update: {
        contactName: data.contactName,
        ...(data.companyName ? { companyName: data.companyName } : {}),
        ...(data.city ? { city: data.city } : {}),
        ...(data.campaignId ? { campaignId: data.campaignId } : {}),
        ...(data.metadataJson ? { metadataJson: data.metadataJson } : {}),
        ...(data.aiSummary ? { aiSummary: data.aiSummary } : {})
      },
      create: {
        tenantId,
        sourceId,
        contactName: data.contactName,
        contactPhone: data.contactPhone,
        companyName: data.companyName ?? null,
        city: data.city ?? null,
        campaignId: data.campaignId ?? null,
        metadataJson: data.metadataJson ?? Prisma.JsonNull,
        aiSummary: data.aiSummary ?? null,
        status: 'NEW',
        aiAutoReply: true
      }
    });

    await prisma.leadActivity.create({
      data: {
        tenantId,
        leadId: lead.id,
        activityType: 'META_AD_LEAD',
        notes: data.campaignId
          ? `Meta Lead Form submitted (Campaign: ${data.campaignId})`
          : 'Meta Lead Form submitted'
      }
    });

    return {
      lead,
      isNew: !existing
    };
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
