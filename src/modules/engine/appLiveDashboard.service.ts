import { InvoiceStatus } from '@prisma/client';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import { formatPaiseToInr } from '../../utils/upi.js';
import { getCompiledPieceMeta, type CompiledActionMeta } from './compiledPieceLoader.js';
import { enforceGenerativeUiCopy } from './generativeUiCopy.js';
import { mcpManager } from './mcpManager.js';
import { searchSkills } from './skillsRegistry.js';
import { executeUnifiedAction, listRecentExecutions, MCP_APP_KEY_PREFIX, mcpAppKey } from './unifiedExecutor.js';
import { ensureEngineTablesOnce, universalIntegrations } from './universalIntegrations.js';

export interface AppLiveDashboardItem {
  id: string;
  title: string;
  subtitle?: string;
  statusBadge?: string;
  statusTone?: 'success' | 'warning' | 'muted';
  createdByJeenu?: boolean;
  metrics?: Array<{ label: string; value: string }>;
  toggleAction?: {
    actionKey: string;
    targetId: string;
    currentState: 'ACTIVE' | 'PAUSED';
    inputs?: Record<string, unknown>;
  };
}

/** Maps a toggle onto the action's own prop names (id / status / enabled) instead of assuming Meta's. */
function toggleInputsFor(
  props: CompiledActionMeta['props'] | undefined,
  targetId: string,
  next: 'ACTIVE' | 'PAUSED'
): Record<string, unknown> {
  if (!props) {
    return { campaignId: targetId, id: targetId, status: next };
  }
  const entries = Object.entries(props);
  const idKey =
    entries.find(([k, p]) => p.required && /(^id$|_id$|Id$)/.test(k))?.[0] ??
    entries.find(([k]) => /(^id$|_id$|Id$)/.test(k))?.[0];
  const inputs: Record<string, unknown> = {};
  if (idKey) inputs[idKey] = targetId;
  const statusEntry = entries.find(([k]) => /status|state/i.test(k));
  if (statusEntry) {
    const [key, prop] = statusEntry;
    const match = prop.options?.find((o) => String(o.value).toUpperCase() === next);
    inputs[key] = match ? match.value : next;
  }
  const enabledEntry = entries.find(([k, p]) => p.type === 'CHECKBOX' && /enabled|active/i.test(k));
  if (enabledEntry) inputs[enabledEntry[0]] = next === 'ACTIVE';
  return inputs;
}

export interface AppLiveDashboardKpi {
  label: string;
  value: string;
  subtext?: string;
  tone?: 'default' | 'success' | 'warning';
}

export interface AppLiveGenerativeRow {
  id: string;
  icon?: 'sparkles' | 'chart' | 'users' | 'wallet' | 'receipt' | 'rocket' | 'alert' | 'bell';
  title: string;
  subtitle?: string;
  badge?: string;
  tone?: 'default' | 'success' | 'warning';
  actionLabel?: string;
  actionPrompt?: string;
  liveAction?: {
    actionKey: string;
    inputs?: Record<string, unknown>;
  };
}

export type AppLiveGenerativeBlock =
  | {
      kind: 'metrics';
      items: Array<{ label: string; value: string; tone?: 'default' | 'success' | 'warning' }>;
    }
  | {
      kind: 'callout';
      text: string;
      tone: 'info' | 'success' | 'warning';
      actionLabel?: string;
      actionPrompt?: string;
    }
  | { kind: 'rows'; items: AppLiveGenerativeRow[] }
  | { kind: 'actions'; buttons: Array<{ label: string; prompt: string; primary?: boolean }> };

export interface AppLiveGenerativeUi {
  surfaceId: string;
  title: string;
  subtitle?: string;
  blocks: AppLiveGenerativeBlock[];
}

export interface AppLiveDashboardPayload {
  appKey: string;
  displayName: string;
  category: string;
  logoUrl?: string | null;
  status: 'ACTIVE' | 'NEEDS_ATTENTION' | 'DISCONNECTED';
  statusSummary: string;
  syncedAt: string;
  kpis: AppLiveDashboardKpi[];
  sections: Array<{
    id: string;
    title: string;
    emptyText: string;
    items: AppLiveDashboardItem[];
  }>;
  recentExecutions: Array<{
    id: string;
    title: string;
    status: string;
    timestamp: string;
    detail?: string;
  }>;
  quickPrompts: Array<{
    label: string;
    prompt: string;
  }>;
  generativeUi: AppLiveGenerativeUi;
}

const DASHBOARD_CACHE_TTL_MS = 120_000;
const dashboardCache = new Map<
  string,
  { cachedAt: number; payload: AppLiveDashboardPayload }
>();

function dashboardCacheKey(tenantId: string, appKey: string): string {
  return `${tenantId}::${appKey.trim().toLowerCase()}`;
}

export function invalidateAppLiveDashboardCache(tenantId: string, appKey?: string): void {
  if (appKey) {
    dashboardCache.delete(dashboardCacheKey(tenantId, appKey));
    return;
  }
  for (const key of dashboardCache.keys()) {
    if (key.startsWith(`${tenantId}::`)) {
      dashboardCache.delete(key);
    }
  }
}

function trimWords(text: string | undefined | null, maxWords: number): string | undefined {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) {
    return undefined;
  }
  const words = clean.split(' ');
  if (words.length <= maxWords) {
    return clean;
  }
  return `${words.slice(0, maxWords).join(' ')}…`;
}

const INTERNAL_APP_LABELS: Record<string, string> = {
  upi_pay: 'Direct UPI',
  upi: 'Direct UPI',
  direct_upi: 'Direct UPI'
};

const UPI_APP_VARIANTS = [
  'upi_pay',
  'upi-pay',
  'upi',
  'direct_upi',
  'direct-upi'
];

function resolveInternalAppKey(rawAppKey: string): string | null {
  const norm = rawAppKey.trim().toLowerCase().replace(/-/g, '_');
  return norm in INTERNAL_APP_LABELS ? norm : null;
}

function summarizeSkillMatches(appKey: string, displayName: string): string | undefined {
  try {
    const matches = searchSkills(`${appKey} ${displayName}`, 3);
    const names = matches
      .map((m) => m.name.trim())
      .filter(Boolean)
      .slice(0, 2);
    return names.length > 0 ? names.join(' · ') : undefined;
  } catch {
    return undefined;
  }
}

const READ_ACTION_REGEX = /^(get|list|find|search|fetch|read)[_-]/i;
const SUMMARY_ACTION_REGEX = /(summary|profile|balance|overview|account|metrics|stats)/i;
const TOGGLE_ACTION_REGEX = /^(toggle|pause|resume|update_.*status|set_.*status)/i;
const MONETARY_FIELD_REGEX =
  /(budget|daily_budget|lifetime_budget|balance|spend|amount|revenue|total|credits|wallet|price|due)/i;

