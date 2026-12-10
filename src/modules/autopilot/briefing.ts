import { prisma } from '../../config/prisma.js';
import { formatPaiseToInr } from '../../utils/upi.js';
import { istDateAsUtcDate, istStartOfDay } from '../workflows/istTime.js';
import type { AutopilotCardAction } from './autopilot.store.js';

const OPEN_LEAD_STATUSES = ['NEW', 'AI_CHATTING', 'HOT', 'QUALIFIED', 'FOLLOW_UP'] as const;

export interface DailyBriefing {
  title: string;
  body: string;
  actions: AutopilotCardAction[];
  stats: Record<string, number | string>;
}

export async function buildDailyBriefing(tenantId: string, now: Date = new Date()): Promise<DailyBriefing> {
  const yesterdayStart = istStartOfDay(now, -1);
  const todayStart = istStartOfDay(now);
  const today = istDateAsUtcDate(now);

  const [tenant, leadsYesterday, wonYesterday, hotOpen, followUpsDue, overdue, automationSends] =
    await Promise.all([
      prisma.tenant.findUnique({ where: { id: tenantId }, select: { businessName: true } }),
      prisma.lead.count({
        where: { tenantId, createdAt: { gte: yesterdayStart, lt: todayStart } }
      }),
      prisma.lead.aggregate({
        where: { tenantId, status: 'WON', closedAt: { gte: yesterdayStart, lt: todayStart } },
        _count: { id: true },
        _sum: { dealAmountPaise: true }
      }),
      prisma.lead.count({
        where: { tenantId, status: { in: ['HOT', 'QUALIFIED'] } }
      }),
      prisma.lead.count({
        where: {
          tenantId,
          status: { in: [...OPEN_LEAD_STATUSES] },
          nextFollowUpAt: { lt: istStartOfDay(now, 1) }
        }
      }),
      prisma.invoice.aggregate({
        where: { tenantId, status: { in: ['SENT', 'OVERDUE', 'PARTIALLY_PAID'] }, dueDate: { lt: today } },
        _count: { id: true },
        _sum: { totalPaise: true }
      }),
      prisma.workflowStepRun.count({
        where: {
          tenantId,
          status: 'SUCCESS',
          nodeType: { in: ['send_whatsapp', 'ai_message', 'broadcast_whatsapp'] },
          createdAt: { gte: yesterdayStart, lt: todayStart }
        }
      })
    ]);

  const wonRevenue = wonYesterday._sum.dealAmountPaise ?? 0n;
  const overdueTotal = overdue._sum.totalPaise ?? 0n;

  const lines = [
    `Yesterday: ${leadsYesterday} new lead${leadsYesterday === 1 ? '' : 's'}, ${wonYesterday._count.id} sale${wonYesterday._count.id === 1 ? '' : 's'} closed (${formatPaiseToInr(wonRevenue)}).`,
    `Your automations sent ${automationSends} WhatsApp message${automationSends === 1 ? '' : 's'}.`
  ];
  const focus: string[] = [];
  if (hotOpen > 0) focus.push(`call ${hotOpen} hot lead${hotOpen === 1 ? '' : 's'}`);
  if (followUpsDue > 0) focus.push(`${followUpsDue} follow-up${followUpsDue === 1 ? '' : 's'} due`);
  if (overdue._count.id > 0) {
    focus.push(`${formatPaiseToInr(overdueTotal)} overdue across ${overdue._count.id} invoice${overdue._count.id === 1 ? '' : 's'}`);
  }
  lines.push(focus.length > 0 ? `Today's focus: ${focus.join(', ')}.` : 'Nothing urgent today. Jeenu is watching your leads.');

  const actions: AutopilotCardAction[] = [];
  if (hotOpen > 0) {
    actions.push({ id: 'hot', label: 'Show hot leads', type: 'OPEN_SCREEN', screen: 'Leads' });
  }
  if (overdue._count.id > 0) {
    actions.push({ id: 'dues', label: 'Show overdue dues', type: 'CHAT', prompt: 'Show my overdue dues' });
  }
  actions.push({ id: 'dismiss', label: 'Got it', type: 'DISMISS' });

  return {
    title: `Good morning${tenant?.businessName ? `, ${tenant.businessName}` : ''}`,
    body: lines.join('\n'),
    actions,
    stats: {
      leadsYesterday,
      wonYesterday: wonYesterday._count.id,
      wonRevenueYesterdayPaise: wonRevenue.toString(),
      hotOpen,
      followUpsDue,
      overdueInvoices: overdue._count.id,
      overduePaise: overdueTotal.toString(),
      automationSends
    }
  };
}
