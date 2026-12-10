import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import type PgBoss from 'pg-boss';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { boss } from '../../config/queue.js';
import { AppError } from '../../utils/appError.js';
import {
  buildCompiledPieceContext,
  getCompiledPieceMeta,
  loadCompiledPieceModule
} from './compiledPieceLoader.js';
import { executeUnifiedAction } from './unifiedExecutor.js';
import { ensureEngineTablesOnce, universalIntegrations } from './universalIntegrations.js';

export const AUTOMATION_QUEUE_NAMES = {
  POLL_SWEEP: 'automation.poll-sweep'
} as const;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function getByPath(obj: unknown, dotPath: string): unknown {
  const parts = dotPath.split('.').filter(Boolean);
  let cursor: unknown = obj;
  for (const part of parts) {
    if (!cursor || typeof cursor !== 'object') {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

function interpolateTemplateValue(
  value: unknown,
  triggerEvent: Record<string, unknown>
): unknown {
  if (typeof value === 'string') {
    const exactMatch = /^\{\{\s*trigger\.([^}]+)\s*\}\}$/.exec(value);
    if (exactMatch?.[1]) {
      const resolved = getByPath(triggerEvent, exactMatch[1].trim());
      return resolved !== undefined ? resolved : value;
    }
    return value.replace(/\{\{\s*trigger\.([^}]+)\s*\}\}/g, (_full, expr: string) => {
      const resolved = getByPath(triggerEvent, expr.trim());
      return resolved === undefined || resolved === null
        ? ''
        : typeof resolved === 'object'
          ? JSON.stringify(resolved)
          : String(resolved);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateTemplateValue(item, triggerEvent));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateTemplateValue(v, triggerEvent);
    }
    return out;
  }
  return value;
}

function buildRuleWebhookUrl(ruleId: string, secret: string): string {
  const base = env.SERVER_PUBLIC_BASE_URL.replace(/\/+$/, '');
  return `${base}/api/v1/automations/webhooks/${encodeURIComponent(ruleId)}/${encodeURIComponent(secret)}`;
}

function timingSafeSecretMatch(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function parseClockMinutes(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return ((h * 60 + m) % 1440 + 1440) % 1440;
}

export function isWithinQuietHours(params: {
  quietHoursEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  timeZone: string;
  now?: Date;
}): boolean {
  if (!params.quietHoursEnabled) return false;
  const now = params.now ?? new Date();
  let curMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: params.timeZone || 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(now);
    const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
    const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
    curMinutes = hour * 60 + minute;
  } catch {
    // Fallback to IST +5:30 if timeZone string is unrecognized
    curMinutes = ((now.getUTCHours() * 60 + now.getUTCMinutes() + 330) % 1440 + 1440) % 1440;
  }
  const start = parseClockMinutes(params.quietStart || '22:00');
  const end = parseClockMinutes(params.quietEnd || '08:00');
  if (start === end) return false;
  return start < end ? curMinutes >= start && curMinutes < end : curMinutes >= start || curMinutes < end;
}

export function evaluateBaselineDiff(
  previousState: Prisma.JsonValue | null | undefined,
  events: unknown[],
  diffBaselineEnabled: boolean
): { shouldTrigger: boolean; filteredEvents: unknown[]; nextBaseline: Record<string, unknown> } {
  const prevObj = asRecord(previousState);
  if (!diffBaselineEnabled) {
    return { shouldTrigger: events.length > 0, filteredEvents: events, nextBaseline: prevObj };
  }
  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify(events))
    .digest('hex')
    .slice(0, 24);
  const prevDigest = typeof prevObj['lastDigest'] === 'string' ? prevObj['lastDigest'] : null;
  if (prevDigest === digest) {
    return { shouldTrigger: false, filteredEvents: [], nextBaseline: prevObj };
  }
  return {
    shouldTrigger: events.length > 0,
    filteredEvents: events,
    nextBaseline: {
      lastDigest: digest,
      lastCount: events.length,
      updatedAt: new Date().toISOString()
    }
  };
}