function currencySymbolFor(currency?: string | null): string {
  const code = (currency ?? 'INR').toUpperCase();
  if (code === 'INR') return '₹';
  if (code === 'USD') return '$';
  if (code === 'EUR') return '€';
  if (code === 'GBP') return '£';
  return `${code} `;
}

function formatMoneyMajor(amount: number, currency?: string | null): string {
  const sym = currencySymbolFor(currency);
  if (!Number.isFinite(amount)) {
    return `${sym}0`;
  }
  return `${sym}${Math.round(amount).toLocaleString('en-IN')}`;
}

function summarizePayload(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return undefined;
  }
  const entries = Object.entries(payload as Record<string, unknown>)
    .filter(([k, v]) => v !== null && v !== undefined && v !== '' && !/secret|token|password/i.test(k))
    .slice(0, 3)
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  return entries.length > 0 ? entries.join(' · ').slice(0, 140) : undefined;
}

function extractArrayItems(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) {
    return raw.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    for (const key of [
      'items',
      'data',
      'records',
      'rows',
      'campaigns',
      'conversations',
      'orders',
      'results',
      'media',
      'forms',
      'pages'
    ]) {
      if (Array.isArray(rec[key])) {
        return (rec[key] as unknown[]).filter(
          (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')
        );
      }
    }
  }
  return [];
}

function extractMonetaryMetrics(
  source: unknown,
  currency?: string | null,
  maxItems = 3
): Array<{ label: string; value: string; numericValue: number }> {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return [];
  }

  const found: Array<{ label: string; value: string; numericValue: number }> = [];
  const seenLabels = new Set<string>();

  const scan = (obj: Record<string, unknown>, depth: number): void => {
    if (depth > 2 || found.length >= maxItems) return;
    for (const [key, val] of Object.entries(obj)) {
      if (found.length >= maxItems) break;
      if (val === null || val === undefined || key === 'kpis' || key === 'items') continue;

      if (typeof val === 'number' || (typeof val === 'string' && /^-?\d+(\.\d+)?$/.test(val.trim()))) {
        if (MONETARY_FIELD_REGEX.test(key) && !/id$|count$|limit$/i.test(key)) {
          const num = Number(val);
          if (!Number.isFinite(num)) continue;
          const label = key
            .replace(/[_-]+/g, ' ')
            .replace(/([a-z])([A-Z])/g, '$1 $2')
            .replace(/\b\w/g, (c) => c.toUpperCase())
            .trim();
          if (seenLabels.has(label.toLowerCase())) continue;
          seenLabels.add(label.toLowerCase());

          const isCredits = /credits/i.test(key);
          const isMinor = /(paise|cents|minor)/i.test(key);
          const majorVal = isMinor ? num / 100 : num;
          const formatted = isCredits
            ? majorVal.toLocaleString('en-IN')
            : formatMoneyMajor(majorVal, currency);

          found.push({ label, value: formatted, numericValue: majorVal });
        }
      } else if (typeof val === 'object' && !Array.isArray(val)) {
        scan(val as Record<string, unknown>, depth + 1);
      }
    }
  };

  scan(source as Record<string, unknown>, 0);
  return found;
}

function resolveStatusTone(rawStatus?: string): 'success' | 'warning' | 'muted' {
  const s = (rawStatus ?? '').toUpperCase();
  if (/ACTIVE|ENABLED|LIVE|OPEN|PAID|RUNNING|CONNECTED|SUCCESS/.test(s)) {
    return 'success';
  }
  if (/PAUSED|PENDING|UNREAD|WARNING|REVIEW|DUE|NEEDS_ATTENTION/.test(s)) {
    return 'warning';
  }
  return 'muted';
}

function collectJeenuProvenance(
  executedRows: Array<{ id: string; payloadJson: unknown; resultJson: unknown }>,
  automationRows: Array<{ id: string; name: string }>
): { ids: Set<string>; names: Set<string> } {
  const ids = new Set<string>();
  const names = new Set<string>();

  for (const rule of automationRows) {
    ids.add(rule.id.toLowerCase());
    if (rule.name.trim()) {
      names.add(rule.name.trim().toLowerCase());
    }
  }

  const walk = (node: unknown, depth: number): void => {
    if (depth > 4 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const el of node.slice(0, 20)) walk(el, depth + 1);
      return;
    }
    const rec = node as Record<string, unknown>;
    for (const idKey of [
      'id',
      'campaignId',
      'campaign_id',
      'adSetId',
      'adset_id',
      'adId',
      'ad_id',
      'spreadsheetId',
      'spreadsheet_id',
      'sheetId',
      'messageId',
      'message_id',
      'orderId',
      'recordId',
      'threadId'
    ]) {
      const val = rec[idKey];
      if (typeof val === 'string' && val.trim().length >= 3) {
        ids.add(val.trim().toLowerCase());
      }
    }
    for (const nameKey of ['name', 'title', 'campaignName', 'campaign_name', 'subject', 'label']) {
      const val = rec[nameKey];
      if (typeof val === 'string' && val.trim().length >= 3) {
        names.add(val.trim().toLowerCase());
      }
    }
    for (const nestedKey of ['data', 'draft', 'result', 'campaign', 'output']) {
      if (rec[nestedKey]) walk(rec[nestedKey], depth + 1);
    }
  };

  for (const row of executedRows) {
    walk(row.payloadJson, 0);
    walk(row.resultJson, 0);
  }

  return { ids, names };
}

function isCreatedByJeenu(
  provenance: { ids: Set<string>; names: Set<string> },
  id?: string | null,
  name?: string | null
): boolean {
  if (id && provenance.ids.has(id.trim().toLowerCase())) {
    return true;
  }
  const cleanName = (name ?? '').trim().toLowerCase();
  if (!cleanName) return false;
  if (provenance.names.has(cleanName)) return true;
  for (const known of provenance.names) {
    if (known.length >= 8 && (cleanName.includes(known) || known.includes(cleanName))) {
      return true;
    }
  }
  return false;
}

interface CandidateReadAction {
  key: string;
  name: string;
  isSummary: boolean;
  compiledProps?: Record<string, { type: string; required: boolean }>;
  requiredPropKeys: string[];
}

