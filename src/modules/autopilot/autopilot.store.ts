import type { Prisma } from '@prisma/client';
import { logger } from '../../config/logger.js';
import { pgPool, prisma } from '../../config/prisma.js';
import { chatClock, istChatDayStart } from '../jeenu/chatDay.js';
import { ensureWorkflowTablesOnce } from '../workflows/workflow.schema.js';
import type { AutonomyTier } from './autonomyPolicy.js';

export type AutopilotActionType =
  | 'APPROVE'
  | 'DISMISS'
  | 'SNOOZE'
  | 'CALL'
  | 'OPEN_LEAD'
  | 'OPEN_SCREEN'
  | 'CHAT';

export interface AutopilotCardAction {
  id: string;
  label: string;
  type: AutopilotActionType;
  phone?: string;
  leadId?: string;
  screen?: string;
  prompt?: string;
}

export interface AutopilotCardDraft {
  kind: string;
  tier: AutonomyTier;
  title: string;
  body: string;
  actions?: AutopilotCardAction[];
  pendingActionId?: string | null;
  subjectId?: string | null;
  dedupeKey: string;
}

export type AiSuggestionStatus = 'NEW' | 'APPROVED' | 'DISMISSED' | 'SNOOZED' | 'DONE' | 'EXECUTED';

export const AUTOPILOT_WIDGET_TYPE = 'AUTOPILOT_CARD';

export function defaultActionsForTier(tier: AutonomyTier): AutopilotCardAction[] {
  if (tier === 'APPROVAL') {
    return [
      { id: 'approve', label: 'Approve', type: 'APPROVE' },
      { id: 'dismiss', label: 'Not now', type: 'DISMISS' }
    ];
  }
  return [{ id: 'dismiss', label: 'Got it', type: 'DISMISS' }];
}

async function resolveOwnerSession(tenantId: string): Promise<{ sessionId: string; profileId: string } | null> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { ownerProfileId: true }
  });
  if (!tenant) return null;

  // Cards land in today's open session so the 9 AM briefing shows in the fresh morning chat.
  const now = chatClock.now();
  const latest = await prisma.jeenuChatSession.findFirst({
    where: {
      tenantId,
      profileId: tenant.ownerProfileId,
      archivedAt: null,
      updatedAt: { gte: istChatDayStart(now) }
    },
    orderBy: { updatedAt: 'desc' },
    select: { id: true }
  });
  if (latest) {
    return { sessionId: latest.id, profileId: tenant.ownerProfileId };
  }

  const created = await prisma.jeenuChatSession.create({
    data: {
      tenantId,
      profileId: tenant.ownerProfileId,
      title: 'Jeenu Autopilot',
      createdAt: now,
      updatedAt: now
    },
    select: { id: true }
  });
  return { sessionId: created.id, profileId: tenant.ownerProfileId };
}

/**
 * Stores the suggestion once per dedupe key and drops it into the owner's Jeenu chat
 * as an AUTOPILOT_CARD widget. Returns created=false when the key already exists.
 */
export async function postAutopilotCard(
  tenantId: string,
  draft: AutopilotCardDraft
): Promise<{ id: string | null; created: boolean }> {
  await ensureWorkflowTablesOnce();
  const actions = draft.actions?.length ? draft.actions : defaultActionsForTier(draft.tier);

  const inserted = await pgPool.query<{ id: string }>(
    `INSERT INTO "AiSuggestion"
       ("tenantId", "kind", "tier", "title", "body", "actionsJson", "pendingActionId", "subjectId", "dedupeKey")
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
     ON CONFLICT ("tenantId", "dedupeKey") DO NOTHING
     RETURNING "id"`,
    [
      tenantId,
      draft.kind,
      draft.tier,
      draft.title.slice(0, 200),
      draft.body.slice(0, 2000),
      JSON.stringify(actions),
      draft.pendingActionId ?? null,
      draft.subjectId ?? null,
      draft.dedupeKey
    ]
  );

  const suggestionId = inserted.rows[0]?.id;
  if (!suggestionId) {
    return { id: null, created: false };
  }

  try {
    const session = await resolveOwnerSession(tenantId);
    if (session) {
      const widget = {
        type: AUTOPILOT_WIDGET_TYPE,
        data: {
          suggestionId,
          kind: draft.kind,
          tier: draft.tier,
          title: draft.title,
          body: draft.body,
          actions,
          pendingActionId: draft.pendingActionId ?? null,
          status: 'NEW'
        }
      };
      const message = await prisma.jeenuChatMessage.create({
        data: {
          sessionId: session.sessionId,
          tenantId,
          profileId: session.profileId,
          role: 'assistant',
          text: `${draft.title}\n${draft.body}`,
          intent: 'AUTOPILOT',
          uiWidgetJson: widget as unknown as Prisma.InputJsonValue
        },
        select: { id: true }
      });
      await Promise.all([
        prisma.aiSuggestion.update({
          where: { id: suggestionId },
          data: { chatMessageId: message.id }
        }),
        prisma.jeenuChatSession.update({
          where: { id: session.sessionId },
          data: { updatedAt: new Date() }
        })
      ]);
    }
  } catch (err) {
    logger.warn({ err, tenantId, kind: draft.kind }, 'Autopilot card stored but chat delivery failed');
  }

  return { id: suggestionId, created: true };
}

