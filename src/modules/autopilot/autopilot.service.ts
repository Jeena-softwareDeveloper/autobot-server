import type PgBoss from 'pg-boss';
import type { Prisma } from '@prisma/client';
import { logger } from '../../config/logger.js';
import { pgPool, prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import { isIstQuietHours, istParts } from '../workflows/istTime.js';
import { ensureWorkflowTablesOnce } from '../workflows/workflow.schema.js';
import { sweepAppLiveUpdates } from './appLiveUpdates.js';
import { collectDetectorDrafts } from './autopilot.detectors.js';
import { postAutopilotCard, setSuggestionStatus } from './autopilot.store.js';
import { buildDailyBriefing } from './briefing.js';

export const AUTOPILOT_QUEUE_NAMES = {
  SWEEP: 'autopilot.sweep'
} as const;

const MAX_NEW_CARDS_PER_SWEEP = 3;
const MAX_LIVE_UPDATE_CARDS_PER_SWEEP = 2;
const SNOOZE_MS = 2 * 60 * 60 * 1000;
const BRIEFING_WINDOW_START_HOUR = 9;
const BRIEFING_WINDOW_END_HOUR = 12;

export type AutopilotAction = 'APPROVE' | 'DISMISS' | 'SNOOZE' | 'DONE';

class AutopilotService {
  private async hasBriefingWorkflow(tenantId: string): Promise<boolean> {
    const row = await prisma.workflow.findFirst({
      where: { tenantId, templateKey: 'common_daily_briefing', status: 'ON' },
      select: { id: true }
    });
    return Boolean(row);
  }

  async runSweepForTenant(tenantId: string, now: Date = new Date()): Promise<{ posted: number }> {
    await ensureWorkflowTablesOnce();
    if (isIstQuietHours(now)) return { posted: 0 };

    let posted = 0;
    const ist = istParts(now);
    if (
      ist.hour >= BRIEFING_WINDOW_START_HOUR &&
      ist.hour < BRIEFING_WINDOW_END_HOUR &&
      !(await this.hasBriefingWorkflow(tenantId))
    ) {
      const briefing = await buildDailyBriefing(tenantId, now);
      const result = await postAutopilotCard(tenantId, {
        kind: 'DAILY_BRIEFING',
        tier: 'INFO',
        title: briefing.title,
        body: briefing.body,
        actions: briefing.actions,
        dedupeKey: `briefing:${ist.dateKey}`
      });
      if (result.created) posted += 1;
    }

    const drafts = await collectDetectorDrafts(tenantId, now);
    const owner = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { ownerProfileId: true } });
    if (!owner) return { posted };

    for (const draft of drafts) {
      if (posted >= MAX_NEW_CARDS_PER_SWEEP) break;
      const exists = await prisma.aiSuggestion.findUnique({
        where: { tenantId_dedupeKey: { tenantId, dedupeKey: draft.dedupeKey } },
        select: { id: true }
      });
      if (exists) continue;

      let pendingActionId: string | null = null;
      if (draft.tier === 'APPROVAL' && draft.approval) {
        const pending = await prisma.pendingAgentAction.create({
          data: {
            tenantId,
            profileId: owner.ownerProfileId,
            appKey: draft.approval.appKey,
            actionKey: draft.approval.actionKey,
            previewType: 'AUTOPILOT_SUGGESTION',
            payloadJson: {
              ...draft.approval.payload,
              summary: draft.approval.summary
            } as Prisma.InputJsonValue
          },
          select: { id: true }
        });
        pendingActionId = pending.id;
      }

      const result = await postAutopilotCard(tenantId, {
        kind: draft.kind,
        tier: draft.tier,
        title: draft.title,
        body: draft.body,
        actions: draft.actions,
        pendingActionId,
        subjectId: draft.subjectId ?? null,
        dedupeKey: draft.dedupeKey
      });
      if (result.created) {
        posted += 1;
      } else if (pendingActionId) {
        await prisma.pendingAgentAction.delete({ where: { id: pendingActionId } }).catch(() => undefined);
      }
    }

    try {
      posted += await sweepAppLiveUpdates(tenantId, now, MAX_LIVE_UPDATE_CARDS_PER_SWEEP);
    } catch (err) {
      logger.warn({ err, tenantId }, 'App live updates sweep failed');
    }
    return { posted };
  }

  async runSweep(now: Date = new Date()): Promise<{ tenants: number; posted: number }> {
    await ensureWorkflowTablesOnce();
    if (isIstQuietHours(now)) return { tenants: 0, posted: 0 };
    const configs = await prisma.botConfig.findMany({
      where: { autopilotEnabled: true, tenant: { onboardingCompleted: true } },
      select: { tenantId: true },
      take: 2000
    });
    let posted = 0;
    for (const { tenantId } of configs) {
      try {
        posted += (await this.runSweepForTenant(tenantId, now)).posted;
      } catch (err) {
        logger.warn({ err, tenantId }, 'Autopilot sweep failed for tenant');
      }
    }
    return { tenants: configs.length, posted };
  }

  async processSweepJobs(jobs: PgBoss.Job<Record<string, unknown>>[]): Promise<void> {
    for (const job of jobs) {
      const result = await this.runSweep();
      logger.info({ jobId: job.id, ...result }, 'Autopilot sweep completed');
    }
  }

  async getFeed(tenantId: string, limit = 20) {
    await ensureWorkflowTablesOnce();
    const now = new Date();
    const rows = await prisma.aiSuggestion.findMany({
      where: {
        tenantId,
        OR: [{ status: 'NEW' }, { status: 'SNOOZED', snoozeUntil: { lte: now } }]
      },
      orderBy: { createdAt: 'desc' },
      take: limit
    });
    return {
      items: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        tier: row.tier,
        title: row.title,
        body: row.body,
        actions: row.actionsJson,
        pendingActionId: row.pendingActionId,
        subjectId: row.subjectId,
        status: row.status === 'SNOOZED' ? 'NEW' : row.status,
        createdAt: row.createdAt.toISOString()
      }))
    };
  }

  async act(tenantId: string, profileId: string, suggestionId: string, action: AutopilotAction) {
    await ensureWorkflowTablesOnce();
    const suggestion = await prisma.aiSuggestion.findFirst({ where: { id: suggestionId, tenantId } });
    if (!suggestion) {
      throw AppError.notFound('Suggestion not found', 'SUGGESTION_NOT_FOUND');
    }

    if (action === 'SNOOZE') {
      await setSuggestionStatus({ tenantId, suggestionId }, 'SNOOZED', {
        snoozeUntil: new Date(Date.now() + SNOOZE_MS)
      });
      return { status: 'SNOOZED' as const };
    }

    if (suggestion.pendingActionId && (action === 'APPROVE' || action === 'DISMISS')) {
      const { agentOrchestrator } = await import('../engine/agentOrchestrator.js');
      const result = await agentOrchestrator.approvePendingAction({
        tenantId,
        profileId,
        pendingActionId: suggestion.pendingActionId,
        decision: action === 'APPROVE' ? 'APPROVE' : 'REJECT'
      });
      return { status: action === 'APPROVE' ? ('EXECUTED' as const) : ('DISMISSED' as const), result };
    }

    const status = action === 'DISMISS' ? 'DISMISSED' : 'DONE';
    await setSuggestionStatus({ tenantId, suggestionId }, status);
    return { status };
  }

  async getSettings(tenantId: string) {
    await ensureWorkflowTablesOnce();
    const result = await pgPool.query<{ autopilotEnabled: boolean }>(
      `SELECT "autopilotEnabled" FROM "BotConfig" WHERE "tenantId" = $1`,
      [tenantId]
    );
    return { autopilotEnabled: result.rows[0]?.autopilotEnabled ?? true };
  }

  async updateSettings(tenantId: string, profileId: string, input: { autopilotEnabled: boolean }) {
    await ensureWorkflowTablesOnce();
    await prisma.botConfig.upsert({
      where: { tenantId },
      update: { autopilotEnabled: input.autopilotEnabled, updatedByProfileId: profileId },
      create: { tenantId, autopilotEnabled: input.autopilotEnabled, updatedByProfileId: profileId }
    });
    return this.getSettings(tenantId);
  }
}

export const autopilotService = new AutopilotService();
