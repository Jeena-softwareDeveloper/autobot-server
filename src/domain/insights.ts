import { createHash } from 'node:crypto';
import { query, queryOne } from '../db/pool';
import { AppError } from '../lib/errors';
import { istDayStart } from '../lib/ist';
import { getApp } from '../registry/appRegistry';
import { listConnections } from '../registry/connections';
import { listPendingApprovals } from './pending';
import { getPlaybook, detectIndustry } from './onboarding';
import { getTenant } from './tenants';

const WIRE_COLORS = ['#7C5CFF', '#22C55E', '#F59E0B', '#06B6D4', '#EF4444', '#EC4899', '#3B82F6', '#14B8A6'];
const wireColor = (key: string) => WIRE_COLORS[createHash('md5').update(key).digest()[0]! % WIRE_COLORS.length]!;

function serializeBotConfig(row: Record<string, any> | null) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenantId,
    autoOutreachEnabled: row.autoOutreachEnabled,
    aiCloserEnabled: row.aiCloserEnabled,
    autoRecoveryEnabled: row.autoRecoveryEnabled,
    aiSystemTone: row.aiSystemTone,
    reminderDaysBefore: row.reminderDaysBefore,
    updatedByProfileId: row.updatedByProfileId,
    updatedAt: row.updatedAt.toISOString()
  };
}

export async function getBotConfig(tenantId: string) {
  return serializeBotConfig(await queryOne(`select * from "BotConfig" where "tenantId" = $1`, [tenantId]));
}

export async function updateBotConfig(tenantId: string, profileId: string, patch: Record<string, unknown>) {
  const allowed = ['autoOutreachEnabled', 'aiCloserEnabled', 'autoRecoveryEnabled', 'aiSystemTone', 'reminderDaysBefore', 'autopilotEnabled'];
  const entries = Object.entries(patch).filter(([k, v]) => allowed.includes(k) && v !== undefined);
  await query(
    `insert into "BotConfig" ("tenantId", "updatedByProfileId", "updatedAt") values ($1, $2, now()) on conflict ("tenantId") do nothing`,
    [tenantId, profileId]
  );
  if (entries.length) {
    const sets = entries.map(([k], i) => `"${k}" = $${i + 3}`).join(', ');
    await query(`update "BotConfig" set ${sets}, "updatedByProfileId" = $2, "updatedAt" = now() where "tenantId" = $1`, [
      tenantId,
      profileId,
      ...entries.map(([, v]) => v)
    ]);
  }
  return getBotConfig(tenantId);
}

export async function getAutopilotEnabled(tenantId: string) {
  const row = await queryOne<{ autopilotEnabled: boolean }>(`select "autopilotEnabled" from "BotConfig" where "tenantId" = $1`, [tenantId]);
  return { autopilotEnabled: row?.autopilotEnabled ?? true };
}

export async function getDashboardSummary(tenantId: string) {
  const since = istDayStart();
  const [row] = await query<Record<string, any>>(
    `select
       (select count(*)::int from "Lead" where "tenantId" = $1) as "totalLeads",
       (select count(*)::int from "Lead" where "tenantId" = $1 and status in ('HOT', 'QUALIFIED')) as "hotLeads",
       (select count(*)::int from "Conversation" where "tenantId" = $1 and "unreadCount" > 0) as "unreadConversations",
       (select coalesce(sum("totalPaise"), 0)::text from "Invoice" where "tenantId" = $1 and status = 'PAID' and "paidMarkedAt" >= $2) as "collectedTodayPaise",
       (select coalesce(sum("totalPaise"), 0)::text from "Invoice" where "tenantId" = $1 and status in ('SENT', 'PARTIALLY_PAID', 'OVERDUE')) as "unpaidTotalPaise",
       (select count(*)::int from "Invoice" where "tenantId" = $1 and status in ('SENT', 'PARTIALLY_PAID', 'OVERDUE')) as "unpaidInvoicesCount",
       (select coalesce(sum("totalPaise"), 0)::text from "Invoice" where "tenantId" = $1 and (status = 'OVERDUE' or (status in ('SENT', 'PARTIALLY_PAID') and "dueDate" < current_date))) as "overdueTotalPaise",
       (select count(*)::int from "Invoice" where "tenantId" = $1 and (status = 'OVERDUE' or (status in ('SENT', 'PARTIALLY_PAID') and "dueDate" < current_date))) as "overdueInvoicesCount"`,
    [tenantId, since]
  );
  return { ...row!, botConfig: await getBotConfig(tenantId) };
}

