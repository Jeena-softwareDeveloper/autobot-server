import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { formatPaiseToInr } from '../../utils/upi.js';
import { getCompiledPieceMeta } from '../engine/compiledPieceLoader.js';
import { getEnginePiece } from '../engine/pieces/index.js';
import { executeUnifiedAction } from '../engine/unifiedExecutor.js';
import { universalIntegrations } from '../engine/universalIntegrations.js';
import { istDateAsUtcDate, istParts } from '../workflows/istTime.js';
import { workflowEngine } from '../workflows/workflowEngine.js';
import { ensureWorkflowTablesOnce } from '../workflows/workflow.schema.js';
import type { AutonomyTier } from './autonomyPolicy.js';
import type { AutopilotCardAction } from './autopilot.store.js';

const HOT_LEAD_UNCALLED_MINUTES = 30;
const ZERO_LEAD_SPEND_THRESHOLD = 500;
const CPL_SPIKE_MIN_SPEND = 1000;
const CPL_SPIKE_MULTIPLIER = 3;
const TOKEN_EXPIRY_WARNING_MS = 7 * 24 * 60 * 60 * 1000;

/** A detector finding. `approval` asks the service to create a PendingAgentAction for the one-tap button. */
export interface DetectorDraft {
  priority: number;
  kind: string;
  tier: AutonomyTier;
  title: string;
  body: string;
  dedupeKey: string;
  subjectId?: string;
  actions?: AutopilotCardAction[];
  approval?: { appKey: string; actionKey: string; payload: Record<string, unknown>; summary: string };
}

function weekKey(now: Date): string {
  const p = istParts(now);
  const start = new Date(Date.UTC(p.year, 0, 1));
  const day = Math.floor((Date.UTC(p.year, p.month - 1, p.day) - start.getTime()) / 86_400_000);
  return `${p.year}-w${Math.floor(day / 7)}`;
}

export async function detectHotLeadsUncalled(tenantId: string, now: Date): Promise<DetectorDraft[]> {
  const leads = await prisma.lead.findMany({
    where: {
      tenantId,
      status: { in: ['QUALIFIED', 'HOT'] },
      lastOutcome: null,
      updatedAt: {
        lt: new Date(now.getTime() - HOT_LEAD_UNCALLED_MINUTES * 60_000),
        gt: new Date(now.getTime() - 48 * 60 * 60_000)
      },
      activities: { none: { activityType: 'CALL_LOG' } }
    },
    orderBy: { updatedAt: 'desc' },
    take: 3,
    select: { id: true, contactName: true, contactPhone: true, aiSummary: true }
  });

  return leads.map((lead) => ({
    priority: 1,
    kind: 'HOT_LEAD_UNCALLED',
    tier: 'INFO' as const,
    title: `${lead.contactName} is ready to buy — not called yet`,
    body: lead.aiSummary
      ? `Jeenu qualified this lead on WhatsApp: ${lead.aiSummary.slice(0, 180)}`
      : 'Jeenu qualified this lead on WhatsApp. A call in the next few minutes closes best.',
    dedupeKey: `hot:${lead.id}`,
    subjectId: lead.id,
    actions: [
      { id: 'call', label: 'Call now', type: 'CALL', phone: lead.contactPhone, leadId: lead.id },
      { id: 'open', label: 'Open lead', type: 'OPEN_LEAD', leadId: lead.id },
      { id: 'snooze', label: 'Remind in 2h', type: 'SNOOZE' }
    ]
  }));
}

interface CampaignSnapshot {
  id: string;
  name: string;
  status: string;
  spend: number;
  currency: string;
}

export async function detectAdSpendWaste(tenantId: string, now: Date): Promise<DetectorDraft[]> {
  const metaConnected = await prisma.tenantIntegration.findFirst({
    where: { tenantId, appKey: 'meta_ads', status: 'CONNECTED' },
    select: { id: true }
  });
  if (!metaConnected) return [];

  let campaigns: CampaignSnapshot[] = [];
  try {
    const result = await executeUnifiedAction({
      tenantId,
      appKey: 'meta_ads',
      actionKey: 'list_campaigns',
      rawProps: {},
      source: 'AUTOMATION'
    });
    campaigns = (Array.isArray(result['campaigns']) ? result['campaigns'] : []) as CampaignSnapshot[];
  } catch (err) {
    logger.debug({ err, tenantId }, 'Autopilot ads detector skipped');
    return [];
  }

  const active = campaigns.filter((c) => c.status === 'ACTIVE' && Number(c.spend) > 0);
  if (active.length === 0) return [];

  const leadCounts = await prisma.lead.groupBy({
    by: ['campaignId'],
    where: { tenantId, campaignId: { in: active.map((c) => c.id) } },
    _count: { _all: true }
  });
  const leadsBy = new Map(leadCounts.map((r) => [r.campaignId, r._count._all]));

  const cpls = active
    .map((c) => ({ c, leads: leadsBy.get(c.id) ?? 0 }))
    .filter((x) => x.leads > 0)
    .map((x) => x.c.spend / x.leads)
    .sort((a, b) => a - b);
  const medianCpl = cpls.length > 0 ? cpls[Math.floor(cpls.length / 2)]! : null;

  const drafts: DetectorDraft[] = [];
  for (const campaign of active) {
    const leads = leadsBy.get(campaign.id) ?? 0;
    const spend = Number(campaign.spend) || 0;
    const money = `${campaign.currency === 'INR' ? '₹' : `${campaign.currency} `}${Math.round(spend).toLocaleString('en-IN')}`;
    const pauseApproval = {
      appKey: 'meta_ads',
      actionKey: 'toggle_campaign_status',
      payload: { campaignId: campaign.id, status: 'PAUSED' },
      summary: `Pause Meta campaign “${campaign.name}”`
    };

    if (leads === 0 && spend >= ZERO_LEAD_SPEND_THRESHOLD) {
      drafts.push({
        priority: 2,
        kind: 'AD_SPEND_NO_LEADS',
        tier: 'APPROVAL',
        title: `“${campaign.name}” spent ${money} with 0 leads`,
        body: 'This campaign is burning budget without bringing leads. Pause it now and Jeenu can help relaunch with better targeting.',
        dedupeKey: `ads:zero:${campaign.id}`,
        subjectId: campaign.id,
        approval: pauseApproval
      });
    } else if (
      leads > 0 &&
      medianCpl !== null &&
      cpls.length > 1 &&
      spend >= CPL_SPIKE_MIN_SPEND &&
      spend / leads > medianCpl * CPL_SPIKE_MULTIPLIER
    ) {
      drafts.push({
        priority: 2,
        kind: 'AD_CPL_SPIKE',
        tier: 'APPROVAL',
        title: `“${campaign.name}” cost per lead is ${CPL_SPIKE_MULTIPLIER}× your average`,
        body: `${money} spent for ${leads} lead${leads === 1 ? '' : 's'} (about ₹${Math.round(spend / leads)} each vs ₹${Math.round(medianCpl)} on your other campaigns). Pause it to save budget?`,
        dedupeKey: `ads:cpl:${campaign.id}:${weekKey(now)}`,
        subjectId: campaign.id,
        approval: pauseApproval
      });
    }
  }
  return drafts.slice(0, 2);
}

