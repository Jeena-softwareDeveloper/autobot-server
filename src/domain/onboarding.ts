import { createHash } from 'node:crypto';
import { ensureServerTables, json, query, queryOne } from '../db/pool';
import { generateJson } from '../lib/llm';
import { fillText } from '../lib/template';
import { getBaseApps, managedMode } from '../registry/appRegistry';
import { getConnection } from '../registry/connections';
import { autoCreateApp } from '../registry/integrationService';
import { readRegistryJson } from '../registry/registryData';
import { followUpSchedules } from './followups';
import { businessContext, cleanAssistantName, getTenant, setAssistantName, type TenantRow } from './tenants';
import { installWorkflowTemplates, listWorkflowRows, usableApps, workflowStatus } from './workflows';

interface Industry {
  key: string;
  label: string;
  default?: boolean;
  keywords: string[];
  templatePrefixes: string[];
  kpis: string[];
  quickActions: Array<{ key: string; label: string; prompt: string; iconKind: 'ads' | 'dot' | 'spark' }>;
}
interface Persona {
  name: string;
  role: string;
  intro: string;
  tone: string;
  doList: string[];
  dontList: string[];
}
interface OnboardingTemplate {
  guidedQuestions: { workflowKey: string; title: string; subtitle?: string; submitLabel?: string; questions: Array<{ id: string; label: string; required?: boolean }> };
  primaryGoalLabels: Record<string, string>;
  industries: Industry[];
  persona: Omit<Persona, 'name'>;
  qualification: { hot: string[]; warm: string[]; cold: string[] };
  followUpSchedules: Record<string, unknown>;
  dailyBriefing: { hourIst: number; label: string };
}

export interface Playbook {
  persona: Persona & { languages: string[] };
  qualification: { hot: string[]; warm: string[]; cold: string[] };
  offerIdeas: string[];
  followUpScheduleKey: string;
}

let template: OnboardingTemplate | null = null;
export function onboardingTemplate(): OnboardingTemplate {
  template ??= readRegistryJson<OnboardingTemplate>('templates', 'onboarding.json');
  return template;
}

export function onboardingWidget() {
  return { type: 'GUIDED_QUESTIONS', data: onboardingTemplate().guidedQuestions };
}

export function detectIndustry(tenant: Pick<TenantRow, 'businessCategory' | 'productsOrServices' | 'businessName'>): Industry {
  const industries = onboardingTemplate().industries;
  const haystack = `${tenant.businessCategory} ${tenant.productsOrServices ?? ''} ${tenant.businessName}`.toLowerCase();
  return industries.find((i) => i.keywords.some((k) => haystack.includes(k))) ?? industries.find((i) => i.default) ?? industries[0]!;
}

/** Parses the text GuidedQuestionsCard submits: "[Submitted Answers · key]\n- Label (id): value". */
export function parseSubmittedAnswers(message: string): { workflowKey: string; answers: Record<string, string> } | null {
  const header = /^\[Submitted Answers · ([^\]]+)\]/.exec(message.trim());
  if (!header) return null;
  const answers: Record<string, string> = {};
  for (const line of message.split('\n').slice(1)) {
    const m = /^- .*? \(([\w.-]+)\): (.*)$/.exec(line.trim());
    if (!m) continue;
    // Choice answers arrive as "Label (value)"; keep the value.
    const choice = /^(.*) \(([^()]+)\)$/.exec(m[2]!.trim());
    answers[m[1]!] = (choice ? choice[2]! : m[2]!).trim();
  }
  return { workflowKey: header[1]!.trim(), answers };
}

export function needsOnboarding(tenant: TenantRow): boolean {
  return !tenant.onboardingCompleted || !tenant.productsOrServices;
}

