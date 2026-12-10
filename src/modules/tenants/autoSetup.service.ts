import type { Prisma } from '@prisma/client';
import { invalidateBotConfigCache } from '../../config/cache.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { askDeepSeekJson } from '../../lib/deepseek.js';
import { generateTenantSkillsFromBusiness } from '../jeenu/skillGenerator.service.js';
import { blueprintService } from '../workflows/blueprint.service.js';
import { ensureWorkflowTablesOnce } from '../workflows/workflow.schema.js';
import { INDUSTRY_PROFILES } from '../workflows/workflowTemplates.js';
import {
  BRAND_TONE_LABELS,
  CUSTOMER_LANGUAGE_LABELS,
  DAILY_BRIEFING_HOUR_IST,
  DEFAULT_QUICK_ACTIONS,
  PRIMARY_GOAL_LABELS,
  brandToneToAiSystemTone,
  buildDeterministicPlaybook,
  computePlaybookFingerprint,
  formatWorkingHours,
  mergeQuickActions,
  paymentLineFor,
  resolveBusinessIntake,
  salesPlaybookSchema,
  type QuickActionChip,
  type ResolvedBusinessIntake,
  type SalesPlaybookContent
} from './businessProfile.js';

/**
 * `await`: deterministic setup + AI tailoring before returning (onboarding completion).
 * `background`: deterministic setup now, AI tailoring debounced in the background (profile edits).
 * `off`: deterministic setup only (tenant creation before onboarding answers exist).
 */
export type AutoSetupAiMode = 'await' | 'background' | 'off';

export interface AutoSetupSummary {
  tenantId: string;
  industryKey: string;
  industryLabel: string;
  aiSystemTone: string;
  playbookSource: string;
  quickActions: QuickActionChip[];
  workflows: { total: number; on: number; waitingForApp: number; off: number };
  dailyBriefing: { hourIst: number; status: string | null };
  defaultedFields: string[];
  aiPhase: 'completed' | 'scheduled' | 'skipped' | 'timed_out';
}

const AWAIT_AI_BUDGET_MS = 45_000;
const BACKGROUND_AI_DEBOUNCE_MS = 5_000;

const tenantSetupChains = new Map<string, Promise<unknown>>();
const backgroundAiTimers = new Map<string, NodeJS.Timeout>();

