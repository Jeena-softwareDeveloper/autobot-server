import crypto from 'node:crypto';

function isWithinQuietHours(quietStart: string, quietEnd: string, timeZone: string): boolean {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(new Date());
    const hh = Number(parts.find((p) => p.type === 'hour')?.value ?? '12');
    const mm = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
    const nowMins = hh * 60 + mm;
    const startParts = quietStart.split(':');
    const endParts = quietEnd.split(':');
    const sH = Number(startParts[0]);
    const sM = Number(startParts[1]);
    const eH = Number(endParts[0]);
    const eM = Number(endParts[1]);
    if (
      startParts.length < 2 ||
      endParts.length < 2 ||
      !Number.isFinite(sH) ||
      !Number.isFinite(sM) ||
      !Number.isFinite(eH) ||
      !Number.isFinite(eM)
    ) {
      return false;
    }
    const startMins = sH * 60 + sM;
    const endMins = eH * 60 + eM;
    if (startMins < endMins) {
      return nowMins >= startMins && nowMins < endMins;
    }
    return nowMins >= startMins || nowMins < endMins;
  } catch {
    return false;
  }
}

function fingerprintEvents(events: unknown[]): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(events))
    .digest('hex')
    .slice(0, 24);
}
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
      if (rule.quietHoursEnabled && isWithinQuietHours(rule.quietStart, rule.quietEnd, rule.timeZone)) {
        continue;
      }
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

        const nextHash = events.length > 0 ? fingerprintEvents(events) : null;
        const prevBaseline = asRecord(rule.baselineStateJson);
        const prevHash = typeof prevBaseline['lastHash'] === 'string' ? prevBaseline['lastHash'] : null;
        const hasNewChange = events.length > 0 && nextHash !== prevHash;

        if (hasNewChange) {
          for (const evt of events) {
            await this.executeRuleAction(rule, asRecord(evt), 'SCHEDULE');
            triggeredCount += 1;
          }
        }

        await prisma.automationRule.update({
          where: { id: rule.id },
          data: {
            triggerStateJson: getStoreSnapshot() as Prisma.InputJsonValue,
            ...(hasNewChange && nextHash
              ? {
                  baselineStateJson: {
                    lastHash: nextHash,
                    updatedAt: new Date().toISOString()
                  } as Prisma.InputJsonValue
                }
              : {}),
            lastPolledAt: new Date(),
            ...(hasNewChange
              ? {
                  lastTriggeredAt: new Date(),
                  runCount: { increment: events.length }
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