export const APP_LIVE_UPDATE_KIND = 'APP_LIVE_UPDATE';

/**
 * Drops a connected app's live dashboard into the owner's chat as a GENERATIVE_UI card.
 * The feed row only exists so the app notices a new card; an app keeps at most one open row.
 */
export async function postAppLiveUpdateCard(
  tenantId: string,
  input: {
    appKey: string;
    title: string;
    text: string;
    generativeUi: Record<string, unknown>;
    dedupeKey: string;
  }
): Promise<{ id: string | null; created: boolean }> {
  await ensureWorkflowTablesOnce();
  await prisma.aiSuggestion.updateMany({
    where: { tenantId, kind: APP_LIVE_UPDATE_KIND, subjectId: input.appKey, status: 'NEW' },
    data: { status: 'DONE', resolvedAt: new Date() }
  });

  const inserted = await pgPool.query<{ id: string }>(
    `INSERT INTO "AiSuggestion" ("tenantId", "kind", "tier", "title", "body", "subjectId", "dedupeKey")
     VALUES ($1, $2, 'INFO', $3, $4, $5, $6)
     ON CONFLICT ("tenantId", "dedupeKey") DO NOTHING
     RETURNING "id"`,
    [
      tenantId,
      APP_LIVE_UPDATE_KIND,
      input.title.slice(0, 200),
      input.text.slice(0, 2000),
      input.appKey,
      input.dedupeKey
    ]
  );
  const suggestionId = inserted.rows[0]?.id;
  if (!suggestionId) {
    return { id: null, created: false };
  }

  try {
    const session = await resolveOwnerSession(tenantId);
    if (session) {
      const widget = { type: 'GENERATIVE_UI', data: { ...input.generativeUi, suggestionId } };
      const message = await prisma.jeenuChatMessage.create({
        data: {
          sessionId: session.sessionId,
          tenantId,
          profileId: session.profileId,
          role: 'assistant',
          text: input.text,
          intent: 'AUTOPILOT',
          uiWidgetJson: widget as unknown as Prisma.InputJsonValue
        },
        select: { id: true }
      });
      await Promise.all([
        prisma.aiSuggestion.update({ where: { id: suggestionId }, data: { chatMessageId: message.id } }),
        prisma.jeenuChatSession.update({ where: { id: session.sessionId }, data: { updatedAt: new Date() } })
      ]);
    }
  } catch (err) {
    logger.warn({ err, tenantId, appKey: input.appKey }, 'App live update stored but chat delivery failed');
  }

  return { id: suggestionId, created: true };
}

/** Keeps the feed row and its chat widget in sync after the owner acts on a card. */
export async function setSuggestionStatus(
  where: { tenantId: string; suggestionId?: string; pendingActionId?: string },
  status: AiSuggestionStatus,
  extra?: { snoozeUntil?: Date | null }
): Promise<void> {
  await ensureWorkflowTablesOnce();
  const rows = await prisma.aiSuggestion.findMany({
    where: {
      tenantId: where.tenantId,
      ...(where.suggestionId ? { id: where.suggestionId } : {}),
      ...(where.pendingActionId ? { pendingActionId: where.pendingActionId } : {})
    },
    select: { id: true, chatMessageId: true }
  });
  if (rows.length === 0) return;

  const resolved = status !== 'NEW' && status !== 'SNOOZED';
  await prisma.aiSuggestion.updateMany({
    where: { id: { in: rows.map((r) => r.id) } },
    data: {
      status,
      snoozeUntil: extra?.snoozeUntil ?? null,
      resolvedAt: resolved ? new Date() : null
    }
  });

  const messageIds = rows.map((r) => r.chatMessageId).filter((id): id is string => Boolean(id));
  if (messageIds.length > 0) {
    await pgPool.query(
      `UPDATE "JeenuChatMessage"
         SET "uiWidgetJson" = jsonb_set(COALESCE("uiWidgetJson", '{}'::jsonb), '{data,status}', to_jsonb($1::text), true)
       WHERE "id" = ANY($2::uuid[])`,
      [status, messageIds]
    );
  }
}