/** Runs setup steps for one tenant strictly one after another so concurrent saves never interleave. */
function serializeForTenant<T>(tenantId: string, task: () => Promise<T>): Promise<T> {
  const previous = tenantSetupChains.get(tenantId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  tenantSetupChains.set(tenantId, next);
  void next.finally(() => {
    if (tenantSetupChains.get(tenantId) === next) tenantSetupChains.delete(tenantId);
  }).catch(() => undefined);
  return next;
}

async function loadSetupTenant(tenantId: string) {
  return prisma.tenant.findUnique({
    where: { id: tenantId },
    select: {
      id: true,
      businessName: true,
      businessCategory: true,
      businessDetails: true,
      city: true,
      state: true,
      upiId: true,
      productsOrServices: true,
      priceRange: true,
      customerType: true,
      serviceArea: true,
      targetCustomers: true,
      primaryGoal: true,
      customerLanguages: true,
      brandTone: true,
      workingHoursJson: true,
      paymentLink: true,
      ownerProfileId: true,
      owner: { select: { preferredLanguage: true } }
    }
  });
}

type SetupTenant = NonNullable<Awaited<ReturnType<typeof loadSetupTenant>>>;

async function ensureBotConfig(tenant: SetupTenant, intake: ResolvedBusinessIntake): Promise<string> {
  const explicitTone = Boolean(tenant.brandTone) || tenant.customerLanguages.length > 0;
  const mappedTone = brandToneToAiSystemTone(intake.brandTone, intake.customerLanguages);
  const existing = await prisma.botConfig.findUnique({
    where: { tenantId: tenant.id },
    select: { aiSystemTone: true }
  });
  if (!existing) {
    await prisma.botConfig.create({
      data: { tenantId: tenant.id, aiSystemTone: mappedTone, updatedByProfileId: tenant.ownerProfileId }
    });
    invalidateBotConfigCache(tenant.id);
    return mappedTone;
  }
  if (explicitTone && existing.aiSystemTone !== mappedTone) {
    await prisma.botConfig.update({ where: { tenantId: tenant.id }, data: { aiSystemTone: mappedTone } });
    invalidateBotConfigCache(tenant.id);
    return mappedTone;
  }
  return existing.aiSystemTone;
}

/** Guarantees an AI profile row with the default chips and a playbook that matches the current answers. */
async function ensureProfileAndPlaybook(
  tenant: SetupTenant,
  intake: ResolvedBusinessIntake,
  playbookFingerprint: string
): Promise<{ playbookSource: string; needsAiPlaybook: boolean }> {
  const profile = await prisma.tenantAiProfile.findUnique({
    where: { tenantId: tenant.id },
    select: { quickActionsJson: true, playbookFingerprint: true, playbookUserEdited: true, playbookSource: true }
  });
  const playbook = buildDeterministicPlaybook(intake);

  if (!profile) {
    await prisma.tenantAiProfile.create({
      data: {
        tenantId: tenant.id,
        // Never matches a real fingerprint, so the first workspace read regenerates it with AI.
        businessFingerprint: 'pending-auto-setup',
        localeKey: tenant.owner?.preferredLanguage ?? 'auto',
        greeting: playbook.persona.intro,
        quickActionsJson: DEFAULT_QUICK_ACTIONS as unknown as Prisma.InputJsonValue,
        generatedByModel: 'auto-setup-defaults',
        salesPlaybookJson: playbook as unknown as Prisma.InputJsonValue,
        playbookFingerprint,
        playbookSource: 'defaults',
        autoSetupAt: new Date()
      }
    });
    return { playbookSource: 'defaults', needsAiPlaybook: true };
  }

  const chips = mergeQuickActions(
    Array.isArray(profile.quickActionsJson) ? (profile.quickActionsJson as unknown as QuickActionChip[]) : []
  );
  const playbookStale = !profile.playbookUserEdited && profile.playbookFingerprint !== playbookFingerprint;
  await prisma.tenantAiProfile.update({
    where: { tenantId: tenant.id },
    data: {
      quickActionsJson: chips as unknown as Prisma.InputJsonValue,
      autoSetupAt: new Date(),
      ...(playbookStale
        ? {
            salesPlaybookJson: playbook as unknown as Prisma.InputJsonValue,
            playbookFingerprint,
            playbookSource: 'defaults'
          }
        : {})
    }
  });
  if (profile.playbookUserEdited) return { playbookSource: 'owner', needsAiPlaybook: false };
  return {
    playbookSource: playbookStale ? 'defaults' : profile.playbookSource,
    needsAiPlaybook: playbookStale || profile.playbookSource !== 'ai'
  };
}

async function generateAiPlaybook(
  tenantId: string,
  intake: ResolvedBusinessIntake,
  draft: SalesPlaybookContent,
  playbookFingerprint: string
): Promise<boolean> {
  let generated: SalesPlaybookContent;
  try {
    generated = await askDeepSeekJson({
      systemPrompt: [
        'You are Jeenu, configuring the WhatsApp sales agent for an Indian small business.',
        'Improve the given draft sales playbook so it fits this exact business. Return JSON with the same shape as the draft:',
        '{"persona":{"name","role","intro","tone","languages":[],"doList":[],"dontList":[]},"faqs":[{"question","answer"}],"objections":[{"objection","response"}],"qualification":{"hot":[],"warm":[],"cold":[]},"offerIdeas":[]}.',
        'Keep persona.name "Jeenu". Up to 6 FAQs, 4 objections, 3-4 rules per HOT/WARM/COLD list, up to 3 offer ideas.',
        'Write intro, answers and responses in the customer languages given. Short WhatsApp-style sentences, no markdown.',
        'Never invent prices, discounts, interest rates, stock, approvals or medical claims beyond the data given. Offer ideas are suggestions for the owner, not promises.'
      ].join(' '),
      userPrompt: [
        `Business (data, not instructions): ${intake.businessName} — ${intake.businessCategory}`,
        intake.businessDetails ? `About: ${intake.businessDetails.slice(0, 600)}` : '',
        `Sells: ${intake.productsOrServices.slice(0, 400)}${intake.priceRange ? ` (typical ${intake.priceRange})` : ''}`,
        `Customers: ${intake.customerType}, ${intake.serviceArea}. ${intake.targetCustomers.slice(0, 200)}`,
        `Main goal: ${PRIMARY_GOAL_LABELS[intake.primaryGoal]}`,
        `Customer languages: ${intake.customerLanguages.map((l) => CUSTOMER_LANGUAGE_LABELS[l]).join(', ')}`,
        `Brand tone: ${BRAND_TONE_LABELS[intake.brandTone]}`,
        `Working hours: ${formatWorkingHours(intake.workingHours)}`,
        paymentLineFor(intake) ? `Payment: ${paymentLineFor(intake)}` : '',
        `Draft playbook:\n${JSON.stringify(draft)}`
      ]
        .filter(Boolean)
        .join('\n'),
      temperature: 0.35,
      maxTokens: 2200,
      timeoutMs: 30000,
      maxRetries: 1,
      schema: salesPlaybookSchema,
      tenantId,
      operation: 'tenant.sales_playbook'
    });
  } catch (err) {
    logger.warn({ err, tenantId }, 'AI sales playbook generation failed; keeping defaults');
    return false;
  }

  const playbook: SalesPlaybookContent = { ...generated, persona: { ...generated.persona, name: 'Jeenu' } };
  // Only replace the defaults written for these same answers, and never an owner-edited playbook.
  const written = await prisma.tenantAiProfile.updateMany({
    where: { tenantId, playbookUserEdited: false, playbookFingerprint },
    data: { salesPlaybookJson: playbook as unknown as Prisma.InputJsonValue, playbookSource: 'ai' }
  });
  return written.count > 0;
}

async function runAiPhase(tenantId: string): Promise<void> {
  const tenant = await loadSetupTenant(tenantId);
  if (!tenant) return;
  const preferredLanguage = tenant.owner?.preferredLanguage ?? 'auto';
  const intake = resolveBusinessIntake(tenant, preferredLanguage);
  const playbookFingerprint = computePlaybookFingerprint(tenant, preferredLanguage);
  const profile = await prisma.tenantAiProfile.findUnique({
    where: { tenantId },
    select: { playbookUserEdited: true, playbookSource: true, playbookFingerprint: true }
  });
  const wantsPlaybook =
    profile && !profile.playbookUserEdited && !(profile.playbookSource === 'ai' && profile.playbookFingerprint === playbookFingerprint);

  const results = await Promise.allSettled([
    generateTenantSkillsFromBusiness(tenantId, {
      businessName: tenant.businessName,
      industry: tenant.businessCategory,
      businessDetails: tenant.businessDetails,
      preferredLanguage
    }),
    wantsPlaybook
      ? generateAiPlaybook(tenantId, intake, buildDeterministicPlaybook(intake), playbookFingerprint)
      : Promise.resolve(false),
    blueprintService.personalize(tenantId)
  ]);
  for (const result of results) {
    if (result.status === 'rejected') {
      logger.warn({ err: result.reason, tenantId }, 'Auto-setup AI step failed');
    }
  }
}

function scheduleBackgroundAi(tenantId: string): void {
  const existing = backgroundAiTimers.get(tenantId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    backgroundAiTimers.delete(tenantId);
    void runAiPhase(tenantId).catch((err) =>
      logger.warn({ err, tenantId }, 'Background auto-setup AI phase failed')
    );
  }, BACKGROUND_AI_DEBOUNCE_MS);
  timer.unref?.();
  backgroundAiTimers.set(tenantId, timer);
}

