import type PgBoss from 'pg-boss';
import { logger } from '../../config/logger.js';
import { pgPool, prisma } from '../../config/prisma.js';
import { boss } from '../../config/queue.js';
import { generateFollowUpMessage } from '../../integrations/deepseekClient.js';
import { sendTextMessage } from '../../integrations/whatsappClient.js';
import { consumeQuota } from '../admin/quota.service.js';
import { getSkillPlaybookInstructions } from '../engine/skillsRegistry.js';
import {
  extractWhatsAppClientCredentials,
  universalIntegrations
} from '../engine/universalIntegrations.js';
import { knowledgeRepository } from '../tenants/knowledge.repository.js';

export const LEAD_FOLLOW_UP_QUEUE = 'leads.follow_up';

export type FollowUpLeadJob = {
  tenantId: string;
  leadId: string;
  followUpRowId: string;
  stepIndex: number;
  totalSteps: number;
  delayLabel: string;
};

const CADENCE_STEPS: ReadonlyArray<{
  stepIndex: number;
  delayMs: number;
  delayLabel: string;
}> = [
  { stepIndex: 1, delayMs: 2 * 60 * 60 * 1000, delayLabel: '+2 hours' },
  { stepIndex: 2, delayMs: 24 * 60 * 60 * 1000, delayLabel: '+24 hours' },
  { stepIndex: 3, delayMs: 3 * 24 * 60 * 60 * 1000, delayLabel: '+3 days' },
  { stepIndex: 4, delayMs: 7 * 24 * 60 * 60 * 1000, delayLabel: '+7 days' }
];

const STOP_CADENCE_STATUSES = new Set([
  'WON',
  'CONVERTED',
  'LOST',
  'QUALIFIED',
  'HOT'
]);

let ensureLeadPipelinePromise: Promise<void> | null = null;

export async function ensureLeadPipelineTablesOnce(): Promise<void> {
  if (!ensureLeadPipelinePromise) {
    ensureLeadPipelinePromise = (async () => {
      for (const val of ['QUALIFIED', 'FOLLOW_UP', 'WON']) {
        await pgPool
          .query(`ALTER TYPE "LeadStatus" ADD VALUE IF NOT EXISTS '${val}'`)
          .catch((err) => {
            logger.warn({ err, val }, 'Could not append LeadStatus enum value');
          });
      }

      await pgPool.query(`
        ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "campaignId" TEXT;
        ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "metadataJson" JSONB;
        ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "lastOutcome" TEXT;
        ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "nextFollowUpAt" TIMESTAMP(3);
        ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "dealAmountPaise" BIGINT;
        ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "closedAt" TIMESTAMP(3);
        CREATE INDEX IF NOT EXISTS "Lead_tenantId_nextFollowUpAt_idx" ON "Lead"("tenantId", "nextFollowUpAt");

        CREATE TABLE IF NOT EXISTS "LeadActivity" (
          "id" UUID NOT NULL DEFAULT gen_random_uuid(),
          "tenantId" UUID NOT NULL,
          "leadId" UUID NOT NULL,
          "profileId" UUID,
          "activityType" TEXT NOT NULL,
          "outcome" TEXT,
          "notes" TEXT,
          "dealAmountPaise" BIGINT,
          "nextFollowUpAt" TIMESTAMP(3),
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "LeadActivity_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "LeadActivity_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
          CONSTRAINT "LeadActivity_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE INDEX IF NOT EXISTS "LeadActivity_tenantId_leadId_createdAt_idx" ON "LeadActivity"("tenantId", "leadId", "createdAt" DESC);

        CREATE TABLE IF NOT EXISTS "LeadFollowUpJob" (
          "id" UUID NOT NULL DEFAULT gen_random_uuid(),
          "tenantId" UUID NOT NULL,
          "leadId" UUID NOT NULL,
          "bossJobId" TEXT,
          "stepIndex" INTEGER NOT NULL,
          "delayLabel" TEXT NOT NULL,
          "scheduledFor" TIMESTAMP(3) NOT NULL,
          "status" TEXT NOT NULL DEFAULT 'SCHEDULED',
          "cancelReason" TEXT,
          "resolvedAt" TIMESTAMP(3),
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "LeadFollowUpJob_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "LeadFollowUpJob_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
          CONSTRAINT "LeadFollowUpJob_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE INDEX IF NOT EXISTS "LeadFollowUpJob_tenantId_leadId_status_idx" ON "LeadFollowUpJob"("tenantId", "leadId", "status");
        CREATE INDEX IF NOT EXISTS "LeadFollowUpJob_bossJobId_idx" ON "LeadFollowUpJob"("bossJobId");
      `);
    })().catch((err) => {
      ensureLeadPipelinePromise = null;
      throw err;
    });
  }
  return ensureLeadPipelinePromise;
}