export class AppLiveDashboardService {
  private buildGenerativeUi(input: {
    appKey: string;
    displayName: string;
    status: AppLiveDashboardPayload['status'];
    statusSummary: string;
    liveItems: AppLiveDashboardItem[];
    pendingCount: number;
    activeRules: number;
    monetaryKpis: Array<{ label: string; value: string }>;
    fetchAction?: { actionKey: string; inputs: Record<string, unknown> };
    writeAction?: { key: string; name: string };
    skillSummary?: string;
  }): AppLiveGenerativeUi {
    const statusMetric =
      input.status === 'ACTIVE'
        ? { label: 'Connected', value: '', tone: 'success' as const }
        : input.status === 'NEEDS_ATTENTION'
          ? { label: 'Needs Attention', value: '', tone: 'warning' as const }
          : { label: 'Offline', value: '', tone: 'warning' as const };

    const metrics: Array<{ label: string; value: string; tone?: 'default' | 'success' | 'warning' }> = [
      statusMetric,
      {
        label: input.liveItems.length > 0 ? 'Live Items' : 'Pending',
        value: String(
          input.liveItems.length > 0 ? input.liveItems.length : input.pendingCount
        )
      }
    ];
    if (input.monetaryKpis[0]) {
      metrics.push({
        label: trimWords(input.monetaryKpis[0].label, 2) ?? 'Value',
        value: input.monetaryKpis[0].value
      });
    }
    metrics.push({ label: 'Active Rules', value: String(input.activeRules) });

    const rows: AppLiveGenerativeRow[] = [];
    const analyzePrompt = `[Analyze Connected App / Task] Analyze ${input.displayName} (${input.appKey}) live state and tell me enna poitu iruku and ena ena mathanum.`;

    if (input.pendingCount > 0) {
      rows.push({
        id: 'pending-actions',
        icon: 'alert',
        title: 'Pending Action',
        subtitle: 'Waiting for your approval',
        badge: `${input.pendingCount} pending`,
        tone: 'warning',
        actionLabel: `Review (${input.pendingCount})`,
        actionPrompt: `Review my pending ${input.displayName} actions`
      });
    }

    for (const item of input.liveItems.slice(0, 3)) {
      const toggle = item.toggleAction;
      const tone: AppLiveGenerativeRow['tone'] =
        item.statusTone === 'success'
          ? 'success'
          : item.statusTone === 'warning'
            ? 'warning'
            : 'default';
      const badge = trimWords(item.statusBadge, 2);
      rows.push({
        id: item.id,
        icon: 'chart',
        title: trimWords(item.title, 5) ?? 'Live Record',
        ...(trimWords(item.subtitle, 6) ? { subtitle: trimWords(item.subtitle, 6) } : {}),
        ...(badge ? { badge } : {}),
        tone,
        ...(toggle
          ? {
              actionLabel: 'Toggle',
              liveAction: {
                actionKey: toggle.actionKey,
                inputs: toggle.inputs ?? {
                  campaignId: toggle.targetId,
                  id: toggle.targetId,
                  status: toggle.currentState === 'ACTIVE' ? 'PAUSED' : 'ACTIVE'
                }
              }
            }
          : input.fetchAction
            ? {
                actionLabel: 'Fetch',
                liveAction: {
                  actionKey: input.fetchAction.actionKey,
                  inputs: input.fetchAction.inputs
                }
              }
            : { actionLabel: 'Review', actionPrompt: analyzePrompt })
      });
    }

    if (rows.length === 0) {
      rows.push({
        id: 'account-summary',
        icon: 'chart',
        title: 'Account Summary',
        ...(trimWords(input.statusSummary, 6)
          ? { subtitle: trimWords(input.statusSummary, 6) }
          : {}),
        ...(input.fetchAction
          ? {
              actionLabel: 'Fetch',
              liveAction: {
                actionKey: input.fetchAction.actionKey,
                inputs: input.fetchAction.inputs
              }
            }
          : { actionLabel: 'Review', actionPrompt: analyzePrompt })
      });
    }

    const callout: AppLiveGenerativeBlock | null =
      input.status === 'NEEDS_ATTENTION'
        ? {
            kind: 'callout',
            text: `${input.displayName} is paused. Re-enable it to resume live sync.`,
            tone: 'warning',
            actionLabel: 'Fix Now',
            actionPrompt: `Turn ${input.displayName} back on`
          }
        : input.pendingCount > 0
          ? {
              kind: 'callout',
              text: `${input.pendingCount} action(s) waiting for approval. Review to continue.`,
              tone: 'warning',
              actionLabel: 'Review',
              actionPrompt: `Review my pending ${input.displayName} actions`
            }
          : null;

    const primaryButton = input.writeAction
      ? {
          label: trimWords(input.writeAction.name, 2) ?? 'Run Action',
          prompt: `Use ${input.displayName} to run "${input.writeAction.name}" (${input.writeAction.key})`,
          primary: true
        }
      : { label: 'Analyze App', prompt: analyzePrompt, primary: true };

    const subtitle = trimWords(
      [input.statusSummary, input.skillSummary].filter(Boolean).join(' · '),
      10
    );

    return {
      surfaceId: `app_dashboard_${input.appKey}`,
      title: trimWords(input.displayName, 5) ?? 'App Dashboard',
      ...(subtitle ? { subtitle } : {}),
      blocks: [
        { kind: 'metrics', items: metrics.slice(0, 4) },
        ...(callout ? [callout] : []),
        { kind: 'rows', items: rows.slice(0, 4) },
        {
          kind: 'actions',
          buttons: [
            primaryButton,
            {
              label: 'Automate',
              prompt: `Create a 24/7 automation with ${input.displayName}`
            }
          ]
        }
      ]
    };
  }