function splitList(value: string | undefined): string[] {
  return (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

export async function applyBusinessAnswers(tenantId: string, answers: Record<string, string>): Promise<TenantRow> {
  const languages = splitList(answers['customerLanguages']);
  await query(
    `update "Tenant" set
       "businessCategory" = coalesce(nullif($2, ''), "businessCategory"),
       "productsOrServices" = coalesce(nullif($3, ''), "productsOrServices"),
       city = coalesce(nullif($4, ''), city),
       "customerLanguages" = case when cardinality($5::text[]) > 0 then $5::text[] else "customerLanguages" end,
       "primaryGoal" = coalesce(nullif($6, ''), "primaryGoal"),
       "priceRange" = coalesce(nullif($7, ''), "priceRange"),
       "workingHoursJson" = coalesce($8::jsonb, "workingHoursJson"),
       "businessPhone" = coalesce(nullif($9, ''), "businessPhone"),
       "onboardingCompleted" = true, "updatedAt" = now()
     where id = $1`,
    [
      tenantId,
      answers['businessCategory'] ?? '',
      answers['productsOrServices'] ?? '',
      answers['city'] ?? '',
      languages,
      answers['primaryGoal'] ?? '',
      answers['priceRange'] ?? '',
      answers['workingHours'] ? json({ text: answers['workingHours'] }) : null,
      answers['businessPhone'] ?? ''
    ]
  );
  const assistantName = cleanAssistantName(answers['assistantName']);
  if (assistantName) await setAssistantName(tenantId, assistantName);
  return (await getTenant(tenantId))!;
}

function fingerprint(tenant: TenantRow): string {
  return createHash('sha1')
    .update([tenant.businessName, tenant.businessCategory, tenant.productsOrServices, tenant.city, tenant.primaryGoal, tenant.priceRange, tenant.customerLanguages.join(',')].join('|'))
    .digest('hex');
}

function templatePlaybook(tenant: TenantRow): Playbook {
  const t = onboardingTemplate();
  const ctx = { business: businessContext(tenant) };
  return {
    persona: {
      name: ctx.business.assistantName,
      role: fillText(t.persona.role, ctx),
      intro: fillText(t.persona.intro, ctx),
      tone: t.persona.tone,
      doList: t.persona.doList,
      dontList: t.persona.dontList,
      languages: tenant.customerLanguages
    },
    qualification: t.qualification,
    offerIdeas: [],
    followUpScheduleKey: 'default'
  };
}

async function aiPlaybook(tenant: TenantRow, base: Playbook): Promise<Playbook | null> {
  const out = await generateJson<Partial<Playbook>>(
    'You design WhatsApp sales assistants for small Indian businesses. Reply with JSON only: ' +
      '{"persona":{"name","role","intro","tone","doList":[3 items],"dontList":[3 items]},"qualification":{"hot":[3],"warm":[3],"cold":[3]},"offerIdeas":[3 short offers]}. ' +
      `The assistant's name is "${base.persona.name}": keep persona.name exactly and introduce it by that name. ` +
      'Keep intros under 25 words and match the customer languages.',
    JSON.stringify({
      business: businessContext(tenant),
      languages: tenant.customerLanguages,
      primaryGoal: tenant.primaryGoal,
      startingPoint: { persona: base.persona, qualification: base.qualification }
    })
  );
  if (!out?.persona?.intro || !out.qualification?.hot) return null;
  return {
    persona: { ...base.persona, ...out.persona, name: base.persona.name, languages: tenant.customerLanguages },
    qualification: { ...base.qualification, ...out.qualification },
    offerIdeas: Array.isArray(out.offerIdeas) ? out.offerIdeas.slice(0, 5).map(String) : [],
    followUpScheduleKey: base.followUpScheduleKey
  };
}

function featuredApps() {
  return [...getBaseApps().values()].filter((a) => a.featured && !a.hidden).sort((a, b) => (a.featuredRank ?? 99) - (b.featuredRank ?? 99));
}

export interface AutoSetupResult {
  tenantId: string;
  industryKey: string;
  industryLabel: string;
  playbookSource: 'ai' | 'template';
  persona: Playbook['persona'];
  quickActions: Industry['quickActions'];
  workflowsInstalled: number;
  workflows: { total: number; on: number; waitingForApp: number; off: number };
  autoActivatedApps: string[];
  dailyBriefing: { hourIst: number; status: string | null };
}

/** Builds every tenant default (persona, bot config, workflows, blueprint) from the registry templates. */
export async function autoSetupTenant(tenantId: string, profileId: string, options: { personalize?: boolean } = {}): Promise<AutoSetupResult> {
  const tenant = (await getTenant(tenantId))!;
  const industry = detectIndustry(tenant);
  const base = templatePlaybook(tenant);
  const ai = options.personalize === false ? null : await aiPlaybook(tenant, base);
  const playbook = ai ?? base;
  const print = fingerprint(tenant);
  const featured = featuredApps();

  await query(
    `insert into "TenantAiProfile" ("tenantId", "businessFingerprint", "localeKey", greeting, "quickActionsJson", "growthIdeasJson",
       "suggestedAppKeysJson", "generatedByModel", "salesPlaybookJson", "playbookFingerprint", "playbookSource", "autoSetupAt", "updatedAt")
     values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9::jsonb, $2, $10, now(), now())
     on conflict ("tenantId") do update set
       "businessFingerprint" = excluded."businessFingerprint", "localeKey" = excluded."localeKey", greeting = excluded.greeting,
       "quickActionsJson" = excluded."quickActionsJson", "growthIdeasJson" = excluded."growthIdeasJson",
       "suggestedAppKeysJson" = excluded."suggestedAppKeysJson", "generatedByModel" = excluded."generatedByModel",
       "salesPlaybookJson" = case when "TenantAiProfile"."playbookUserEdited" then "TenantAiProfile"."salesPlaybookJson" else excluded."salesPlaybookJson" end,
       "playbookFingerprint" = excluded."playbookFingerprint", "playbookSource" = excluded."playbookSource",
       "autoSetupAt" = now(), "updatedAt" = now()`,
    [
      tenantId,
      print,
      tenant.customerLanguages[0] ?? 'auto',
      playbook.persona.intro,
      json(industry.quickActions),
      json({ offerIdeas: playbook.offerIdeas }),
      json(featured.map((a) => a.appKey)),
      ai ? 'deepseek' : 'template',
      json(playbook),
      ai ? 'ai' : 'template'
    ]
  );

  await query(
    `insert into "BotConfig" ("tenantId", "aiCloserEnabled", "autopilotEnabled", "aiSystemTone", "updatedByProfileId", "updatedAt")
     values ($1, true, true, $2, $3, now())
     on conflict ("tenantId") do update set "aiSystemTone" = excluded."aiSystemTone", "updatedAt" = now()`,
    [tenantId, playbook.persona.tone.slice(0, 60), profileId]
  );

  const autoActivatedApps: string[] = [];
  for (const app of featured) {
    if (!managedMode(app)) continue;
    const existing = await getConnection(tenantId, app.appKey);
    if (existing?.status === 'CONNECTED') continue;
    await autoCreateApp(tenantId, profileId, app.appKey).then(() => autoActivatedApps.push(app.appKey)).catch(() => undefined);
  }

  const workflowsInstalled = await installWorkflowTemplates(tenantId, industry.templatePrefixes);
  const [rows, usable] = await Promise.all([listWorkflowRows(tenantId), usableApps(tenantId)]);
  const statuses = rows.map((r) => workflowStatus(r, usable).status);
  const workflows = {
    total: rows.length,
    on: statuses.filter((s) => s === 'ON').length,
    waitingForApp: statuses.filter((s) => s === 'WAITING_FOR_APP').length,
    off: statuses.filter((s) => s === 'OFF').length
  };

  const goalLabel = onboardingTemplate().primaryGoalLabels[tenant.primaryGoal ?? ''] ?? 'Grow sales';
  await query(
    `insert into "TenantBlueprint" ("tenantId", fingerprint, "industryKey", "industryLabel", summary, "kpisJson", "appsJson", "templateKeys", "aiPersonalized", "updatedAt")
     values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, now())
     on conflict ("tenantId") do update set fingerprint = excluded.fingerprint, "industryKey" = excluded."industryKey",
       "industryLabel" = excluded."industryLabel", summary = excluded.summary, "kpisJson" = excluded."kpisJson",
       "appsJson" = excluded."appsJson", "templateKeys" = excluded."templateKeys", "aiPersonalized" = excluded."aiPersonalized",
       "revealedAt" = case when "TenantBlueprint".fingerprint = excluded.fingerprint then "TenantBlueprint"."revealedAt" else null end,
       "updatedAt" = now()`,
    [
      tenantId,
      print,
      industry.key,
      industry.label,
      `${playbook.persona.name} handles enquiries for ${tenant.businessName}${tenant.city ? ` in ${tenant.city}` : ''}: instant WhatsApp replies, follow-ups and AI calls. Goal: ${goalLabel}.`,
      json(industry.kpis),
      json(featured.map((a) => ({ appKey: a.appKey, reason: a.tagline ?? a.description, required: a.category === 'COMMUNICATION' }))),
      rows.map((r) => r.templateKey),
      Boolean(ai)
    ]
  );

  const briefing = rows.find((r) => r.triggerJson['type'] === 'schedule' && r.nodesJson.some((n) => n.type === 'notify_owner'));
  return {
    tenantId,
    industryKey: industry.key,
    industryLabel: industry.label,
    playbookSource: ai ? 'ai' : 'template',
    persona: playbook.persona,
    quickActions: industry.quickActions,
    workflowsInstalled,
    workflows,
    autoActivatedApps,
    dailyBriefing: {
      hourIst: onboardingTemplate().dailyBriefing.hourIst,
      status: briefing ? workflowStatus(briefing, usable).status : null
    }
  };
}

export async function getPlaybook(tenantId: string): Promise<{ playbook: Playbook | null; source: string; quickActions: Industry['quickActions'] }> {
  await ensureServerTables();
  const row = await queryOne<{ salesPlaybookJson: Playbook | Record<string, never>; playbookSource: string; quickActionsJson: Industry['quickActions']; assistantName: string | null }>(
    `select "salesPlaybookJson", "playbookSource", "quickActionsJson", "assistantName" from "TenantAiProfile" where "tenantId" = $1`,
    [tenantId]
  );
  const stored = row?.salesPlaybookJson && 'persona' in row.salesPlaybookJson ? (row.salesPlaybookJson as Playbook) : null;
  const playbook = stored && row?.assistantName ? { ...stored, persona: { ...stored.persona, name: row.assistantName } } : stored;
  return { playbook, source: row?.playbookSource ?? 'none', quickActions: row?.quickActionsJson ?? [] };
}

export async function getBlueprint(tenantId: string) {
  const [tenant, bp, { playbook, source }, rows, usable] = await Promise.all([
    getTenant(tenantId),
    queryOne(`select * from "TenantBlueprint" where "tenantId" = $1`, [tenantId]),
    getPlaybook(tenantId),
    listWorkflowRows(tenantId),
    usableApps(tenantId)
  ]);
  if (!tenant) return null;
  const industry = detectIndustry(tenant);
  const statuses = rows.map((r) => workflowStatus(r, usable).status);
  const [today] = await query<{ runs: number; actions: number }>(
    `select (select count(*)::int from "WorkflowRun" where "tenantId" = $1 and "startedAt" >= now() - interval '1 day') as runs,
            (select count(*)::int from "UnifiedExecutionLog" where "tenantId" = $1 and "createdAt" >= now() - interval '1 day') as actions`,
    [tenantId]
  );
  const appsJson = (bp?.appsJson as Array<{ appKey: string; reason: string; required: boolean }>) ?? featuredApps().map((a) => ({ appKey: a.appKey, reason: a.tagline ?? '', required: true }));
  const t = onboardingTemplate();
  const schedule = followUpSchedules()[playbook?.followUpScheduleKey ?? 'default'];
  const delay = (m: number) => (m === 0 ? 'Instant' : m < 1440 ? `${Math.round(m / 60)}h` : `Day ${Math.round(m / 1440)}`);
  const defaulted = ['productsOrServices', 'priceRange', 'primaryGoal', 'city'].filter((k) => !tenant[k as keyof TenantRow]);
  const biz = businessContext(tenant);
  return {
    industryKey: bp?.industryKey ?? industry.key,
    industryLabel: bp?.industryLabel ?? industry.label,
    summary: bp?.summary ?? `Set up ${tenant.businessName} in chat to get your AI sales assistant.`,
    kpis: (bp?.kpisJson as string[]) ?? industry.kpis,
    apps: appsJson.map((a) => ({ ...a, connected: usable.has(a.appKey) })),
    setupChecklist: [
      ...appsJson.map((a) => ({ key: `connect_${a.appKey}`, label: `Connect ${getBaseApps().get(a.appKey)?.displayName ?? a.appKey}`, done: usable.has(a.appKey), action: 'CONNECT_APP' as const, appKey: a.appKey })),
      { key: 'add_upi', label: 'Add UPI for payments', done: Boolean(tenant.upiId || tenant.paymentLink), action: 'ADD_UPI' as const, appKey: '' }
    ],
    workflows: {
      total: rows.length,
      on: statuses.filter((s) => s === 'ON').length,
      waitingForApp: statuses.filter((s) => s === 'WAITING_FOR_APP').length,
      off: statuses.filter((s) => s === 'OFF').length,
      runsToday: today?.runs ?? 0,
      actionsToday: today?.actions ?? 0
    },
    quickActions: industry.quickActions.map((q) => ({ key: q.key, label: q.label, prompt: q.prompt })),
    aiAgent: {
      persona: playbook?.persona ?? null,
      qualification: playbook?.qualification ?? null,
      offerIdeas: playbook?.offerIdeas ?? [],
      playbookSource: source,
      followUpSchedule: (schedule?.steps ?? []).map((s) => ({ step: s.step, delay: delay(s.delayMinutes), purpose: s.purpose ?? '' })),
      dailyBriefing: {
        hourIst: t.dailyBriefing.hourIst,
        label: t.dailyBriefing.label,
        status: (() => {
          const row = rows.find((r) => r.nodesJson.some((n) => n.type === 'notify_owner'));
          return row ? workflowStatus(row, usable).status : null;
        })()
      },
      businessProfile: {
        productsOrServices: biz.products,
        priceRange: tenant.priceRange,
        primaryGoal: tenant.primaryGoal ?? '',
        primaryGoalLabel: t.primaryGoalLabels[tenant.primaryGoal ?? ''] ?? '',
        brandTone: playbook?.persona.tone ?? tenant.brandTone ?? '',
        customerLanguages: tenant.customerLanguages,
        workingHours: (tenant.workingHoursJson as { text?: string } | null)?.text ?? '',
        paymentLine: biz.payLine,
        defaultedFields: defaulted
      }
    },
    aiPersonalized: Boolean(bp?.aiPersonalized),
    revealPending: Boolean(bp) && !bp?.revealedAt,
    generatedAt: (bp?.updatedAt ?? tenant.updatedAt).toISOString()
  };
}

export async function acknowledgeBlueprint(tenantId: string) {
  await query(`update "TenantBlueprint" set "revealedAt" = now(), "updatedAt" = now() where "tenantId" = $1`, [tenantId]);
}