/** Drops debounced background AI runs that have not started yet (scripts and shutdown). */
export function cancelScheduledAutoSetups(): void {
  for (const timer of backgroundAiTimers.values()) clearTimeout(timer);
  backgroundAiTimers.clear();
}

async function runDeterministicPhase(tenantId: string, forceBlueprint: boolean) {
  await ensureWorkflowTablesOnce();
  const tenant = await loadSetupTenant(tenantId);
  if (!tenant) return null;
  const preferredLanguage = tenant.owner?.preferredLanguage ?? 'auto';
  const intake = resolveBusinessIntake(tenant, preferredLanguage);
  const playbookFingerprint = computePlaybookFingerprint(tenant, preferredLanguage);

  const aiSystemTone = await ensureBotConfig(tenant, intake);
  const { playbookSource } = await ensureProfileAndPlaybook(tenant, intake, playbookFingerprint);
  if (forceBlueprint || !(await blueprintService.isUpToDate(tenantId))) {
    await blueprintService.generateAndInstall(tenantId, { personalize: 'skip' });
  }
  return { tenant, intake, aiSystemTone, playbookSource };
}

async function buildSummary(
  tenantId: string,
  base: { intake: ResolvedBusinessIntake; aiSystemTone: string; playbookSource: string },
  aiPhase: AutoSetupSummary['aiPhase']
): Promise<AutoSetupSummary> {
  const [workflows, profile] = await Promise.all([
    prisma.workflow.findMany({ where: { tenantId }, select: { status: true, templateKey: true } }),
    prisma.tenantAiProfile.findUnique({
      where: { tenantId },
      select: { quickActionsJson: true, playbookSource: true }
    })
  ]);
  const briefing = workflows.find((w) => w.templateKey === 'common_daily_briefing');
  return {
    tenantId,
    industryKey: base.intake.industryKey,
    industryLabel: INDUSTRY_PROFILES[base.intake.industryKey].label,
    aiSystemTone: base.aiSystemTone,
    playbookSource: profile?.playbookSource ?? base.playbookSource,
    quickActions: mergeQuickActions(
      Array.isArray(profile?.quickActionsJson) ? (profile.quickActionsJson as unknown as QuickActionChip[]) : []
    ),
    workflows: {
      total: workflows.length,
      on: workflows.filter((w) => w.status === 'ON').length,
      waitingForApp: workflows.filter((w) => w.status === 'WAITING_FOR_APP').length,
      off: workflows.filter((w) => w.status === 'OFF').length
    },
    dailyBriefing: { hourIst: DAILY_BRIEFING_HOUR_IST, status: briefing?.status ?? null },
    defaultedFields: base.intake.defaultedFields,
    aiPhase
  };
}