export async function getLiveActivities(tenantId: string, type: 'all' | 'leads' | 'dues' = 'all') {
  const started = Date.now();
  const since = istDayStart();
  const connections = await listConnections(tenantId);
  const execCounts = new Map(
    (
      await query<{ appKey: string; n: number }>(
        `select "appKey", count(*)::int as n from "UnifiedExecutionLog" where "tenantId" = $1 and "createdAt" >= $2 and status = 'SUCCESS' group by "appKey"`,
        [tenantId, since]
      )
    ).map((r) => [r.appKey, r.n])
  );

  const flows = [];
  for (const conn of connections.values()) {
    if (conn.status !== 'CONNECTED') continue;
    const app = await getApp(conn.appKey, tenantId);
    if (!app || app.hidden) continue;
    const runsToday = execCounts.get(app.appKey) ?? 0;
    flows.push({
      key: app.appKey,
      appKey: app.appKey,
      botName: `${app.displayName} bot`,
      taskName: app.liveDashboard?.section.title ?? app.tagline ?? 'Automations',
      channelKey: app.category.toLowerCase(),
      integrationLabel: conn.accountLabel ?? app.displayName,
      category: app.category,
      logoUrl: app.logoUrl,
      statusSummary: runsToday > 0 ? `${runsToday} actions today` : 'Ready',
      metricKind: 'count' as const,
      metricValue: String(runsToday),
      connected: true,
      enabled: conn.metadata['skillEnabled'] !== false,
      wireColor: wireColor(app.appKey)
    });
  }

  const [p] = await query<Record<string, any>>(
    `select
       (select count(*)::int from "Lead" where "tenantId" = $1 and status not in ('WON', 'CONVERTED', 'LOST')) as "activeLeadsCount",
       (select count(*)::int from "Lead" where "tenantId" = $1 and "createdAt" >= $2) as "leadsTodayCount",
       (select count(*)::int from "Conversation" where "tenantId" = $1 and "lastMessageAt" >= now() - interval '1 hour') as "liveChatsCount",
       (select count(*)::int from "Conversation" where "tenantId" = $1 and "unreadCount" > 0) as "waitingChatsCount",
       (select coalesce(sum("totalPaise"), 0)::text from "Invoice" where "tenantId" = $1 and "createdAt" >= $2) as "billedTodayPaise",
       (select count(*)::int from "Invoice" where "tenantId" = $1 and status = 'PAID' and "paidMarkedAt" >= $2) as "paidTodayCount",
       (select coalesce(sum("totalPaise"), 0)::text from "Invoice" where "tenantId" = $1 and status in ('SENT', 'PARTIALLY_PAID', 'OVERDUE')) as "pendingDuesPaise",
       (select count(*)::int from "Invoice" where "tenantId" = $1 and status in ('SENT', 'PARTIALLY_PAID', 'OVERDUE')) as "dueInvoicesCount"`,
    [tenantId, since]
  );

  const movements: Array<Record<string, unknown>> = [];
  if (type !== 'dues') {
    const leads = await query(
      `select a.id, a."activityType", a.outcome, a.notes, a."createdAt", l.id as "leadId", l."contactName", l.status
       from "LeadActivity" a join "Lead" l on l.id = a."leadId" where a."tenantId" = $1 order by a."createdAt" desc limit 20`,
      [tenantId]
    );
    for (const r of leads) {
      movements.push({
        id: r.id,
        category: 'leads',
        kind: ['WON', 'CONVERTED'].includes(r.status) ? 'closer' : 'qualifier',
        title: r.contactName,
        description: r.notes ?? `${String(r.activityType).replace(/_/g, ' ').toLowerCase()}${r.outcome ? ` · ${String(r.outcome).replace(/_/g, ' ').toLowerCase()}` : ''}`,
        timestampIso: r.createdAt.toISOString(),
        target: { kind: 'lead', leadId: r.leadId }
      });
    }
  }
  if (type !== 'leads') {
    const dues = await query(
      `select i.id, i."invoiceNumber", i."totalPaise", i.status, i."updatedAt", l."contactName" from "Invoice" i join "Lead" l on l.id = i."leadId"
       where i."tenantId" = $1 order by i."updatedAt" desc limit 10`,
      [tenantId]
    );
    for (const r of dues) {
      movements.push({
        id: r.id,
        category: 'dues',
        kind: 'dues',
        title: `${r.invoiceNumber} · ${r.contactName}`,
        description: `₹${(Number(r.totalPaise) / 100).toLocaleString('en-IN')} · ${String(r.status).toLowerCase()}`,
        timestampIso: r.updatedAt.toISOString(),
        target: { kind: 'invoice', invoiceId: r.id }
      });
    }
  }
  movements.sort((a, b) => String(b['timestampIso']).localeCompare(String(a['timestampIso'])));

  const connected = (key: string) => connections.get(key)?.status === 'CONNECTED';
  const tenant = await getTenant(tenantId);
  return {
    flows,
    pipeline: p,
    movements: movements.slice(0, 25),
    channels: {
      metaConnected: connected('meta_ads'),
      whatsappConnected: connected('whatsapp'),
      instagramConnected: connected('instagram'),
      upiConnected: Boolean(tenant?.upiId)
    },
    latencyMs: Date.now() - started,
    syncedAt: new Date().toISOString()
  };
}

