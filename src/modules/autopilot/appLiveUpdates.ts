import type { Prisma } from '@prisma/client';
import { logger } from '../../config/logger.js';
import { pgPool, prisma } from '../../config/prisma.js';
import {
  appLiveDashboardService,
  type AppLiveDashboardPayload,
  type AppLiveGenerativeBlock
} from '../engine/appLiveDashboard.service.js';
import { postAppLiveUpdateCard } from './autopilot.store.js';

const MAX_CHANGE_LINES = 3;

interface AppLiveSnapshot {
  status: AppLiveDashboardPayload['status'];
  pending: number;
  items: Record<string, { title: string; state: string }>;
}

/** "Active (12 runs)" → "ACTIVE", so run counters ticking up never count as a change. */
function normalizeState(badge?: string): string {
  return (badge ?? '').replace(/\(.*?\)/g, '').trim().toUpperCase();
}

function shortTitle(title: string): string {
  return title.length > 40 ? `${title.slice(0, 39)}…` : title;
}

export function snapshotOf(payload: AppLiveDashboardPayload): AppLiveSnapshot {
  const items: AppLiveSnapshot['items'] = {};
  for (const section of payload.sections) {
    for (const item of section.items) {
      items[`${section.id}:${item.id}`] = { title: item.title, state: normalizeState(item.statusBadge) };
    }
  }
  return {
    status: payload.status,
    pending: payload.recentExecutions.filter((e) => e.status === 'PENDING').length,
    items
  };
}

/** Owner-facing lines for what changed; empty when nothing worth a card happened. */
export function describeChanges(
  prev: AppLiveSnapshot | null,
  next: AppLiveSnapshot,
  displayName: string
): string[] {
  const lines: string[] = [];

  if (!prev) {
    if (next.status === 'NEEDS_ATTENTION') lines.push(`${displayName} is paused`);
    if (next.status === 'DISCONNECTED') lines.push(`${displayName} is disconnected`);
    if (next.pending > 0) lines.push(`${next.pending} action(s) waiting for your approval`);
    return lines;
  }

  if (prev.status !== next.status) {
    lines.push(
      next.status === 'ACTIVE'
        ? `${displayName} is back online`
        : next.status === 'NEEDS_ATTENTION'
          ? `${displayName} is paused`
          : `${displayName} got disconnected`
    );
  }
  if (next.pending > prev.pending) {
    lines.push(`${next.pending - prev.pending} new action(s) waiting for your approval`);
  }

  const itemLines: string[] = [];
  for (const [key, item] of Object.entries(next.items)) {
    const before = prev.items[key];
    if (!before) {
      itemLines.push(`New: “${shortTitle(item.title)}”${item.state ? ` (${item.state})` : ''}`);
    } else if (before.state && item.state && before.state !== item.state) {
      itemLines.push(`“${shortTitle(item.title)}” ${before.state} → ${item.state}`);
    }
  }
  lines.push(...itemLines);

  if (lines.length > MAX_CHANGE_LINES) {
    const extra = lines.length - MAX_CHANGE_LINES;
    return [...lines.slice(0, MAX_CHANGE_LINES), `+${extra} more update${extra === 1 ? '' : 's'}`];
  }
  return lines;
}

function withChangeCallout(
  payload: AppLiveDashboardPayload,
  lines: string[],
  next: AppLiveSnapshot
): Record<string, unknown> {
  const ui = payload.generativeUi;
  const callout: AppLiveGenerativeBlock = {
    kind: 'callout',
    text: lines.join('\n'),
    tone: next.pending > 0 || next.status !== 'ACTIVE' ? 'warning' : 'info',
    ...(next.pending > 0
      ? {
          actionLabel: `Review (${next.pending})`,
          actionPrompt: `Review my pending ${payload.displayName} actions`
        }
      : {})
  };
  // The change callout replaces the dashboard's own callout so the card leads with what is new.
  const rest = ui.blocks.filter((b) => b.kind !== 'callout');
  const [metrics, ...others] = rest;
  const blocks = metrics?.kind === 'metrics' ? [metrics, callout, ...others] : [callout, ...rest];
  return {
    surfaceId: ui.surfaceId,
    title: `${ui.title} · Live update`,
    ...(ui.subtitle ? { subtitle: ui.subtitle } : {}),
    blocks
  };
}

async function readSnapshot(tenantId: string, appKey: string): Promise<AppLiveSnapshot | null> {
  const res = await pgPool.query<{ snapshotJson: AppLiveSnapshot }>(
    `SELECT "snapshotJson" FROM "AppLiveSnapshot" WHERE "tenantId" = $1 AND "appKey" = $2`,
    [tenantId, appKey]
  );
  return res.rows[0]?.snapshotJson ?? null;
}

async function writeSnapshot(tenantId: string, appKey: string, snapshot: AppLiveSnapshot): Promise<void> {
  await pgPool.query(
    `INSERT INTO "AppLiveSnapshot" ("tenantId", "appKey", "snapshotJson", "updatedAt")
     VALUES ($1, $2, $3::jsonb, CURRENT_TIMESTAMP)
     ON CONFLICT ("tenantId", "appKey")
     DO UPDATE SET "snapshotJson" = EXCLUDED."snapshotJson", "updatedAt" = CURRENT_TIMESTAMP`,
    [tenantId, appKey, JSON.stringify(snapshot as unknown as Prisma.InputJsonValue)]
  );
}

/**
 * Diffs every connected app's live dashboard against the last sweep and posts a GENERATIVE_UI
 * card into the owner's chat for apps whose state changed. Returns the number of cards posted.
 */
export async function sweepAppLiveUpdates(
  tenantId: string,
  now: Date,
  maxCards: number
): Promise<number> {
  if (maxCards <= 0) return 0;
  const integrations = await prisma.tenantIntegration.findMany({
    where: { tenantId, status: 'CONNECTED' },
    select: { appKey: true }
  });

  let posted = 0;
  for (const { appKey } of integrations) {
    try {
      const payload = await appLiveDashboardService.getAppLiveDashboard(tenantId, appKey, {
        refresh: true
      });
      const next = snapshotOf(payload);
      const prev = await readSnapshot(tenantId, payload.appKey);
      const lines = describeChanges(prev, next, payload.displayName);
      if (lines.length > 0) {
        // Over the cap: keep the old snapshot so this change is still reported next sweep.
        if (posted >= maxCards) continue;
        const result = await postAppLiveUpdateCard(tenantId, {
          appKey: payload.appKey,
          title: `${payload.displayName} live update`,
          text: `${payload.displayName}: ${lines.join(' · ')}`,
          generativeUi: withChangeCallout(payload, lines, next),
          dedupeKey: `live:${payload.appKey}:${now.getTime()}`
        });
        if (result.created) posted += 1;
      }
      await writeSnapshot(tenantId, payload.appKey, next);
    } catch (err) {
      logger.debug({ err, tenantId, appKey }, 'App live update skipped');
    }
  }
  return posted;
}