  private async buildInternalAppDashboard(
    tenantId: string,
    appKey: string
  ): Promise<AppLiveDashboardPayload> {
    const displayName = INTERNAL_APP_LABELS[appKey] ?? 'Direct UPI';
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const pendingStatuses = [
      InvoiceStatus.SENT,
      InvoiceStatus.OVERDUE,
      InvoiceStatus.PARTIALLY_PAID
    ];

    const [duesAgg, collectedAgg, recentInvoices, pendingCount, automationRows] =
      await Promise.all([
        prisma.invoice.aggregate({
          where: { tenantId, status: { in: pendingStatuses } },
          _sum: { totalPaise: true },
          _count: { id: true }
        }),
        prisma.invoice.aggregate({
          where: {
            tenantId,
            status: InvoiceStatus.PAID,
            paidMarkedAt: { gte: startOfToday }
          },
          _sum: { totalPaise: true },
          _count: { id: true }
        }),
        prisma.invoice.findMany({
          where: { tenantId, status: { in: pendingStatuses } },
          orderBy: [{ dueDate: 'asc' }, { createdAt: 'desc' }],
          take: 3,
          include: { lead: { select: { contactName: true } } }
        }),
        prisma.pendingAgentAction.count({
          where: {
            tenantId,
            appKey: { in: UPI_APP_VARIANTS },
            status: 'PENDING'
          }
        }),
        prisma.automationRule.findMany({
          where: {
            tenantId,
            OR: [
              { triggerAppKey: { in: UPI_APP_VARIANTS } },
              { actionAppKey: { in: UPI_APP_VARIANTS } }
            ]
          },
          select: { isActive: true }
        })
      ]);

    const pendingDuesPaise = duesAgg._sum.totalPaise ?? 0n;
    const dueInvoicesCount = duesAgg._count.id;
    const collectedTodayPaise = collectedAgg._sum.totalPaise ?? 0n;
    const collectedTodayCount = collectedAgg._count.id;
    const activeRules = automationRows.filter((r) => r.isActive).length;
    const skillSummary = summarizeSkillMatches(appKey, 'upi payment recovery dues');

    const statusSummary = `${dueInvoicesCount} pending invoice${
      dueInvoicesCount === 1 ? '' : 's'
    } · ${formatPaiseToInr(pendingDuesPaise)} dues · ${formatPaiseToInr(
      collectedTodayPaise
    )} collected today`;

    const rows: AppLiveGenerativeRow[] = [
      {
        id: 'pending-dues',
        icon: 'wallet',
        title: 'Pending UPI Dues',
        subtitle: `${dueInvoicesCount} invoice${
          dueInvoicesCount === 1 ? '' : 's'
        } · ${formatPaiseToInr(pendingDuesPaise)}`,
        badge: dueInvoicesCount > 0 ? `${dueInvoicesCount} due` : 'Clear',
        tone: dueInvoicesCount > 0 ? 'warning' : 'success',
        actionLabel: dueInvoicesCount > 0 ? `Review (${dueInvoicesCount})` : 'Review',
        actionPrompt: 'Show my pending UPI dues and recovery status'
      },
      {
        id: 'send-payment-link',
        icon: 'receipt',
        title: 'Send Payment Link',
        subtitle: 'Collect dues instantly over UPI',
        actionLabel: 'Send',
        actionPrompt: 'Send a UPI payment link to a pending customer'
      },
      ...recentInvoices.map((invoice) => ({
        id: `invoice-${invoice.id}`,
        icon: 'receipt' as const,
        title: invoice.invoiceNumber,
        subtitle: `${invoice.lead.contactName} · ${formatPaiseToInr(invoice.totalPaise)}`,
        badge: invoice.status.replace(/_/g, ' '),
        tone: 'warning' as const,
        actionLabel: 'Send',
        actionPrompt: `Send a UPI payment link for invoice ${invoice.invoiceNumber} to ${invoice.lead.contactName}`
      })),
      {
        id: 'auto-recovery',
        icon: 'bell',
        title: 'Auto Recovery',
        subtitle: `${activeRules} active automation${activeRules === 1 ? '' : 's'}`,
        badge: activeRules > 0 ? 'On' : 'Off',
        tone: activeRules > 0 ? 'success' : 'default',
        actionLabel: 'Toggle',
        actionPrompt:
          activeRules > 0
            ? 'Pause my UPI auto-recovery automation'
            : 'Turn on UPI auto-recovery automation'
      }
    ];

    const callout: AppLiveGenerativeBlock | null =
      pendingCount > 0
        ? {
            kind: 'callout',
            text: `${pendingCount} bot action(s) waiting for approval.`,
            tone: 'warning',
            actionLabel: 'Review',
            actionPrompt: 'Review my pending UPI bot actions'
          }
        : dueInvoicesCount > 0
          ? {
              kind: 'callout',
              text: `${dueInvoicesCount} invoice(s) pending · recover faster with a payment link.`,
              tone: 'info',
              actionLabel: 'Recover',
              actionPrompt: 'Recover all my pending UPI dues automatically'
            }
          : null;

    const syncedAt = new Date().toISOString();

    return {
      appKey,
      displayName,
      category: 'COMMERCE',
      logoUrl: null,
      status: 'ACTIVE',
      statusSummary,
      syncedAt,
      kpis: [
        { label: 'Pending Dues', value: formatPaiseToInr(pendingDuesPaise), tone: 'warning' },
        { label: 'Due Invoices', value: String(dueInvoicesCount) },
        {
          label: 'Collected Today',
          value: formatPaiseToInr(collectedTodayPaise),
          subtext: `${collectedTodayCount} paid`,
          tone: 'success'
        },
        { label: '24/7 Rules', value: String(activeRules) }
      ],
      sections: [
        {
          id: 'pending_invoices',
          title: 'Pending UPI Invoices',
          emptyText: 'No pending UPI dues right now.',
          items: recentInvoices.map((invoice) => ({
            id: invoice.id,
            title: invoice.invoiceNumber,
            subtitle: `${invoice.lead.contactName} · ${formatPaiseToInr(invoice.totalPaise)}`,
            statusBadge: invoice.status.replace(/_/g, ' '),
            statusTone: 'warning'
          }))
        }
      ],
      recentExecutions: recentInvoices.map((invoice) => ({
        id: invoice.id,
        title: `Invoice ${invoice.invoiceNumber}`,
        status: invoice.status,
        timestamp: invoice.createdAt.toISOString(),
        detail: `${invoice.lead.contactName} · ${formatPaiseToInr(invoice.totalPaise)}`
      })),
      quickPrompts: [
        {
          label: 'Send Payment Link',
          prompt: 'Send a UPI payment link to a pending customer'
        },
        {
          label: 'Recover Dues',
          prompt: 'Recover all my pending UPI dues automatically'
        }
      ],
      generativeUi: {
        surfaceId: `app_dashboard_${appKey}`,
        title: displayName,
        ...(trimWords(
          [statusSummary, skillSummary].filter(Boolean).join(' · '),
          10
        )
          ? { subtitle: trimWords([statusSummary, skillSummary].filter(Boolean).join(' · '), 10) }
          : {}),
        blocks: [
          {
            kind: 'metrics',
            items: [
              { label: 'Connected', value: '', tone: 'success' },
              { label: 'Pending Dues', value: formatPaiseToInr(pendingDuesPaise) },
              { label: 'Due Invoices', value: String(dueInvoicesCount) },
              { label: 'Collected Today', value: formatPaiseToInr(collectedTodayPaise) }
            ]
          },
          ...(callout ? [callout] : []),
          { kind: 'rows', items: rows.slice(0, 4) },
          {
            kind: 'actions',
            buttons: [
              {
                label: 'Send Link',
                prompt: 'Send a UPI payment link to a pending customer',
                primary: true
              },
              {
                label: 'Recover All',
                prompt: 'Recover all my pending UPI dues automatically'
              }
            ]
          }
        ]
      }
    };
  }