class LeadFollowUpService {
  async cancelFollowUpsForLead(
    tenantId: string,
    leadId: string,
    reason: string
  ): Promise<number> {
    await ensureLeadPipelineTablesOnce();

    const pending = await prisma.leadFollowUpJob.findMany({
      where: {
        tenantId,
        leadId,
        status: 'SCHEDULED'
      },
      select: {
        id: true,
        bossJobId: true
      }
    });

    if (pending.length === 0) {
      return 0;
    }

    const bossJobIds = pending
      .map((item) => item.bossJobId)
      .filter((id): id is string => Boolean(id));

    if (bossJobIds.length > 0) {
      try {
        await boss.cancel(LEAD_FOLLOW_UP_QUEUE, bossJobIds);
      } catch {
        for (const jobId of bossJobIds) {
          await boss.cancel(LEAD_FOLLOW_UP_QUEUE, jobId).catch(() => {});
        }
      }
    }

    const now = new Date();
    await prisma.$transaction([
      prisma.leadFollowUpJob.updateMany({
        where: {
          tenantId,
          leadId,
          status: 'SCHEDULED'
        },
        data: {
          status: 'CANCELLED',
          cancelReason: reason,
          resolvedAt: now
        }
      }),
      prisma.lead.updateMany({
        where: {
          id: leadId,
          tenantId
        },
        data: {
          nextFollowUpAt: null
        }
      })
    ]);

    logger.info(
      { tenantId, leadId, cancelledCount: pending.length, reason },
      'Cancelled pending lead follow-up jobs'
    );
    return pending.length;
  }

  async scheduleFollowUpCadence(
    tenantId: string,
    leadId: string,
    options?: {
      startAt?: Date;
      reason?: string;
    }
  ): Promise<{ scheduledCount: number; firstScheduledAt: Date | null }> {
    await ensureLeadPipelineTablesOnce();

    const lead = await prisma.lead.findFirst({
      where: { id: leadId, tenantId },
      select: {
        id: true,
        status: true,
        aiAutoReply: true
      }
    });

    if (!lead || !lead.aiAutoReply || STOP_CADENCE_STATUSES.has(lead.status)) {
      return { scheduledCount: 0, firstScheduledAt: null };
    }

    await this.cancelFollowUpsForLead(
      tenantId,
      leadId,
      options?.reason ?? 'RE_SCHEDULED'
    );

    const nowMs = Date.now();
    const customStartMs =
      options?.startAt && options.startAt.getTime() > nowMs + 60_000
        ? options.startAt.getTime()
        : null;

    const plannedSteps = CADENCE_STEPS.map((step, index) => {
      let scheduledMs: number;
      if (customStartMs) {
        if (index === 0) {
          scheduledMs = customStartMs;
        } else {
          scheduledMs = customStartMs + (step.delayMs - CADENCE_STEPS[0]!.delayMs);
        }
      } else {
        scheduledMs = nowMs + step.delayMs;
      }
      return {
        stepIndex: step.stepIndex,
        delayLabel: index === 0 && customStartMs ? 'Scheduled callback' : step.delayLabel,
        scheduledFor: new Date(scheduledMs)
      };
    });

    let scheduledCount = 0;
    for (const step of plannedSteps) {
      const created = await prisma.leadFollowUpJob.create({
        data: {
          tenantId,
          leadId,
          stepIndex: step.stepIndex,
          delayLabel: step.delayLabel,
          scheduledFor: step.scheduledFor,
          status: 'SCHEDULED'
        },
        select: { id: true }
      });

      const bossJobId = await boss.send(
        LEAD_FOLLOW_UP_QUEUE,
        {
          tenantId,
          leadId,
          followUpRowId: created.id,
          stepIndex: step.stepIndex,
          totalSteps: plannedSteps.length,
          delayLabel: step.delayLabel
        } satisfies FollowUpLeadJob,
        {
          startAfter: step.scheduledFor,
          retryLimit: 2,
          retryDelay: 60,
          expireInMinutes: 120
        }
      );

      if (bossJobId) {
        await prisma.leadFollowUpJob.update({
          where: { id: created.id },
          data: { bossJobId }
        });
      }
      scheduledCount += 1;
    }

    const firstScheduledAt = plannedSteps[0]?.scheduledFor ?? null;
    if (firstScheduledAt) {
      await prisma.lead.update({
        where: { id: leadId },
        data: { nextFollowUpAt: firstScheduledAt }
      });
    }

    logger.info(
      { tenantId, leadId, scheduledCount, firstScheduledAt },
      'Scheduled multi-step WhatsApp follow-up cadence'
    );
    return { scheduledCount, firstScheduledAt };
  }

