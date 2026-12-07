import { prisma } from '../../config/prisma.js';

export type QuotaMetric =
  | 'leadScrapesUsed'
  | 'aiRepliesUsed'
  | 'voiceBillsUsed'
  | 'smsSentUsed';

export interface QuotaCheckResult {
  allowed: boolean;
  used: number;
  limit: number;
}

const IST_OFFSET_MS = 330 * 60 * 1000;

const DEFAULT_LIMITS = {
  leadScrapesUsed: 500,
  aiRepliesUsed: 1000,
  voiceBillsUsed: 100,
  smsSentUsed: 200
} as const;

export function getCurrentPeriodKey(reference = new Date()): string {
  const istShifted = new Date(reference.getTime() + IST_OFFSET_MS);
  return istShifted.toISOString().slice(0, 7);
}

function resolveMetricLimit(
  quota: {
    monthlyLeadScrapeLimit: number;
    monthlyAiReplyLimit: number;
    monthlyVoiceBillLimit: number;
    monthlySmsLimit: number;
  } | null,
  metric: QuotaMetric
): number {
  if (!quota) {
    return DEFAULT_LIMITS[metric];
  }

  switch (metric) {
    case 'leadScrapesUsed':
      return quota.monthlyLeadScrapeLimit;
    case 'aiRepliesUsed':
      return quota.monthlyAiReplyLimit;
    case 'voiceBillsUsed':
      return quota.monthlyVoiceBillLimit;
    case 'smsSentUsed':
      return quota.monthlySmsLimit;
  }
}

export async function consumeQuota(
  tenantId: string,
  metric: QuotaMetric,
  amount = 1
): Promise<QuotaCheckResult> {
  if (amount <= 0) {
    return { allowed: true, used: 0, limit: DEFAULT_LIMITS[metric] };
  }

  const periodKey = getCurrentPeriodKey();

  return prisma.$transaction(async (tx) => {
    const [quota, usage] = await Promise.all([
      tx.tenantQuota.findUnique({
        where: { tenantId },
        select: {
          monthlyLeadScrapeLimit: true,
          monthlyAiReplyLimit: true,
          monthlyVoiceBillLimit: true,
          monthlySmsLimit: true
        }
      }),
      tx.tenantUsage.upsert({
        where: {
          tenantId_periodKey: {
            tenantId,
            periodKey
          }
        },
        update: {},
        create: {
          tenantId,
          periodKey
        }
      })
    ]);

    const limit = resolveMetricLimit(quota, metric);
    const currentUsed = usage[metric];
    const maxAllowedBefore = limit - amount;

    if (maxAllowedBefore < 0 || currentUsed > maxAllowedBefore) {
      return {
        allowed: false,
        used: currentUsed,
        limit
      };
    }

    const updated = await tx.tenantUsage.updateMany({
      where: {
        id: usage.id,
        [metric]: { lte: maxAllowedBefore }
      },
      data: {
        [metric]: { increment: amount }
      }
    });

    if (updated.count === 0) {
      const latest = await tx.tenantUsage.findUnique({
        where: { id: usage.id },
        select: { [metric]: true }
      });
      return {
        allowed: false,
        used: latest ? Number(latest[metric]) : currentUsed,
        limit
      };
    }

    return {
      allowed: true,
      used: currentUsed + amount,
      limit
    };
  });
}