export class AutomationEngineService {
  async listRules(tenantId: string) {
    await ensureEngineTablesOnce();
    const rules = await prisma.automationRule.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' }
    });

    return rules.map((rule) => ({
      id: rule.id,
      name: rule.name,
      triggerAppKey: rule.triggerAppKey,
      triggerKey: rule.triggerKey,
      triggerConfig: asRecord(rule.triggerConfig),
      actionAppKey: rule.actionAppKey,
      actionKey: rule.actionKey,
      actionConfig: asRecord(rule.actionConfig),
      isActive: rule.isActive,
      webhookUrl: buildRuleWebhookUrl(rule.id, rule.webhookSecret),
      lastPolledAt: rule.lastPolledAt,
      lastTriggeredAt: rule.lastTriggeredAt,
      lastError: rule.lastError,
      runCount: rule.runCount,
      createdAt: rule.createdAt,
      updatedAt: rule.updatedAt
    }));
  }

  async createRule(
    tenantId: string,
    input: {
      name: string;
      triggerAppKey: string;
      triggerKey: string;
      triggerConfig?: Record<string, unknown>;
      actionAppKey: string;
      actionKey: string;
      actionConfig?: Record<string, unknown>;
      isActive?: boolean;
      quietHoursEnabled?: boolean;
      quietStart?: string;
      quietEnd?: string;
      timeZone?: string;
    }
  ) {
    await ensureEngineTablesOnce();
    const triggerMeta = getCompiledPieceMeta(input.triggerAppKey);
    if (triggerMeta) {
      const hasTrigger = triggerMeta.triggers.some((t) => t.key === input.triggerKey);
      if (!hasTrigger) {
        throw AppError.badRequest(
          `Unknown trigger "${input.triggerKey}" on ${triggerMeta.displayName}`,
          'UNKNOWN_TRIGGER'
        );
      }
    }

    const webhookSecret = crypto.randomBytes(20).toString('hex');
    const rule = await prisma.automationRule.create({
      data: {
        tenantId,
        name: input.name.trim(),
        triggerAppKey: input.triggerAppKey.trim().toLowerCase(),
        triggerKey: input.triggerKey.trim(),
        triggerConfig: (input.triggerConfig ?? {}) as Prisma.InputJsonValue,
        triggerStateJson: {} as Prisma.InputJsonValue,
        actionAppKey: input.actionAppKey.trim().toLowerCase(),
        actionKey: input.actionKey.trim(),
        actionConfig: (input.actionConfig ?? {}) as Prisma.InputJsonValue,
        isActive: input.isActive ?? true,
        quietHoursEnabled: input.quietHoursEnabled ?? true,
        quietStart: input.quietStart ?? '22:00',
        quietEnd: input.quietEnd ?? '08:00',
        timeZone: input.timeZone ?? 'Asia/Kolkata',
        webhookSecret
      }
    });

    if (rule.isActive) {
      await this.invokeTriggerLifecycle(rule, 'enable').catch((err) => {
        logger.warn({ err, ruleId: rule.id }, 'Trigger onEnable deferred');
      });
    }

    return {
      id: rule.id,
      name: rule.name,
      triggerAppKey: rule.triggerAppKey,
      triggerKey: rule.triggerKey,
      actionAppKey: rule.actionAppKey,
      actionKey: rule.actionKey,
      isActive: rule.isActive,
      webhookUrl: buildRuleWebhookUrl(rule.id, rule.webhookSecret),
      createdAt: rule.createdAt
    };
  }

  async toggleRule(tenantId: string, ruleId: string, isActive?: boolean) {
    await ensureEngineTablesOnce();
    const existing = await prisma.automationRule.findFirst({
      where: { id: ruleId, tenantId }
    });
    if (!existing) {
      throw AppError.notFound('Automation rule not found', 'AUTOMATION_NOT_FOUND');
    }

    const nextActive = isActive !== undefined ? isActive : !existing.isActive;
    const updated = await prisma.automationRule.update({
      where: { id: existing.id },
      data: {
        isActive: nextActive,
        lastError: nextActive ? null : existing.lastError
      }
    });

    await this.invokeTriggerLifecycle(updated, nextActive ? 'enable' : 'disable').catch((err) => {
      logger.warn({ err, ruleId: updated.id }, 'Trigger lifecycle hook failed');
    });

    return {
      id: updated.id,
      isActive: updated.isActive,
      updatedAt: updated.updatedAt
    };
  }

  async deleteRule(tenantId: string, ruleId: string): Promise<{ deleted: true }> {
    await ensureEngineTablesOnce();
    const existing = await prisma.automationRule.findFirst({
      where: { id: ruleId, tenantId }
    });
    if (!existing) {
      throw AppError.notFound('Automation rule not found', 'AUTOMATION_NOT_FOUND');
    }

    if (existing.isActive) {
      await this.invokeTriggerLifecycle(existing, 'disable').catch(() => undefined);
    }

    await prisma.automationRule.delete({
      where: { id: existing.id }
    });
    return { deleted: true };
  }

  private async invokeTriggerLifecycle(
    rule: {
      id: string;
      tenantId: string;
      triggerAppKey: string;
      triggerKey: string;
      triggerConfig: Prisma.JsonValue;
      triggerStateJson: Prisma.JsonValue;
      webhookSecret: string;
    },
    action: 'enable' | 'disable'
  ): Promise<void> {
    const loaded = loadCompiledPieceModule(rule.triggerAppKey);
    if (!loaded) {
      return;
    }
    const trigger = loaded.piece.getTrigger(rule.triggerKey);
    if (!trigger) {
      return;
    }
    const credentials = await universalIntegrations.getValidCredentials(
      rule.tenantId,
      rule.triggerAppKey
    );
    if (trigger.requireAuth && !credentials) {
      return;
    }

    const { context, getStoreSnapshot } = buildCompiledPieceContext({
      meta: loaded.meta,
      credentials,
      propsValue: asRecord(rule.triggerConfig),
      initialStoreState: asRecord(rule.triggerStateJson),
      webhookUrl: buildRuleWebhookUrl(rule.id, rule.webhookSecret)
    });

    if (action === 'enable') {
      await trigger.onEnable(context);
    } else {
      await trigger.onDisable(context);
    }

    await prisma.automationRule.update({
      where: { id: rule.id },
      data: {
        triggerStateJson: getStoreSnapshot() as Prisma.InputJsonValue
      }
    });
  }

  private async executeRuleAction(
    rule: {
      id: string;
      tenantId: string;
      actionAppKey: string;
      actionKey: string;
      actionConfig: Prisma.JsonValue;
    },
    triggerPayload: Record<string, unknown>,
    source: 'AUTOMATION' | 'SCHEDULE' = 'AUTOMATION'
  ): Promise<Record<string, unknown>> {
    const resolvedInput = interpolateTemplateValue(
      asRecord(rule.actionConfig),
      triggerPayload
    ) as Record<string, unknown>;

    return executeUnifiedAction({
      tenantId: rule.tenantId,
      appKey: rule.actionAppKey,
      actionKey: rule.actionKey,
      rawProps: resolvedInput,
      source,
      ruleId: rule.id
    });
  }

  async handleWebhookTrigger(params: {
    ruleId: string;
    secret: string;
    body: unknown;
    headers: Record<string, string>;
    queryParams: Record<string, string>;
    rawBody?: Buffer;
  }): Promise<{ processed: number; results: unknown[] }> {
    await ensureEngineTablesOnce();
    const rule = await prisma.automationRule.findUnique({
      where: { id: params.ruleId }
    });
    if (!rule) {
      throw AppError.notFound('Automation rule not found', 'AUTOMATION_NOT_FOUND');
    }
    if (!timingSafeSecretMatch(rule.webhookSecret, params.secret)) {
      throw AppError.forbidden('Invalid webhook secret', 'INVALID_WEBHOOK_SECRET');
    }
    if (!rule.isActive) {
      return { processed: 0, results: [] };
    }

    let events: unknown[] = [params.body];
    const loaded = loadCompiledPieceModule(rule.triggerAppKey);
    const trigger = loaded?.piece.getTrigger(rule.triggerKey);

    if (loaded && trigger) {
      const credentials = await universalIntegrations.getValidCredentials(
        rule.tenantId,
        rule.triggerAppKey
      );
      const { context, getStoreSnapshot } = buildCompiledPieceContext({
        meta: loaded.meta,
        credentials,
        propsValue: asRecord(rule.triggerConfig),
        initialStoreState: asRecord(rule.triggerStateJson),
        webhookUrl: buildRuleWebhookUrl(rule.id, rule.webhookSecret),
        payload: {
          body: params.body,
          headers: params.headers,
          queryParams: params.queryParams,
          rawBody: params.rawBody
        }
      });
      const triggerOutput = await trigger.run(context);
      await prisma.automationRule.update({
        where: { id: rule.id },
        data: { triggerStateJson: getStoreSnapshot() as Prisma.InputJsonValue }
      });
      if (Array.isArray(triggerOutput)) {
        events = triggerOutput;
      }
    }

    const results: unknown[] = [];
    for (const evt of events) {
      const res = await this.executeRuleAction(rule, asRecord(evt));
      results.push(res);
    }

    await prisma.automationRule.update({
      where: { id: rule.id },
      data: {
        lastTriggeredAt: new Date(),
        lastError: null,
        runCount: { increment: results.length }
      }
    });

    return { processed: results.length, results };
  }

  async runPollingSweep(): Promise<{ polledRules: number; triggeredCount: number }> {
    await ensureEngineTablesOnce();
    const rules = await prisma.automationRule.findMany({
      where: {
        isActive: true
      },
      orderBy: { lastPolledAt: 'asc' },
      take: 40
    });

    let polledRules = 0;
    let triggeredCount = 0;

    for (const rule of rules) {
      const meta = getCompiledPieceMeta(rule.triggerAppKey);
      const triggerMeta = meta?.triggers.find((t) => t.key === rule.triggerKey);
      if (triggerMeta && triggerMeta.type !== 'POLLING') {
        continue;
      }

      const loaded = loadCompiledPieceModule(rule.triggerAppKey);
      const trigger = loaded?.piece.getTrigger(rule.triggerKey);
      if (!loaded || !trigger || trigger.type !== 'POLLING') {
        continue;
      }

      polledRules += 1;
      try {
        if (
          isWithinQuietHours({
            quietHoursEnabled: rule.quietHoursEnabled,
            quietStart: rule.quietStart,
            quietEnd: rule.quietEnd,
            timeZone: rule.timeZone
          })
        ) {
          continue;
        }

        const credentials = await universalIntegrations.getValidCredentials(
          rule.tenantId,
          rule.triggerAppKey
        );
        if (trigger.requireAuth && !credentials) {
          continue;
        }

        const { context, getStoreSnapshot } = buildCompiledPieceContext({
          meta: loaded.meta,
          credentials,
          propsValue: asRecord(rule.triggerConfig),
          initialStoreState: asRecord(rule.triggerStateJson)
        });

        const emitted = await trigger.run(context);
        const events = Array.isArray(emitted) ? emitted : [];
        const diffEnabled = asRecord(rule.triggerConfig)['diffBaseline'] === true;
        const baselineEval = evaluateBaselineDiff(rule.baselineStateJson, events, diffEnabled);

        if (baselineEval.shouldTrigger) {
          for (const evt of baselineEval.filteredEvents) {
            await this.executeRuleAction(rule, asRecord(evt), 'SCHEDULE');
            triggeredCount += 1;
          }
        }

        await prisma.automationRule.update({
          where: { id: rule.id },
          data: {
            triggerStateJson: getStoreSnapshot() as Prisma.InputJsonValue,
            baselineStateJson: baselineEval.nextBaseline as Prisma.InputJsonValue,
            lastPolledAt: new Date(),
            ...(baselineEval.shouldTrigger && baselineEval.filteredEvents.length > 0
              ? {
                  lastTriggeredAt: new Date(),
                  runCount: { increment: baselineEval.filteredEvents.length }
                }
              : {}),
            lastError: null
          }
        });
      } catch (err) {
        const message = err instanceof Error ? err.message.slice(0, 500) : String(err);
        logger.warn({ err, ruleId: rule.id, tenantId: rule.tenantId }, 'Automation poll failed');
        await prisma.automationRule.update({
          where: { id: rule.id },
          data: {
            lastPolledAt: new Date(),
            lastError: message
          }
        });
      }
    }

    return { polledRules, triggeredCount };
  }
}

export const automationEngine = new AutomationEngineService();

export async function processAutomationPollSweepJobs(
  jobs: PgBoss.Job<Record<string, unknown>>[]
): Promise<void> {
  for (const _job of jobs) {
    await automationEngine.runPollingSweep();
  }
}

export async function scheduleAutomationPollingSweep(): Promise<void> {
  await boss.createQueue(AUTOMATION_QUEUE_NAMES.POLL_SWEEP);
  await boss.schedule(AUTOMATION_QUEUE_NAMES.POLL_SWEEP, '* * * * *', {}, { tz: 'Asia/Kolkata' });
}
