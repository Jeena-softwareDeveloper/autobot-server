import 'dotenv/config';
import { BillingCycle, PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const LEAD_SOURCES: Array<{ id: number; code: string; label: string }> = [
  { id: 1, code: 'meta_ad', label: 'Meta Ad' },
  { id: 2, code: 'maps_search', label: 'Google Maps Search' },
  { id: 3, code: 'manual', label: 'Manual Entry' },
  { id: 4, code: 'whatsapp_inbound', label: 'WhatsApp Inbound' },
  { id: 5, code: 'DISCOVERY', label: 'Discovery' },
  { id: 6, code: 'CALL', label: 'Call' },
  { id: 7, code: 'MANUAL', label: 'Manual' },
  { id: 8, code: 'CHAT', label: 'Chat' }
];

const ACTIVE_PLAN_CODES = ['PRO_MONTHLY', 'PRO_QUARTERLY', 'PRO_YEARLY'];

const SEED_PLANS: Array<{
  code: string;
  name: string;
  description: string;
  billingCycle: BillingCycle;
  durationDays: number;
  priceInr: number;
  priceUsd: number;
  badgeText: string | null;
  features: string[];
  quotasJson: {
    leads: number;
    aiReplies: number;
    invoices: number;
    reminders: number;
  };
  isPopular: boolean;
  isActive: boolean;
  sortOrder: number;
}> = [
  {
    code: 'PRO_MONTHLY',
    name: 'Monthly',
    description: 'Flexible monthly access for growing businesses',
    billingCycle: 'MONTHLY',
    durationDays: 30,
    priceInr: 499,
    priceUsd: 7,
    badgeText: null,
    features: [
      '500 New Leads / month',
      '1,500 AI Customer Replies',
      '150 Invoices & PDF bills',
      '300 Payment Reminders'
    ],
    quotasJson: {
      leads: 500,
      aiReplies: 1500,
      invoices: 150,
      reminders: 300
    },
    isPopular: false,
    isActive: true,
    sortOrder: 1
  },
  {
    code: 'PRO_QUARTERLY',
    name: '3 Months',
    description: 'Best balance of automation quotas and savings',
    billingCycle: 'QUARTERLY',
    durationDays: 90,
    priceInr: 1299,
    priceUsd: 16,
    badgeText: 'Popular',
    features: [
      '2,000 New Leads / cycle',
      '6,000 AI Customer Replies',
      '600 Invoices & PDF bills',
      '1,200 Payment Reminders',
      'Priority WhatsApp & Meta sync'
    ],
    quotasJson: {
      leads: 2000,
      aiReplies: 6000,
      invoices: 600,
      reminders: 1200
    },
    isPopular: true,
    isActive: true,
    sortOrder: 2
  },
  {
    code: 'PRO_YEARLY',
    name: '1 Year',
    description: 'Full-year growth suite with maximum annual savings',
    billingCycle: 'YEARLY',
    durationDays: 365,
    priceInr: 4499,
    priceUsd: 49,
    badgeText: 'Best Value',
    features: [
      '10,000 New Leads / year',
      '30,000 AI Customer Replies',
      '3,000 Invoices & PDF bills',
      '6,000 Payment Reminders',
      'Save 25% vs monthly billing'
    ],
    quotasJson: {
      leads: 10000,
      aiReplies: 30000,
      invoices: 3000,
      reminders: 6000
    },
    isPopular: false,
    isActive: true,
    sortOrder: 3
  }
];

async function main(): Promise<void> {
  for (const source of LEAD_SOURCES) {
    await prisma.leadSource.upsert({
      where: { id: source.id },
      update: {
        code: source.code,
        label: source.label
      },
      create: {
        id: source.id,
        code: source.code,
        label: source.label
      }
    });
  }

  let superAdminProfileId: string | undefined;

  const superAdminPhone = process.env['SUPER_ADMIN_PHONE']?.trim();
  if (superAdminPhone) {
    const superAdminName = process.env['SUPER_ADMIN_NAME']?.trim() || 'Platform Admin';
    const profile = await prisma.profile.upsert({
      where: { phone: superAdminPhone },
      update: {
        platformRole: 'SUPER_ADMIN',
        ...(process.env['SUPER_ADMIN_NAME']?.trim() ? { fullName: superAdminName } : {})
      },
      create: {
        phone: superAdminPhone,
        fullName: superAdminName,
        platformRole: 'SUPER_ADMIN',
        preferredLanguage: 'en'
      },
      select: { id: true }
    });
    superAdminProfileId = profile.id;
  }

  if (!superAdminProfileId) {
    const existingAdmin = await prisma.profile.findFirst({
      where: { platformRole: 'SUPER_ADMIN' },
      select: { id: true }
    });
    superAdminProfileId = existingAdmin?.id;
  }

  if (!superAdminProfileId) {
    const fallbackProfile = await prisma.profile.findFirst({
      orderBy: { createdAt: 'asc' },
      select: { id: true }
    });
    superAdminProfileId = fallbackProfile?.id;
  }

  if (superAdminProfileId) {
    await prisma.subscriptionPlan.updateMany({
      where: {
        code: { notIn: ACTIVE_PLAN_CODES }
      },
      data: {
        isActive: false
      }
    });

    for (const plan of SEED_PLANS) {
      const pricePaise = BigInt(plan.priceInr) * 100n;
      await prisma.subscriptionPlan.upsert({
        where: { code: plan.code },
        update: {
          isActive: true
        },
        create: {
          code: plan.code,
          name: plan.name,
          description: plan.description,
          billingCycle: plan.billingCycle,
          durationDays: plan.durationDays,
          priceInr: plan.priceInr,
          priceUsd: plan.priceUsd,
          pricePaise,
          billingCycleDays: plan.durationDays,
          badgeText: plan.badgeText,
          features: plan.features,
          quotasJson: plan.quotasJson,
          monthlyLeadScrapeLimit: plan.quotasJson.leads,
          monthlyAiReplyLimit: plan.quotasJson.aiReplies,
          monthlyVoiceBillLimit: plan.quotasJson.invoices,
          monthlySmsLimit: plan.quotasJson.reminders,
          featuresJson: plan.features,
          isPopular: plan.isPopular,
          isActive: plan.isActive,
          sortOrder: plan.sortOrder,
          updatedByProfileId: superAdminProfileId
        }
      });
    }
  }
}

main()
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