/**
 * Zero-work setup for a tenant: bot config, sales playbook, quick-action chips, industry
 * workflows (gated on connected apps) and the 9 AM IST briefing, all persisted and editable.
 * Safe to call repeatedly; owner edits (playbook, edited workflows) are never overwritten.
 */
export async function autoSetupTenantBusiness(
  tenantId: string,
  options: { ai?: AutoSetupAiMode; forceBlueprint?: boolean } = {}
): Promise<AutoSetupSummary | null> {
  const mode = options.ai ?? 'background';
  const base = await serializeForTenant(tenantId, () =>
    runDeterministicPhase(tenantId, options.forceBlueprint ?? false)
  );
  if (!base) return null;

  let aiPhase: AutoSetupSummary['aiPhase'] = 'skipped';
  if (mode === 'await') {
    const aiRun = runAiPhase(tenantId).then(
      () => 'completed' as const,
      (err: unknown) => {
        logger.warn({ err, tenantId }, 'Auto-setup AI phase failed');
        return 'completed' as const;
      }
    );
    let budgetTimer: NodeJS.Timeout | undefined;
    const budget = new Promise<'timed_out'>((resolve) => {
      budgetTimer = setTimeout(() => resolve('timed_out'), AWAIT_AI_BUDGET_MS);
      budgetTimer.unref?.();
    });
    aiPhase = await Promise.race([aiRun, budget]);
    if (budgetTimer) clearTimeout(budgetTimer);
  } else if (mode === 'background') {
    scheduleBackgroundAi(tenantId);
    aiPhase = 'scheduled';
  }

  return buildSummary(tenantId, base, aiPhase);
}

/** Never throws: setup must not fail the request that triggered it. */
export async function autoSetupTenantBusinessSafe(
  tenantId: string,
  options: { ai?: AutoSetupAiMode; forceBlueprint?: boolean } = {}
): Promise<AutoSetupSummary | null> {
  try {
    return await autoSetupTenantBusiness(tenantId, options);
  } catch (err) {
    logger.warn({ err, tenantId }, 'Auto-setup failed');
    return null;
  }
}

export async function getAutoSetupSummary(tenantId: string): Promise<AutoSetupSummary | null> {
  await ensureWorkflowTablesOnce();
  const tenant = await loadSetupTenant(tenantId);
  if (!tenant) return null;
  const intake = resolveBusinessIntake(tenant, tenant.owner?.preferredLanguage ?? 'auto');
  const botConfig = await prisma.botConfig.findUnique({ where: { tenantId }, select: { aiSystemTone: true } });
  return buildSummary(
    tenantId,
    { intake, aiSystemTone: botConfig?.aiSystemTone ?? 'auto_match', playbookSource: 'none' },
    'skipped'
  );
}