  /** Same surface for a tenant MCP server, built from its discovered tool schemas and run history. */
  private async buildMcpServerDashboard(tenantId: string, serverId: string): Promise<AppLiveDashboardPayload> {
    const appKey = mcpAppKey(serverId);
    const servers = await mcpManager.listServers(tenantId);
    const server = servers.find((s) => s.id === serverId);
    if (!server) {
      throw AppError.notFound('MCP server not found', 'MCP_SERVER_NOT_FOUND');
    }

    const [pendingRows, executions, rules] = await Promise.all([
      prisma.pendingAgentAction.findMany({
        where: { tenantId, appKey, status: 'PENDING' },
        orderBy: { createdAt: 'desc' },
        take: 10
      }),
      listRecentExecutions({ tenantId, appKey, limit: 15 }),
      prisma.automationRule.count({
        where: { tenantId, isActive: true, OR: [{ triggerAppKey: appKey }, { actionAppKey: appKey }] }
      })
    ]);

    const tools = server.tools;
    const failures = executions.filter((e) => e.status === 'FAILED');
    const lastRun = executions[0];
    const unreachable = lastRun?.status === 'FAILED' && lastRun.errorCode === 'MCP_UNREACHABLE';
    const status: AppLiveDashboardPayload['status'] =
      !server.isEnabled ? 'DISCONNECTED' : unreachable || tools.length === 0 ? 'NEEDS_ATTENTION' : 'ACTIVE';
    const analyzePrompt = `[Analyze Connected App / Task] Analyze my ${server.name} MCP server: tools, failures and what to automate`;
    const syncPrompt = `Re-sync the tools of my ${server.name} MCP server`;

    const toolRows: AppLiveGenerativeRow[] = tools.slice(0, 5).map((tool) => ({
      id: `tool-${tool.name}`,
      icon: READ_ACTION_REGEX.test(tool.name) ? 'chart' : 'rocket',
      title: tool.name.replace(/[_-]+/g, ' '),
      subtitle: tool.description,
      badge: `${Object.keys((tool.inputSchema['properties'] as Record<string, unknown> | undefined) ?? {}).length} inputs`,
      actionLabel: READ_ACTION_REGEX.test(tool.name) ? 'Fetch' : 'Run',
      actionPrompt: `Use the ${server.name} MCP tool "${tool.name}" for my business`
    }));
    const pendingRow: AppLiveGenerativeRow[] = pendingRows.length
      ? [
          {
            id: 'pending',
            icon: 'bell',
            title: 'Pending approvals',
            subtitle: 'Waiting for your OK',
            badge: `${pendingRows.length} pending`,
            tone: 'warning',
            actionLabel: `Review (${pendingRows.length})`,
            actionPrompt: `Show my pending ${server.name} approvals`
          }
        ]
      : [];

    const blocks: AppLiveGenerativeBlock[] = [
      {
        kind: 'metrics',
        items: [
          status === 'ACTIVE'
            ? { label: 'Connected', value: '', tone: 'success' }
            : { label: status === 'DISCONNECTED' ? 'Disabled' : 'Check server', value: '', tone: 'warning' },
          { label: 'Tools', value: String(tools.length) },
          { label: 'Rules', value: String(rules) },
          { label: 'Failed', value: String(failures.length), tone: failures.length ? 'warning' : 'default' }
        ]
      }
    ];
    if (unreachable || tools.length === 0) {
      blocks.push({
        kind: 'callout',
        text: unreachable
          ? `${server.name} did not respond on the last run.`
          : `${server.name} has no tools synced yet.`,
        tone: 'warning',
        actionLabel: unreachable ? 'Retry Now' : 'Sync',
        actionPrompt: syncPrompt
      });
    }
    if (pendingRow.length || toolRows.length) {
      blocks.push({ kind: 'rows', items: [...pendingRow, ...toolRows] });
    }
    blocks.push({
      kind: 'actions',
      buttons: [
        { label: 'Analyze Server', prompt: analyzePrompt, primary: true },
        { label: 'Sync Tools', prompt: syncPrompt }
      ]
    });

    return {
      appKey,
      displayName: server.name,
      category: 'MCP Server',
      logoUrl: null,
      status,
      statusSummary:
        status === 'ACTIVE'
          ? `${tools.length} tools ready on ${server.name}.`
          : status === 'DISCONNECTED'
            ? `${server.name} is disabled.`
            : `${server.name} needs attention.`,
      syncedAt: new Date().toISOString(),
      kpis: [
        { label: 'Tools', value: String(tools.length) },
        { label: 'Pending', value: String(pendingRows.length), tone: pendingRows.length ? 'warning' : 'default' },
        { label: 'Failed runs', value: String(failures.length), tone: failures.length ? 'warning' : 'default' }
      ],
      sections: [
        {
          id: 'tools',
          title: 'Tools',
          emptyText: 'No tools discovered yet. Sync the server to load them.',
          items: tools.slice(0, 20).map((tool) => ({
            id: tool.name,
            title: tool.name,
            subtitle: trimWords(tool.description, 12)
          }))
        }
      ],
      recentExecutions: executions.map((e) => ({
        id: e.id,
        title: e.actionKey,
        status: e.status,
        timestamp: e.createdAt.toISOString(),
        ...(e.hint ? { detail: e.hint } : {})
      })),
      quickPrompts: [
        { label: 'Analyze server', prompt: analyzePrompt },
        { label: 'Sync tools', prompt: syncPrompt }
      ],
      generativeUi: {
        surfaceId: `app_dashboard_${appKey}`,
        title: server.name,
        subtitle: `${tools.length} tools · MCP server`,
        blocks
      }
    };
  }