  async processFollowUpJobs(jobs: PgBoss.Job<FollowUpLeadJob>[]): Promise<void> {
    await ensureLeadPipelineTablesOnce();

    for (const job of jobs) {
      const { tenantId, leadId, followUpRowId, stepIndex, totalSteps, delayLabel } =
        job.data;

      const followUpRow = await prisma.leadFollowUpJob.findUnique({
        where: { id: followUpRowId }
      });

      if (!followUpRow || followUpRow.status !== 'SCHEDULED') {
        continue;
      }

      const [lead, tenantContext, rawWaCreds, recentInbound] = await Promise.all([
        prisma.lead.findFirst({
          where: { id: leadId, tenantId },
          include: {
            source: { select: { code: true, label: true } },
            conversation: {
              select: {
                id: true,
                messages: {
                  orderBy: { createdAt: 'desc' },
                  take: 8,
                  select: {
                    senderType: true,
                    content: true,
                    createdAt: true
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
            owner: { select: { preferredLanguage: true } },
            botConfig: {
              select: {
                aiSystemTone: true,
                aiCloserEnabled: true
              }
            },
            skills: {
              where: {
                skillKey: { in: ['leadOutreach', 'hotLeads', 'autoReply'] }
              },
              select: {
                skillKey: true,
                customPrompt: true
              }
            }
          }
        }),
        universalIntegrations.getTenantCredentials(tenantId, 'whatsapp'),
        prisma.message.findFirst({
          where: {
            tenantId,
            conversation: { leadId },
            senderType: 'LEAD',
            createdAt: { gt: followUpRow.createdAt }
          },
          select: { id: true }
        })
      ]);

      if (!lead || !tenantContext) {
        await this.cancelFollowUpsForLead(tenantId, leadId, 'LEAD_OR_TENANT_MISSING');
        continue;
      }

      if (!lead.aiAutoReply || STOP_CADENCE_STATUSES.has(lead.status)) {
        await this.cancelFollowUpsForLead(
          tenantId,
          leadId,
          `LEAD_STAGE_${lead.status}`
        );
        continue;
      }

      if (recentInbound) {
        await this.cancelFollowUpsForLead(
          tenantId,
          leadId,
          'CUSTOMER_REPLIED_WHATSAPP'
        );
        continue;
      }

      const waCreds = extractWhatsAppClientCredentials(rawWaCreds);
      if (!waCreds) {
        await prisma.leadFollowUpJob.update({
          where: { id: followUpRowId },
          data: {
            status: 'SKIPPED',
            cancelReason: 'WHATSAPP_NOT_CONNECTED',
            resolvedAt: new Date()
          }
        });
        continue;
      }

      const quota = await consumeQuota(tenantId, 'aiRepliesUsed');
      if (!quota.allowed) {
        await prisma.leadFollowUpJob.update({
          where: { id: followUpRowId },
          data: {
            status: 'SKIPPED',
            cancelReason: 'AI_QUOTA_EXCEEDED',
            resolvedAt: new Date()
          }
        });
        continue;
      }

      let knowledgeContext: string[] = [];
      try {
        const docs = await prisma.knowledgeDocument.findMany({
          where: { tenantId, status: 'READY' },
          orderBy: { updatedAt: 'desc' },
          take: 2,
          select: { title: true, rawContent: true }
        });
        knowledgeContext = docs.map(
          (doc) => `${doc.title}: ${doc.rawContent.slice(0, 900)}`
        );
      } catch {
        // fallback to vector repo unused
        void knowledgeRepository;
      }

      const followUpSkill =
        tenantContext.skills.find((s) => s.skillKey === 'leadOutreach') ??
        tenantContext.skills.find((s) => s.skillKey === 'autoReply');

      const playbooks = getSkillPlaybookInstructions({
        requiredKeys: ['sales-automator', 'automate-whatsapp'],
        industry: tenantContext.businessCategory,
        businessDetails: tenantContext.businessDetails,
        userMessage: `${lead.aiSummary ?? ''} follow-up ${delayLabel}`
      });

      const recentMessages = (lead.conversation?.messages ?? [])
        .slice()
        .reverse()
        .map((m) => ({ senderType: m.senderType, content: m.content }));

      const generated = await generateFollowUpMessage({
        tenantId,
        businessName: tenantContext.businessName,
        businessCategory: tenantContext.businessCategory,
        businessDetails: tenantContext.businessDetails,
        preferredLanguage: tenantContext.owner.preferredLanguage ?? 'auto',
        aiSystemTone: tenantContext.botConfig?.aiSystemTone ?? 'auto_match',
        skillCustomPrompt: followUpSkill?.customPrompt,
        leadName: lead.contactName,
        leadNotes: lead.aiSummary,
        leadSource: lead.source.label,
        stepIndex,
        totalSteps,
        delayLabel,
        recentMessages,
        knowledgeContext,
        playbooks
      });

      const sent = await sendTextMessage(
        waCreds,
        lead.contactPhone,
        generated.messageText
      );

      const now = new Date();
      await prisma.$transaction(async (tx) => {
        const conversation = await tx.conversation.upsert({
          where: { leadId: lead.id },
          update: {
            lastMessagePreview: generated.messageText.slice(0, 160),
            lastMessageAt: now
          },
          create: {
            tenantId,
            leadId: lead.id,
            unreadCount: 0,
            lastMessagePreview: generated.messageText.slice(0, 160),
            lastMessageAt: now
          }
        });

        await tx.message.create({
          data: {
            tenantId,
            conversationId: conversation.id,
            senderType: 'AI_BOT',
            messageType: 'TEXT',
            content: generated.messageText,
            externalMessageId: sent.externalMessageId,
            deliveryStatus: 'FOLLOW_UP_SENT'
          }
        });

        await tx.leadFollowUpJob.update({
          where: { id: followUpRowId },
          data: {
            status: 'SENT',
            resolvedAt: now
          }
        });

        const nextRemaining = await tx.leadFollowUpJob.findFirst({
          where: {
            tenantId,
            leadId: lead.id,
            status: 'SCHEDULED'
          },
          orderBy: { stepIndex: 'asc' },
          select: { scheduledFor: true }
        });

        const nextStatus =
          lead.status === 'NEW' || lead.status === 'AI_CHATTING'
            ? 'FOLLOW_UP'
            : lead.status;

        await tx.lead.update({
          where: { id: lead.id },
          data: {
            status: nextStatus,
            lastContactedAt: now,
            nextFollowUpAt: nextRemaining?.scheduledFor ?? null
          }
        });

        await tx.leadActivity.create({
          data: {
            tenantId,
            leadId: lead.id,
            activityType: 'FOLLOW_UP_SENT',
            notes: `Auto follow-up #${stepIndex} (${delayLabel}): ${generated.messageText.slice(0, 220)}`
          }
        });
      });

      logger.info(
        {
          jobId: job.id,
          tenantId,
          leadId: lead.id,
          stepIndex,
          delayLabel
        },
        'Sent scheduled WhatsApp follow-up message'
      );
    }
  }
}

export const leadFollowUpService = new LeadFollowUpService();