export async function getTasksHub(tenantId: string) {
  const [pendingApprovals, monitors, executions] = await Promise.all([
    listPendingApprovals(tenantId),
    query(`select * from "AutomationRule" where "tenantId" = $1 order by "updatedAt" desc limit 30`, [tenantId]),
    query(
      `select id, "appKey", "actionKey", status, "outputJson", "errorMessage", "createdAt" from "UnifiedExecutionLog"
       where "tenantId" = $1 order by "createdAt" desc limit 40`,
      [tenantId]
    )
  ]);
  const visible = (
    await Promise.all(executions.map(async (e) => ({ e, app: await getApp(e.appKey, tenantId) })))
  ).filter(({ app }) => !app?.hidden).slice(0, 20);
  const recentExecutions = await Promise.all(
    visible.map(async ({ e, app }) => {
      const action = app?.actions.find((a) => a.key === e.actionKey);
      const out = (e.outputJson ?? {}) as Record<string, unknown>;
      return {
        id: e.id,
        appKey: e.appKey,
        displayName: app?.displayName ?? e.appKey,
        logoUrl: app?.logoUrl ?? null,
        actionKey: e.actionKey,
        actionName: action?.name ?? e.actionKey,
        status: e.status,
        resourceId: (out['resourceId'] ?? out['id'] ?? null) as string | null,
        externalUrl: (out['externalUrl'] ?? null) as string | null,
        ...(e.errorMessage ? { summary: e.errorMessage } : out['summary'] ? { summary: String(out['summary']) } : {}),
        timestamp: e.createdAt.toISOString()
      };
    })
  );
  return {
    pendingApprovals,
    scheduledMonitors: monitors.map((m) => ({
      id: m.id,
      name: m.name,
      triggerAppKey: m.triggerAppKey,
      triggerKey: m.triggerKey,
      actionAppKey: m.actionAppKey,
      actionKey: m.actionKey,
      isActive: m.isActive,
      runCount: m.runCount,
      lastTriggeredAt: m.lastTriggeredAt?.toISOString() ?? null,
      lastError: m.lastError,
      updatedAt: m.updatedAt.toISOString()
    })),
    recentExecutions
  };
}

export async function toggleAutomationRule(tenantId: string, ruleId: string, isActive: boolean) {
  const row = await queryOne<{ id: string; isActive: boolean }>(
    `update "AutomationRule" set "isActive" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2::uuid returning id, "isActive"`,
    [tenantId, ruleId, isActive]
  ).catch(() => null);
  if (!row) throw AppError.notFound('Automation not found', 'AUTOMATION_NOT_FOUND');
  return row;
}

export async function getQuickActions(tenantId: string) {
  const tenant = await getTenant(tenantId);
  if (!tenant) throw AppError.notFound('Business not found', 'TENANT_NOT_FOUND');
  const { quickActions } = await getPlaybook(tenantId);
  return { businessName: tenant.businessName, actions: quickActions.length ? quickActions : detectIndustry(tenant).quickActions };
}

export async function listMemories(tenantId: string) {
  const rows = await query(`select * from "TenantMemoryFact" where "tenantId" = $1 order by "createdAt" desc limit 100`, [tenantId]);
  return {
    memories: rows.map((m) => ({ id: m.id, fact: m.fact, category: m.category, supportingQuote: m.supportingQuote, createdAt: m.createdAt.toISOString() }))
  };
}

export async function rememberFact(tenantId: string, fact: string, category: string, supportingQuote: string) {
  await query(
    `insert into "TenantMemoryFact" ("tenantId", fact, category, "supportingQuote", "updatedAt") values ($1, $2, $3, $4, now())`,
    [tenantId, fact.slice(0, 500), category || 'general', supportingQuote.slice(0, 500)]
  );
}

export async function deleteMemory(tenantId: string, memoryId: string) {
  const rows = await query(`delete from "TenantMemoryFact" where "tenantId" = $1 and id = $2::uuid returning id`, [tenantId, memoryId]).catch(() => []);
  return { deleted: rows.length > 0 };
}

export async function getUpiConfig(tenantId: string) {
  const t = await queryOne(
    `select "upiId", "upiPayeeName", "businessName", "bankName", "bankAccountHolder", "bankAccountNumber", "bankIfscCode" from "Tenant" where id = $1`,
    [tenantId]
  );
  return {
    upiId: t?.upiId ?? null,
    upiPayeeName: t?.upiPayeeName ?? t?.businessName ?? '',
    bankName: t?.bankName ?? null,
    bankAccountHolder: t?.bankAccountHolder ?? null,
    bankAccountNumber: t?.bankAccountNumber ?? null,
    bankIfscCode: t?.bankIfscCode ?? null,
    isConfigured: Boolean(t?.upiId)
  };
}

export async function updateUpiConfig(tenantId: string, patch: Record<string, unknown>) {
  const allowed = ['upiId', 'upiPayeeName', 'bankName', 'bankAccountHolder', 'bankAccountNumber', 'bankIfscCode'];
  const entries = Object.entries(patch).filter(([k, v]) => allowed.includes(k) && typeof v === 'string');
  if (entries.length) {
    await query(`update "Tenant" set ${entries.map(([k], i) => `"${k}" = $${i + 2}`).join(', ')}, "updatedAt" = now() where id = $1`, [
      tenantId,
      ...entries.map(([, v]) => (v as string).trim() || null)
    ]);
  }
  return getUpiConfig(tenantId);
}