  async getAppLiveDashboard(
    tenantId: string,
    rawAppKey: string,
    options?: { refresh?: boolean }
  ): Promise<AppLiveDashboardPayload> {
    const cacheKey = dashboardCacheKey(tenantId, rawAppKey);
    if (!options?.refresh) {
      const cached = dashboardCache.get(cacheKey);
      if (cached && Date.now() - cached.cachedAt < DASHBOARD_CACHE_TTL_MS) {
        return cached.payload;
      }
    }

    await ensureEngineTablesOnce();

    const cacheResolved = (built: AppLiveDashboardPayload): AppLiveDashboardPayload => {
      const payload = { ...built, generativeUi: enforceGenerativeUiCopy(built.generativeUi) };
      dashboardCache.set(cacheKey, { cachedAt: Date.now(), payload });
      return payload;
    };

    if (rawAppKey.startsWith(MCP_APP_KEY_PREFIX)) {
      return cacheResolved(await this.buildMcpServerDashboard(tenantId, rawAppKey.slice(MCP_APP_KEY_PREFIX.length)));
    }

    const internalAppKey = resolveInternalAppKey(rawAppKey);
    if (internalAppKey) {
      return cacheResolved(await this.buildInternalAppDashboard(tenantId, internalAppKey));
    }

    const catalog = await universalIntegrations.listTenantCatalog(tenantId);
    const reqNorm = rawAppKey.trim().toLowerCase();
    const reqCanonical = reqNorm.replace(/-/g, '_');

    const catalogEntry = catalog.find(
      (c) =>
        c.appKey.toLowerCase() === reqNorm ||
        c.appKey.toLowerCase().replace(/-/g, '_') === reqCanonical
    );
    if (!catalogEntry) {
      throw AppError.notFound(`Integration "${rawAppKey}" not found`, 'UNKNOWN_INTEGRATION');
    }

    const appVariants = Array.from(
      new Set([
        catalogEntry.appKey,
        catalogEntry.appKey.toLowerCase(),
        reqCanonical,
        reqCanonical.replace(/_/g, '-')
      ])
    );

    const [pendingRows, executedRows, automationRows] = await Promise.all([
      prisma.pendingAgentAction.findMany({
        where: {
          tenantId,
          appKey: { in: appVariants }
        },
        orderBy: { createdAt: 'desc' },
        take: 15
      }),
      prisma.pendingAgentAction.findMany({
        where: {
          tenantId,
          appKey: { in: appVariants },
          status: 'EXECUTED'
        },
        orderBy: { resolvedAt: 'desc' },
        take: 50,
        select: { id: true, payloadJson: true, resultJson: true }
      }),
      prisma.automationRule.findMany({
        where: {
          tenantId,
          OR: [
            { triggerAppKey: { in: appVariants } },
            { actionAppKey: { in: appVariants } }
          ]
        },
        orderBy: { updatedAt: 'desc' },
        take: 15
      })
    ]);

    const jeenuProvenance = collectJeenuProvenance(executedRows, automationRows);

    const recentExecutions: AppLiveDashboardPayload['recentExecutions'] = pendingRows.map((row) => ({
      id: row.id,
      title: row.actionKey.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      status: row.status,
      timestamp: (row.resolvedAt ?? row.createdAt).toISOString(),
      detail: summarizePayload(row.payloadJson)
    }));

    const syncedAt = new Date().toISOString();

    if (!catalogEntry.connected) {
      return cacheResolved({
        appKey: catalogEntry.appKey,
        displayName: catalogEntry.displayName,
        category: catalogEntry.category,
        logoUrl: catalogEntry.logoUrl ?? null,
        status: 'DISCONNECTED',
        statusSummary: `${catalogEntry.displayName} is disconnected. Connect it to view live activity.`,
        syncedAt,
        kpis: [
          { label: 'Status', value: 'Offline', tone: 'warning' },
          { label: 'Available Actions', value: String(catalogEntry.actions.length) }
        ],
        sections: [
          {
            id: 'rules',
            title: '24/7 Automations',
            emptyText: `Connect ${catalogEntry.displayName} to enable automated workflows.`,
            items: []
          }
        ],
        recentExecutions,
        quickPrompts: [
          {
            label: `Connect ${catalogEntry.displayName}`,
            prompt: `Connect my ${catalogEntry.displayName} account`
          }
        ],
        generativeUi: {
          surfaceId: `app_dashboard_${catalogEntry.appKey}`,
          title: trimWords(catalogEntry.displayName, 5) ?? 'App Dashboard',
          subtitle: 'Connect to unlock live sync',
          blocks: [
            {
              kind: 'metrics',
              items: [
                { label: 'Offline', value: '', tone: 'warning' },
                { label: 'Actions', value: String(catalogEntry.actions.length) },
                { label: 'Active Rules', value: '0' }
              ]
            },
            {
              kind: 'callout',
              text: `${catalogEntry.displayName} is offline. Connect to unlock live sync.`,
              tone: 'warning',
              actionLabel: 'Fix Now',
              actionPrompt: `Connect my ${catalogEntry.displayName} account`
            },
            {
              kind: 'rows',
              items: [
                {
                  id: 'connect-account',
                  icon: 'alert',
                  title: 'Connect Account',
                  subtitle: 'Needs credentials to start sync',
                  tone: 'warning',
                  actionLabel: 'Fix Now',
                  actionPrompt: `Connect my ${catalogEntry.displayName} account`
                }
              ]
            },
            {
              kind: 'actions',
              buttons: [
                {
                  label: 'Connect Now',
                  prompt: `Connect my ${catalogEntry.displayName} account`,
                  primary: true
                },
                {
                  label: 'Browse Apps',
                  prompt: `Show me apps like ${catalogEntry.displayName}`
                }
              ]
            }
          ]
        }
      });
    }

    const baseStatus: AppLiveDashboardPayload['status'] =
      catalogEntry.skillEnabled === false ? 'NEEDS_ATTENTION' : 'ACTIVE';

    // Discover toggle action generically across piece actions (curated or compiled)
    const detectedToggleAction = catalogEntry.actions.find((a) => TOGGLE_ACTION_REGEX.test(a.key));

    // Build generic list of candidate read actions from piece adapter + compiled catalog
    const resolvedPiece = universalIntegrations.resolvePiece(catalogEntry.appKey);
    const compiledMeta = getCompiledPieceMeta(catalogEntry.appKey);

    const candidates: CandidateReadAction[] = [];
    const seenKeys = new Set<string>();

    const registerCandidate = (key: string, name: string, requiredPropKeys: string[], compiledProps?: Record<string, { type: string; required: boolean }>) => {
      if (seenKeys.has(key) || !READ_ACTION_REGEX.test(key)) return;
      seenKeys.add(key);
      candidates.push({
        key,
        name,
        isSummary: SUMMARY_ACTION_REGEX.test(key),
        compiledProps,
        requiredPropKeys
      });
    };

    if (resolvedPiece?.kind === 'curated') {
      for (const a of resolvedPiece.piece.actions) {
        const requiredKeys: string[] = [];
        for (const [k, field] of Object.entries(a.inputSchema.shape)) {
          if (field && typeof (field as { isOptional?: () => boolean }).isOptional === 'function') {
            if (!(field as { isOptional: () => boolean }).isOptional()) {
              requiredKeys.push(k);
            }
          }
        }
        registerCandidate(a.key, a.name, requiredKeys);
      }
    }

    for (const cAct of compiledMeta?.actions ?? []) {
      const reqProps = Object.entries(cAct.props)
        .filter(([, p]) => p && p.required && p.type !== 'MARKDOWN')
        .map(([k]) => k);
      registerCandidate(cAct.key, cAct.name, reqProps, cAct.props as Record<string, { type: string; required: boolean }>);
    }

    // Prioritize: zero-required-prop actions first, summary actions before list actions, or single dropdown auto-resolvable
    const zeroPropSummary = candidates.find((c) => c.isSummary && c.requiredPropKeys.length === 0);
    const zeroPropLists = candidates.filter((c) => !c.isSummary && c.requiredPropKeys.length === 0);
    const dropdownResolvableLists = candidates.filter(
      (c) =>
        !c.isSummary &&
        c.requiredPropKeys.length === 1 &&
        c.compiledProps?.[c.requiredPropKeys[0]!]?.type === 'DROPDOWN'
    );

    const chosenActions: Array<{ candidate: CandidateReadAction; inputs: Record<string, unknown> }> = [];
    if (zeroPropSummary) {
      chosenActions.push({ candidate: zeroPropSummary, inputs: {} });
    }
    if (zeroPropLists.length > 0) {
      chosenActions.push({ candidate: zeroPropLists[0]!, inputs: {} });
    } else if (dropdownResolvableLists.length > 0) {
      const targetList = dropdownResolvableLists[0]!;
      const propKey = targetList.requiredPropKeys[0]!;
      try {
        const optRes = await Promise.race([
          universalIntegrations.resolvePropOptions(
            tenantId,
            catalogEntry.appKey,
            targetList.key,
            propKey,
            {}
          ),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500))
        ]);
        const firstVal = optRes?.options?.[0]?.value;
        if (firstVal !== undefined && firstVal !== null && firstVal !== '') {
          chosenActions.push({ candidate: targetList, inputs: { [propKey]: firstVal } });
        }
      } catch {
        // Skip optional dropdown probe failure cleanly
      }
    }

    // Execute up to 2 selected read actions concurrently with 4s timeout guard
    const probedResults: Array<{ action: CandidateReadAction; payload: Record<string, unknown> }> = [];
    if (chosenActions.length > 0) {
      const settled = await Promise.allSettled(
        chosenActions.slice(0, 2).map(async ({ candidate, inputs }) => {
          const out = await Promise.race([
            executeUnifiedAction({
              tenantId,
              appKey: catalogEntry.appKey,
              actionKey: candidate.key,
              rawProps: inputs,
              source: 'DASHBOARD'
            }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000))
          ]);
          if (out && typeof out === 'object') {
            return { action: candidate, payload: out };
          }
          return null;
        })
      );
      for (const item of settled) {
        if (item.status === 'fulfilled' && item.value) {
          probedResults.push(item.value);
        }
      }
    }

    let adapterStatusSummary: string | null = null;
    let adapterKpis: AppLiveDashboardKpi[] = [];
    let extractedMonetaryKpis: Array<{ label: string; value: string }> = [];
    let primarySectionTitle = `Live ${catalogEntry.displayName} Activity`;
    const liveItems: AppLiveDashboardItem[] = [];

    for (const { action, payload } of probedResults) {
      if (typeof payload['statusSummary'] === 'string' && payload['statusSummary'].trim()) {
        adapterStatusSummary = payload['statusSummary'].trim();
      }
      if (typeof payload['sectionTitle'] === 'string' && payload['sectionTitle'].trim()) {
        primarySectionTitle = payload['sectionTitle'].trim();
      }

      if (Array.isArray(payload['kpis']) && payload['kpis'].length > 0 && adapterKpis.length === 0) {
        adapterKpis = (payload['kpis'] as Array<Record<string, unknown>>)
          .filter((k) => k && typeof k['label'] === 'string' && typeof k['value'] === 'string')
          .slice(0, 4)
          .map((k) => ({
            label: String(k['label']),
            value: String(k['value']),
            ...(typeof k['subtext'] === 'string' ? { subtext: k['subtext'] } : {}),
            tone:
              k['tone'] === 'success' || k['tone'] === 'warning' || k['tone'] === 'default'
                ? k['tone']
                : 'default'
          }));
      }

      if (extractedMonetaryKpis.length === 0) {
        const topCurrency = typeof payload['currency'] === 'string' ? payload['currency'] : 'INR';
        const mon = extractMonetaryMetrics(payload, topCurrency, 2);
        if (mon.length > 0) {
          extractedMonetaryKpis = mon.map((m) => ({ label: m.label, value: m.value }));
        }
      }

      const rows = extractArrayItems(payload).slice(0, 20);
      if (rows.length > 0 && liveItems.length === 0) {
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i]!;
          const id = String(row['id'] ?? row['key'] ?? row['uuid'] ?? `${action.key}-${i}`);
          const itemTitle = String(
            row['title'] ??
              row['name'] ??
              row['subject'] ??
              row['contactName'] ??
              row['email'] ??
              row['caption'] ??
              `Item #${i + 1}`
          ).slice(0, 95);
          const subtitle =
            typeof row['subtitle'] === 'string' && row['subtitle'].trim()
              ? row['subtitle'].trim()
              : summarizePayload(row);
          const rawStatus =
            typeof row['effective_status'] === 'string'
              ? row['effective_status']
              : typeof row['status'] === 'string'
                ? row['status']
                : typeof row['media_type'] === 'string'
                  ? row['media_type']
                  : undefined;

          const rowCurrency = typeof row['currency'] === 'string' ? row['currency'] : 'INR';
          const metrics: Array<{ label: string; value: string }> = [];

          if (typeof row['budget'] === 'string' && row['budget'].trim()) {
            metrics.push({ label: 'Budget', value: row['budget'].trim() });
          } else {
            const mon = extractMonetaryMetrics(row, rowCurrency, 2);
            for (const m of mon) {
              metrics.push({ label: m.label, value: m.value });
            }
          }
          if (typeof row['spend'] === 'number' && !metrics.some((m) => /spend/i.test(m.label))) {
            metrics.push({ label: 'Spent', value: formatMoneyMajor(row['spend'], rowCurrency) });
          }
          if (typeof row['clicks'] === 'number' && typeof row['reach'] === 'number' && (row['clicks'] > 0 || row['reach'] > 0)) {
            metrics.push({
              label: 'Clicks / Reach',
              value: `${row['clicks']} / ${Number(row['reach']).toLocaleString('en-IN')}`
            });
          } else if (metrics.length < 3 && id.length >= 6 && !id.startsWith(`${action.key}-`)) {
            metrics.push({ label: 'ID', value: `...${id.slice(-6)}` });
          }

          const rawToggleState =
            typeof row['status'] === 'string'
              ? row['status'].toUpperCase()
              : typeof rawStatus === 'string'
                ? rawStatus.toUpperCase()
                : '';
          const toggleAction =
            detectedToggleAction && (rawToggleState === 'ACTIVE' || rawToggleState === 'PAUSED')
              ? {
                  actionKey: detectedToggleAction.key,
                  targetId: id,
                  currentState: rawToggleState as 'ACTIVE' | 'PAUSED',
                  inputs: toggleInputsFor(
                    compiledMeta?.actions.find((a) => a.key === detectedToggleAction.key)?.props,
                    id,
                    rawToggleState === 'ACTIVE' ? 'PAUSED' : 'ACTIVE'
                  )
                }
              : undefined;

          liveItems.push({
            id,
            title: itemTitle,
            ...(subtitle ? { subtitle } : {}),
            ...(rawStatus ? { statusBadge: rawStatus, statusTone: resolveStatusTone(rawStatus) } : {}),
            createdByJeenu: isCreatedByJeenu(jeenuProvenance, id, itemTitle),
            ...(metrics.length > 0 ? { metrics: metrics.slice(0, 3) } : {}),
            ...(toggleAction ? { toggleAction } : {})
          });
        }
      }
    }

    // Fallback monetary inspection from latest executed action logs
    if (adapterKpis.length === 0 && extractedMonetaryKpis.length === 0) {
      for (const ex of executedRows) {
        const fromExec = [
          ...extractMonetaryMetrics(ex.resultJson, 'INR', 2),
          ...extractMonetaryMetrics(ex.payloadJson, 'INR', 2)
        ];
        if (fromExec.length > 0) {
          extractedMonetaryKpis = fromExec.slice(0, 2).map((m) => ({ label: m.label, value: m.value }));
          break;
        }
      }
    }

    const totalRuns = automationRows.reduce((sum, r) => sum + r.runCount, 0);
    const activeRules = automationRows.filter((r) => r.isActive).length;

    const statusSummary =
      adapterStatusSummary ??
      (liveItems.length > 0
        ? `Synced ${liveItems.length} live items · ${recentExecutions.length} bot actions`
        : recentExecutions.length > 0 || activeRules > 0
          ? `${recentExecutions.length} recent actions · ${activeRules} active automations`
          : `Connected as ${catalogEntry.accountLabel ?? catalogEntry.displayName}`);

    const kpis: AppLiveDashboardKpi[] =
      adapterKpis.length > 0
        ? adapterKpis
        : [
            {
              label: 'Connection',
              value: baseStatus === 'ACTIVE' ? 'Active' : 'Paused',
              subtext: catalogEntry.accountLabel ?? undefined,
              tone: baseStatus === 'ACTIVE' ? 'success' : 'warning'
            },
            extractedMonetaryKpis[0]
              ? {
                  label: extractedMonetaryKpis[0].label,
                  value: extractedMonetaryKpis[0].value,
                  tone: 'success'
                }
              : {
                  label: 'Actions Run',
                  value: String(recentExecutions.length),
                  subtext: `${pendingRows.filter((p) => p.status === 'PENDING').length} pending`
                },
            extractedMonetaryKpis[1]
              ? {
                  label: extractedMonetaryKpis[1].label,
                  value: extractedMonetaryKpis[1].value,
                  tone: 'default'
                }
              : {
                  label: '24/7 Rules',
                  value: String(activeRules),
                  subtext: `${totalRuns} total runs`
                },
            {
              label: 'Capabilities',
              value: String(catalogEntry.actions.length),
              subtext: `${catalogEntry.triggers?.length ?? 0} triggers`
            }
          ];

    const sections: AppLiveDashboardPayload['sections'] = [
      ...(liveItems.length > 0
        ? [
            {
              id: 'live_items',
              title: primarySectionTitle,
              emptyText: `No live items returned from ${catalogEntry.displayName}.`,
              items: liveItems
            }
          ]
        : []),
      {
        id: 'automations',
        title: '24/7 Trigger & Action Workflows',
        emptyText: `No 24/7 workflows set up for ${catalogEntry.displayName} yet. Ask AI below to automate tasks.`,
        items: automationRows.map((rule) => ({
          id: rule.id,
          title: rule.name,
          subtitle: `${rule.triggerAppKey}.${rule.triggerKey} → ${rule.actionAppKey}.${rule.actionKey}`,
          statusBadge: rule.isActive ? `Active (${rule.runCount} runs)` : 'Paused',
          statusTone: rule.isActive ? 'success' : 'muted',
          createdByJeenu: true
        }))
      }
    ];

    const actionQuickPrompts = catalogEntry.actions
      .filter((a) => !TOGGLE_ACTION_REGEX.test(a.key))
      .slice(0, 2)
      .map((a) => ({
        label: a.name.slice(0, 32),
        prompt: `Use ${catalogEntry.displayName} to run "${a.name}" (${a.key})`
      }));

    const pendingCount = pendingRows.filter((p) => p.status === 'PENDING').length;

    const monetaryKpis =
      extractedMonetaryKpis.length > 0
        ? extractedMonetaryKpis
        : adapterKpis
            .filter((k) => (k.tone ?? 'default') !== 'warning')
            .filter((k) => !/connection|status|capabilit|actions run/i.test(k.label))
            .slice(0, 2)
            .map((k) => ({ label: k.label, value: k.value }));

    const fetchAction = chosenActions[0]
      ? {
          actionKey: chosenActions[0].candidate.key,
          inputs: chosenActions[0].inputs
        }
      : undefined;

    const writeAction =
      catalogEntry.actions.find(
        (a) =>
          !READ_ACTION_REGEX.test(a.key) &&
          !TOGGLE_ACTION_REGEX.test(a.key) &&
          /create|send|add|post|publish|generate|schedule|run|update/i.test(a.key)
      ) ??
      catalogEntry.actions.find(
        (a) => !READ_ACTION_REGEX.test(a.key) && !TOGGLE_ACTION_REGEX.test(a.key)
      );

    const skillSummary = summarizeSkillMatches(
      catalogEntry.appKey,
      catalogEntry.displayName
    );

    return cacheResolved({
      appKey: catalogEntry.appKey,
      displayName: catalogEntry.displayName,
      category: catalogEntry.category,
      logoUrl: catalogEntry.logoUrl ?? null,
      status: baseStatus,
      statusSummary,
      syncedAt,
      kpis,
      sections,
      recentExecutions,
      quickPrompts: [
        ...actionQuickPrompts,
        {
          label: `Automate ${catalogEntry.displayName}`,
          prompt: `Create a 24/7 automation with ${catalogEntry.displayName}`
        }
      ],
      generativeUi: this.buildGenerativeUi({
        appKey: catalogEntry.appKey,
        displayName: catalogEntry.displayName,
        status: baseStatus,
        statusSummary,
        liveItems,
        pendingCount,
        activeRules,
        monetaryKpis,
        ...(fetchAction ? { fetchAction } : {}),
        ...(writeAction ? { writeAction: { key: writeAction.key, name: writeAction.name } } : {}),
        ...(skillSummary ? { skillSummary } : {})
      })
    });
  }
}

export const appLiveDashboardService = new AppLiveDashboardService();