export async function detectIntegrationHealth(tenantId: string, now: Date): Promise<DetectorDraft[]> {
  const integrations = await prisma.tenantIntegration.findMany({
    where: {
      tenantId,
      OR: [
        { status: 'NEEDS_REAUTH' as never },
        { status: 'CONNECTED', expiresAt: { lt: new Date(now.getTime() + TOKEN_EXPIRY_WARNING_MS) } }
      ]
    },
    select: { appKey: true, accountLabel: true, status: true, expiresAt: true }
  });

  const drafts: DetectorDraft[] = [];
  for (const integration of integrations) {
    if (integration.status === 'CONNECTED') {
      // Safe automatic fix: extend/refresh the token before it lapses.
      const creds = await universalIntegrations.getValidCredentials(tenantId, integration.appKey).catch(() => null);
      if (creds) {
        const refreshed = await prisma.tenantIntegration.findFirst({
          where: { tenantId, appKey: integration.appKey },
          select: { expiresAt: true, status: true }
        });
        if (
          refreshed?.status === 'CONNECTED' &&
          (!refreshed.expiresAt || refreshed.expiresAt.getTime() > now.getTime() + TOKEN_EXPIRY_WARNING_MS)
        ) {
          continue;
        }
      }
    }
    const appName =
      getEnginePiece(integration.appKey)?.displayName ??
      getCompiledPieceMeta(integration.appKey)?.displayName ??
      integration.appKey;
    const expired = integration.status !== 'CONNECTED' || (integration.expiresAt && integration.expiresAt < now);
    drafts.push({
      priority: 3,
      kind: 'INTEGRATION_HEALTH',
      tier: 'INFO',
      title: expired ? `${appName} disconnected — automations paused` : `${appName} login expires soon`,
      body: expired
        ? `Reconnect ${appName} so the automations that use it keep running.`
        : `Jeenu could not extend the ${appName} login automatically. Reconnect in one tap to avoid a break.`,
      dedupeKey: `health:${integration.appKey}:${istParts(now).dateKey}`,
      actions: [
        { id: 'reconnect', label: 'Reconnect', type: 'OPEN_SCREEN', screen: 'Apps' },
        { id: 'dismiss', label: 'Later', type: 'DISMISS' }
      ]
    });
  }
  return drafts;
}

export async function detectOverdueMoney(tenantId: string, now: Date): Promise<DetectorDraft[]> {
  if (await workflowEngine.hasActiveTrigger(tenantId, 'invoice.overdue')) return [];
  const overdue = await prisma.invoice.aggregate({
    where: {
      tenantId,
      status: { in: ['SENT', 'OVERDUE', 'PARTIALLY_PAID'] },
      dueDate: { lt: istDateAsUtcDate(now) }
    },
    _count: { id: true },
    _sum: { totalPaise: true }
  });
  if (overdue._count.id === 0) return [];
  return [
    {
      priority: 4,
      kind: 'OVERDUE_DUES',
      tier: 'INFO',
      title: `${formatPaiseToInr(overdue._sum.totalPaise ?? 0n)} overdue across ${overdue._count.id} invoice${overdue._count.id === 1 ? '' : 's'}`,
      body: 'Connect WhatsApp to switch on automatic dues reminders, or ask Jeenu to send reminders now.',
      dedupeKey: `dues:${weekKey(now)}`,
      actions: [
        { id: 'remind', label: 'Send reminders', type: 'CHAT', prompt: 'Send payment reminders for my overdue invoices' },
        { id: 'dismiss', label: 'Later', type: 'DISMISS' }
      ]
    }
  ];
}

export async function collectDetectorDrafts(tenantId: string, now: Date): Promise<DetectorDraft[]> {
  await ensureWorkflowTablesOnce();
  const results = await Promise.allSettled([
    detectHotLeadsUncalled(tenantId, now),
    detectAdSpendWaste(tenantId, now),
    detectIntegrationHealth(tenantId, now),
    detectOverdueMoney(tenantId, now)
  ]);
  const drafts: DetectorDraft[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled') drafts.push(...result.value);
    else logger.warn({ err: result.reason, tenantId }, 'Autopilot detector failed');
  }
  return drafts.sort((a, b) => a.priority - b.priority);
}
