/**
 * Business Blueprint + workflow engine + Autopilot E2E check, on two isolated tenants:
 *   Kirana (retail): blueprint install + AI personalization -> new lead WhatsApp greeting via workflow
 *     -> reply cancels the waiting follow-ups -> WON thank-you -> Friday broadcast waits for owner
 *     approval -> approved through the Jeenu approval path.
 *   NBFC (finance): finance templates replace the common ones -> loan-enquiry greeting -> overdue EMI
 *     escalation with UPI link -> payment cancels the ladder -> Autopilot "hot lead not called" card.
 *
 * Safety (same rules as test:v1-pipeline): throw-away tenants deleted in `finally`; every outbound
 * HTTP call is intercepted; no pg-boss workers are started; workflow step jobs are pushed at least
 * 24h into the future (a deployed worker can never pick them up), run in-process, then cancelled
 * and deleted.
 */
import crypto from 'node:crypto';
import type PgBoss from 'pg-boss';
import { env } from '../config/env.js';
import { pgPool, prisma } from '../config/prisma.js';
import { boss } from '../config/queue.js';
import { autopilotService } from '../modules/autopilot/autopilot.service.js';
import { LEAD_QUEUE_NAMES, leadService } from '../modules/leads/lead.service.js';
import { autoSetupTenantBusiness, cancelScheduledAutoSetups } from '../modules/tenants/autoSetup.service.js';
import { tenantService } from '../modules/tenants/tenant.service.js';
import { blueprintService } from '../modules/workflows/blueprint.service.js';
import { istAt, istDateAsUtcDate, isIstQuietHours, istParts, nextIstHour, workflowClock } from '../modules/workflows/istTime.js';
import { ensureWorkflowTablesOnce } from '../modules/workflows/workflow.schema.js';
import { workflowEngine } from '../modules/workflows/workflowEngine.js';
import { WORKFLOW_QUEUE_NAMES, type WorkflowStepJob } from '../modules/workflows/workflow.types.js';
import { encryptSecret } from '../utils/crypto.js';

const DEFER_MS = 24 * 60 * 60 * 1000;
const PERSONALIZED_MARKER = '[P13N]';
const AI_MARKER = '[AI]';
const PLAYBOOK_MARKER = '[PLAYBOOK]';

type CapturedJob = { queue: string; id: string | null; data: unknown; processed: boolean };
type SentWhatsApp = { phoneNumberId: string; to: string; body: string };
type TenantIds = { profileId: string; tenantId: string };

const capturedJobs: CapturedJob[] = [];
const sentWhatsApp: SentWhatsApp[] = [];
const blockedRequests: string[] = [];
const knownPhoneNumberIds = new Set<string>();
let passedChecks = 0;

function check(condition: unknown, label: string, detail?: unknown): void {
  if (!condition) {
    const suffix = detail === undefined ? '' : ` (got: ${JSON.stringify(detail, jsonBigInt)})`;
    throw new Error(`Check failed: ${label}${suffix}`);
  }
  passedChecks += 1;
  console.log(`  ✔ ${label}`);
}

function jsonBigInt(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

function section(title: string): void {
  console.log(`\n▶ ${title}`);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function randomMobile(): { e164: string; waId: string } {
  const digits = `9${crypto.randomInt(100_000_000, 999_999_999)}`;
  return { e164: `+91${digits}`, waId: `91${digits}` };
}

function personalizationReply(userPrompt: string): Record<string, unknown> {
  const marker = 'Messages to rewrite:\n';
  const start = userPrompt.indexOf(marker);
  const originals =
    start >= 0 ? (JSON.parse(userPrompt.slice(start + marker.length)) as Record<string, string>) : {};
  const messages: Record<string, string> = {};
  for (const [key, text] of Object.entries(originals)) {
    if (key === 'common_won_thankyou.thanks') messages[key] = `${text} ${PERSONALIZED_MARKER}`;
    // Drops every placeholder, so the engine must refuse this rewrite.
    if (key === 'common_won_thankyou.referral') messages[key] = 'Please refer your friends to us!';
  }
  return {
    summary: `Jeenu runs WhatsApp follow-ups and collections for this shop ${PERSONALIZED_MARKER}`,
    kpis: ['New leads', 'Repeat orders', 'Collections', 'Reply rate'],
    messages
  };
}

/** Echoes the deterministic draft back with a marker, like a model that tailored it. */
function salesPlaybookReply(userPrompt: string): Record<string, unknown> {
  const marker = 'Draft playbook:\n';
  const draft = JSON.parse(userPrompt.slice(userPrompt.indexOf(marker) + marker.length)) as {
    persona: Record<string, unknown> & { role: string };
  };
  return { ...draft, persona: { ...draft.persona, name: 'Not Jeenu', role: `${draft.persona.role} ${PLAYBOOK_MARKER}` } };
}

function installFetchMock(): () => void {
  const realFetch = globalThis.fetch;
  const deepseekEndpoint = `${env.DEEPSEEK_BASE_URL.replace(/\/+$/, '')}/chat/completions`;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.startsWith(deepseekEndpoint)) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: string }> };
      const systemPrompt = body.messages?.[0]?.content ?? '';
      const userPrompt = body.messages?.[1]?.content ?? '';
      let content: Record<string, unknown> | null = null;
      if (systemPrompt.includes('business blueprint personalization')) {
        content = personalizationReply(userPrompt);
      } else if (systemPrompt.includes('configuring the WhatsApp sales agent')) {
        content = salesPlaybookReply(userPrompt);
      } else if (systemPrompt.includes('writing ONE WhatsApp message')) {
        content = { messageText: `Hi there! ${AI_MARKER} Thanks for reaching out. How can we help you today?` };
      }
      if (!content) {
        blockedRequests.push(`DeepSeek: ${systemPrompt.slice(0, 80)}`);
        return jsonResponse({ error: { message: 'Not mocked in blueprint test' } }, 400);
      }
      return jsonResponse({
        id: 'mock-completion',
        model: 'mock-deepseek',
        choices: [{ message: { content: JSON.stringify(content) } }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      });
    }

    const graph = /^https:\/\/graph\.facebook\.com\/v\d+\.\d+\/([^/?]+)\/messages$/.exec(url.split('?')[0] ?? '');
    if (method === 'POST' && graph?.[1] && knownPhoneNumberIds.has(decodeURIComponent(graph[1]))) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { to?: string; text?: { body?: string } };
      sentWhatsApp.push({
        phoneNumberId: decodeURIComponent(graph[1]),
        to: body.to ?? '',
        body: body.text?.body ?? ''
      });
      return jsonResponse({ messaging_product: 'whatsapp', messages: [{ id: `wamid.TEST_${crypto.randomUUID()}` }] });
    }

    blockedRequests.push(`${method} ${url.split('?')[0]}`);
    throw new Error(`Outbound HTTP blocked by blueprint test: ${method} ${url.split('?')[0]}`);
  }) as typeof fetch;

  return () => {
    globalThis.fetch = realFetch;
  };
}

function installQueueCapture(): () => void {
  const target = boss as unknown as {
    send: (name: string, data: object, options?: PgBoss.SendOptions) => Promise<string | null>;
  };
  const realSend = target.send.bind(boss);

  target.send = async (name, data, options = {}) => {
    const floor = new Date(Date.now() + DEFER_MS);
    const requested = options.startAfter instanceof Date ? options.startAfter : null;
    const startAfter = requested && requested.getTime() > floor.getTime() ? requested : floor;
    const id = await realSend(name, data, { ...options, startAfter });
    capturedJobs.push({ queue: name, id, data, processed: false });
    return id;
  };

  return () => {
    target.send = realSend;
  };
}

/** Runs workflow steps that were due "now" (not the ones parked behind a wait) until none are left. */
async function runDueSteps(): Promise<number> {
  let processed = 0;
  for (let round = 0; round < 10; round += 1) {
    const due = capturedJobs.filter((job) => job.queue === WORKFLOW_QUEUE_NAMES.STEP && !job.processed);
    const runnable: CapturedJob[] = [];
    for (const job of due) {
      const data = job.data as WorkflowStepJob;
      const run = await prisma.workflowRun.findUnique({
        where: { id: data.runId },
        select: { status: true, currentNodeId: true, waitJobId: true }
      });
      // Jobs parked behind a wait are linked via waitJobId; leave them queued.
      if (run && run.status === 'RUNNING' && run.currentNodeId === data.nodeId && run.waitJobId !== job.id) {
        runnable.push(job);
      } else if (!run || run.status !== 'WAITING' || run.waitJobId !== job.id) {
        job.processed = true;
      }
    }
    if (runnable.length === 0) break;
    for (const job of runnable) {
      job.processed = true;
      await workflowEngine.processStepJobs([
        {
          id: job.id ?? crypto.randomUUID(),
          name: WORKFLOW_QUEUE_NAMES.STEP,
          data: job.data as WorkflowStepJob,
          expireInSeconds: 900
        }
      ]);
      if (job.id) await boss.cancel(WORKFLOW_QUEUE_NAMES.STEP, job.id).catch(() => undefined);
      processed += 1;
    }
  }
  return processed;
}

async function seedTenant(
  registry: TenantIds[],
  options: {
    label: string;
    runId: string;
    businessName: string;
    businessCategory: string;
    businessDetails: string;
    upiId?: string;
  }
): Promise<TenantIds & { phoneNumberId: string }> {
  const phoneNumberId = `test-pnid-${options.label}-${options.runId}`;
  knownPhoneNumberIds.add(phoneNumberId);
  const profile = await prisma.profile.create({
    data: {
      fullName: `Blueprint Test Owner ${options.label}`,
      email: `blueprint-${options.label}-${options.runId}@example.invalid`,
      preferredLanguage: 'en'
    }
  });
  const tenant = await prisma.tenant.create({
    data: {
      ownerProfileId: profile.id,
      businessName: options.businessName,
      businessCategory: options.businessCategory,
      businessDetails: options.businessDetails,
      city: 'Chennai',
      upiId: options.upiId ?? null,
      // Keeps the tenants out of any deployed autopilot sweep while the test runs.
      onboardingCompleted: false
    }
  }).catch(async (err) => {
    await prisma.profile.delete({ where: { id: profile.id } }).catch(() => undefined);
    throw err;
  });
  registry.push({ profileId: profile.id, tenantId: tenant.id });
  const waToken = encryptSecret(`test-wa-token-${options.runId}`);
  await Promise.all([
    prisma.botConfig.create({
      data: { tenantId: tenant.id, autoOutreachEnabled: true, aiCloserEnabled: true, updatedByProfileId: profile.id }
    }),
    prisma.tenantQuota.create({ data: { tenantId: tenant.id, updatedByProfileId: profile.id } }),
    prisma.whatsAppConnection.create({
      data: {
        tenantId: tenant.id,
        wabaId: `test-waba-${options.label}-${options.runId}`,
        phoneNumberId,
        displayPhoneNumber: '+91 90000 00000',
        accessTokenEncrypted: waToken,
        status: 'CONNECTED'
      }
    }),
    prisma.tenantIntegration.create({
      data: {
        tenantId: tenant.id,
        connectedByProfileId: profile.id,
        appKey: 'whatsapp',
        externalAccountId: phoneNumberId,
        accountLabel: 'Test WhatsApp',
        accessTokenEncrypted: waToken,
        metadataJson: { phoneNumberId, wabaId: `test-waba-${options.label}-${options.runId}` },
        status: 'CONNECTED'
      }
    })
  ]);
  return { profileId: profile.id, tenantId: tenant.id, phoneNumberId };
}

async function cleanup(tenants: TenantIds[]): Promise<void> {
  const jobIdsByQueue = new Map<string, Set<string>>();
  for (const job of capturedJobs) {
    if (!job.id) continue;
    const set = jobIdsByQueue.get(job.queue) ?? new Set<string>();
    set.add(job.id);
    jobIdsByQueue.set(job.queue, set);
  }
  for (const [queue, set] of jobIdsByQueue) {
    const jobIds = [...set];
    await boss.cancel(queue, jobIds).catch(() => undefined);
    await boss.deleteJob(queue, jobIds).catch(() => undefined);
  }

  for (const ids of tenants) {
    // Invoice -> Lead is onDelete: Restrict, so invoices must go before the tenant cascade.
    await prisma.invoice.deleteMany({ where: { tenantId: ids.tenantId } }).catch((err) => {
      console.error('Cleanup: failed to delete test invoices', ids.tenantId, err);
    });
    await prisma.tenant.delete({ where: { id: ids.tenantId } }).catch((err) => {
      console.error('Cleanup: failed to delete test tenant', ids.tenantId, err);
    });
    await prisma.profile.delete({ where: { id: ids.profileId } }).catch((err) => {
      console.error('Cleanup: failed to delete test profile', ids.profileId, err);
    });
  }
}

async function findRun(tenantId: string, templateKey: string, leadId?: string) {
  return prisma.workflowRun.findFirst({
    where: { tenantId, workflow: { templateKey }, ...(leadId ? { leadId } : {}) },
    orderBy: { startedAt: 'desc' }
  });
}

async function main(): Promise<void> {
  const runId = crypto.randomBytes(4).toString('hex');
  const realNow = new Date();
  // Quiet hours (22:00–08:00 IST) defer customer messages; pin a daytime clock so results don't depend on when this runs.
  const pinnedNow = isIstQuietHours(realNow) ? nextIstHour(realNow, 12) : realNow;
  const fridayOffset = [0, 1, 2, 3, 4, 5, 6].find((d) => istParts(istAt(pinnedNow, 10, d)).weekday === 5) ?? 0;
  const fridayMorning = new Date(istAt(pinnedNow, 10, fridayOffset).getTime() + 30 * 60 * 1000);

  const restoreFetch = installFetchMock();
  const realClock = workflowClock.now;
  workflowClock.now = () => pinnedNow;
  const tenants: TenantIds[] = [];
  let restoreQueue: (() => void) | null = null;
  let bossStarted = false;

  console.log(`Business blueprint + workflows + autopilot E2E (run ${runId}) — external HTTP mocked`);

  try {
    await ensureWorkflowTablesOnce();
    await boss.start();
    bossStarted = true;
    for (const queue of [WORKFLOW_QUEUE_NAMES.STEP, ...Object.values(LEAD_QUEUE_NAMES)]) {
      await boss.createQueue(queue).catch(() => undefined);
    }
    restoreQueue = installQueueCapture();

    // ---------------- Kirana ----------------
    const kirana = await seedTenant(tenants, {
      label: 'kirana',
      runId,
      businessName: `Sri Murugan Stores ${runId}`,
      businessCategory: 'Retail & Kirana',
      businessDetails: 'Neighbourhood kirana grocery shop: rice, dal, oil and daily essentials with home delivery.'
    });

    section('1. Kirana: blueprint picked and installed from shop details');
    await blueprintService.generateAndInstall(kirana.tenantId, { personalize: 'await' });
    const bpKirana = await prisma.tenantBlueprint.findUnique({ where: { tenantId: kirana.tenantId } });
    check(bpKirana?.industryKey === 'retail', "Industry resolved as 'retail'", bpKirana?.industryKey);
    check(bpKirana?.aiPersonalized === true, 'Blueprint personalized by AI', bpKirana?.aiPersonalized);
    const kiranaFlows = await prisma.workflow.findMany({ where: { tenantId: kirana.tenantId } });
    const kiranaByKey = new Map(kiranaFlows.map((w) => [w.templateKey, w]));
    for (const key of ['common_lead_cadence', 'common_won_thankyou', 'common_daily_briefing', 'retail_reorder_reminder', 'retail_weekend_offer']) {
      check(kiranaByKey.has(key), `Workflow installed: ${key}`, [...kiranaByKey.keys()]);
    }
    check(kiranaByKey.get('common_lead_cadence')?.status === 'ON', 'Lead cadence is ON (WhatsApp connected)', kiranaByKey.get('common_lead_cadence')?.status);
    const thanksNodes = kiranaByKey.get('common_won_thankyou')?.nodesJson as Array<{ id: string; params: { text?: string } }>;
    check(
      thanksNodes.find((n) => n.id === 'thanks')?.params.text?.includes(PERSONALIZED_MARKER),
      'Personalized copy applied where placeholders were kept',
      thanksNodes.find((n) => n.id === 'thanks')
    );
    check(
      thanksNodes.find((n) => n.id === 'referral')?.params.text?.includes('{{lead.name}}'),
      'Rewrite that dropped placeholders was rejected',
      thanksNodes.find((n) => n.id === 'referral')
    );
    const dtoKirana = await blueprintService.getBlueprint(kirana.tenantId);
    check(dtoKirana?.revealPending === true, 'Blueprint reveal pending for the owner', dtoKirana?.revealPending);
    check(
      dtoKirana?.setupChecklist.some((item) => item.appKey === 'meta_ads' && !item.done) &&
        dtoKirana.setupChecklist.some((item) => item.appKey === 'whatsapp' && item.done),
      'Setup checklist: WhatsApp done, Meta Ads pending',
      dtoKirana?.setupChecklist
    );

    section('2. Kirana: new lead -> workflow greeting (legacy cadence stands down)');
    const kiranaMobile = randomMobile();
    const kiranaLead = await leadService.createManualLead(kirana.tenantId, {
      contactName: 'Ravi Kumar',
      contactPhone: kiranaMobile.e164
    } as Parameters<typeof leadService.createManualLead>[1]);
    check(
      !capturedJobs.some((job) => job.queue === LEAD_QUEUE_NAMES.OUTREACH),
      'Legacy outreach job not queued',
      capturedJobs.map((j) => j.queue)
    );
    await runDueSteps();
    const greeting = sentWhatsApp.find((m) => m.to === kiranaMobile.waId);
    check(greeting?.body.includes(AI_MARKER), 'AI greeting sent over (mocked) WhatsApp', sentWhatsApp);
    const legacyFollowUps = await prisma.leadFollowUpJob.count({ where: { tenantId: kirana.tenantId } });
    check(legacyFollowUps === 0, 'No legacy follow-up cadence scheduled', legacyFollowUps);
    const cadenceRun = await findRun(kirana.tenantId, 'common_lead_cadence', kiranaLead.id);
    check(
      cadenceRun?.status === 'WAITING' && cadenceRun.currentNodeId === 'nudge1' && cadenceRun.cancelOn.includes('whatsapp.inbound'),
      'Run waits 2h before follow-up #1 and stops on reply',
      cadenceRun
    );
    const waitJob = cadenceRun?.waitJobId ? await boss.getJobById(WORKFLOW_QUEUE_NAMES.STEP, cadenceRun.waitJobId) : null;
    check(waitJob?.state === 'created', 'Follow-up step parked in pg-boss', waitJob?.state);

    section('3. Kirana: customer reply cancels the waiting follow-ups');
    const replyResult = await workflowEngine.emit(kirana.tenantId, 'whatsapp.inbound', { leadId: kiranaLead.id });
    check(replyResult.cancelled === 1, 'Reply cancelled 1 waiting run', replyResult);
    const cancelledRun = await prisma.workflowRun.findUniqueOrThrow({ where: { id: cadenceRun!.id } });
    check(cancelledRun.status === 'CANCELLED', 'Lead cadence run CANCELLED', cancelledRun.status);
    const cancelledJob = await boss.getJobById(WORKFLOW_QUEUE_NAMES.STEP, cadenceRun!.waitJobId!);
    check(cancelledJob?.state === 'cancelled', 'Parked pg-boss step cancelled', cancelledJob?.state);

    section('4. Kirana: sale won -> personalized thank-you');
    await leadService.updateLead(kirana.tenantId, kiranaLead.id, { status: 'WON' } as Parameters<typeof leadService.updateLead>[2]);
    const sentBeforeThanks = sentWhatsApp.length;
    await runDueSteps();
    const thanks = sentWhatsApp.slice(sentBeforeThanks).find((m) => m.to === kiranaMobile.waId);
    check(thanks?.body.includes(PERSONALIZED_MARKER) && thanks.body.includes('Ravi'), 'Thank-you sent with personalized copy', thanks);
    const reorderRun = await findRun(kirana.tenantId, 'retail_reorder_reminder', kiranaLead.id);
    check(reorderRun?.status === 'WAITING', 'Re-order reminder scheduled (25 days)', reorderRun?.status);

    section('5. Kirana: Friday broadcast needs one-tap approval');
    const sweep = await workflowEngine.runScheduleSweep(fridayMorning, [kirana.tenantId]);
    check(sweep.scheduledRuns === 2, 'Friday 10:30 sweep started weekend offer + 9 AM briefing', sweep);
    const sentBeforeBroadcast = sentWhatsApp.length;
    await runDueSteps();
    check(sentWhatsApp.length === sentBeforeBroadcast, 'Nothing broadcast before approval', sentWhatsApp.length - sentBeforeBroadcast);
    const broadcastRun = await findRun(kirana.tenantId, 'retail_weekend_offer');
    check(broadcastRun?.status === 'WAITING_APPROVAL', 'Broadcast run waiting for approval', broadcastRun?.status);
    const approvalCard = await prisma.aiSuggestion.findFirst({
      where: { tenantId: kirana.tenantId, kind: 'WORKFLOW_APPROVAL', status: 'NEW' }
    });
    check(approvalCard?.tier === 'APPROVAL' && approvalCard.pendingActionId, 'Approval card posted with a pending action', approvalCard);
    const chatCard = await prisma.jeenuChatMessage.findFirst({
      where: { tenantId: kirana.tenantId, intent: 'AUTOPILOT', uiWidgetJson: { path: ['data', 'suggestionId'], equals: approvalCard!.id } }
    });
    check(chatCard, 'Approval card delivered into the owner chat', chatCard);
    const briefing = await prisma.aiSuggestion.findFirst({ where: { tenantId: kirana.tenantId, kind: 'DAILY_BRIEFING' } });
    check(briefing, 'Morning briefing card posted', briefing);

    const approveResult = await autopilotService.act(kirana.tenantId, kirana.profileId, approvalCard!.id, 'APPROVE');
    check(approveResult.status === 'EXECUTED', 'Owner approval executed', approveResult);
    const broadcastSent = sentWhatsApp.slice(sentBeforeBroadcast);
    check(broadcastSent.length === 1 && broadcastSent[0]?.to === kiranaMobile.waId, 'Weekend offer sent to the recent customer', broadcastSent);
    const broadcastDone = await prisma.workflowRun.findUniqueOrThrow({ where: { id: broadcastRun!.id } });
    check(broadcastDone.status === 'COMPLETED', 'Broadcast run COMPLETED', broadcastDone.status);
    const cardAfter = await prisma.aiSuggestion.findUniqueOrThrow({ where: { id: approvalCard!.id } });
    check(cardAfter.status === 'EXECUTED', 'Approval card marked EXECUTED', cardAfter.status);
    const chatAfter = await prisma.jeenuChatMessage.findUniqueOrThrow({ where: { id: chatCard!.id } });
    check(
      (chatAfter.uiWidgetJson as { data?: { status?: string } } | null)?.data?.status === 'EXECUTED',
      'Chat card status synced to EXECUTED',
      chatAfter.uiWidgetJson
    );

    // ---------------- NBFC ----------------
    const nbfc = await seedTenant(tenants, {
      label: 'nbfc',
      runId,
      businessName: `Kaveri Finance ${runId}`,
      businessCategory: 'Finance & Loan Services',
      businessDetails: 'NBFC giving personal and small business loans with monthly EMI collection.',
      upiId: 'kaverifinance@upi'
    });

    section('6. NBFC: finance blueprint replaces the generic flows');
    await blueprintService.generateAndInstall(nbfc.tenantId, { personalize: 'skip' });
    const bpNbfc = await prisma.tenantBlueprint.findUnique({ where: { tenantId: nbfc.tenantId } });
    check(bpNbfc?.industryKey === 'finance', "Industry resolved as 'finance'", bpNbfc?.industryKey);
    const nbfcKeys = new Set((await prisma.workflow.findMany({ where: { tenantId: nbfc.tenantId } })).map((w) => w.templateKey));
    for (const key of ['finance_loan_qualification', 'finance_document_followup', 'finance_emi_due_reminder', 'finance_overdue_escalation']) {
      check(nbfcKeys.has(key), `Workflow installed: ${key}`, [...nbfcKeys]);
    }
    check(
      !nbfcKeys.has('common_lead_cadence') && !nbfcKeys.has('common_dues_ladder'),
      'Generic lead cadence and dues ladder replaced',
      [...nbfcKeys]
    );
    check(await workflowEngine.hasActiveTrigger(nbfc.tenantId, 'invoice.overdue'), 'Legacy overdue recovery stands down (workflow active)');

    section('7. NBFC: loan enquiry greeting');
    const nbfcMobile = randomMobile();
    const nbfcLead = await leadService.createManualLead(nbfc.tenantId, {
      contactName: 'Lakshmi Narayanan',
      contactPhone: nbfcMobile.e164
    } as Parameters<typeof leadService.createManualLead>[1]);
    await runDueSteps();
    const loanRun = await findRun(nbfc.tenantId, 'finance_loan_qualification', nbfcLead.id);
    check(loanRun?.status === 'WAITING', 'Loan qualification run started and waiting', loanRun?.status);
    check(sentWhatsApp.some((m) => m.to === nbfcMobile.waId), 'Loan enquiry greeting sent', sentWhatsApp.length);

    section('8. NBFC: overdue EMI escalation with UPI link, stopped by payment');
    const invoice = await prisma.invoice.create({
      data: {
        tenantId: nbfc.tenantId,
        leadId: nbfcLead.id,
        createdByProfileId: nbfc.profileId,
        invoiceNumber: `EMI-${runId}`,
        subtotalPaise: 500_000n,
        taxPaise: 0n,
        totalPaise: 500_000n,
        dueDate: istDateAsUtcDate(pinnedNow, -2),
        status: 'SENT'
      }
    });
    const overdueSweep = await workflowEngine.runScheduleSweep(pinnedNow, [nbfc.tenantId]);
    check(overdueSweep.overdueEvents === 1, 'Sweep detected 1 overdue EMI', overdueSweep);
    const sentBeforeDues = sentWhatsApp.length;
    await runDueSteps();
    const reminder = sentWhatsApp.slice(sentBeforeDues).find((m) => m.to === nbfcMobile.waId);
    check(
      reminder?.body.includes('upi://pay') && /kaverifinance(@|%40)upi/.test(reminder.body) && !reminder.body.includes('{{'),
      'Overdue reminder sent with UPI pay link',
      reminder
    );
    const duesRun = await prisma.workflowRun.findFirst({ where: { tenantId: nbfc.tenantId, invoiceId: invoice.id } });
    check(duesRun?.status === 'WAITING', 'Escalation waits before the firm reminder', duesRun?.status);
    const paidResult = await workflowEngine.emit(nbfc.tenantId, 'invoice.paid', { invoiceId: invoice.id, leadId: nbfcLead.id });
    check(paidResult.cancelled === 1, 'Payment cancelled the escalation ladder', paidResult);

    section('9. NBFC: Autopilot flags a qualified lead nobody called');
    await pgPool.query(
      `UPDATE "Lead" SET "status" = 'QUALIFIED', "lastOutcome" = NULL,
         "updatedAt" = ($2::timestamptz AT TIME ZONE 'UTC') WHERE "id" = $1`,
      [nbfcLead.id, new Date(pinnedNow.getTime() - 60 * 60 * 1000).toISOString()]
    );
    const autopilotResult = await autopilotService.runSweepForTenant(nbfc.tenantId, pinnedNow);
    const hotCard = await prisma.aiSuggestion.findUnique({
      where: { tenantId_dedupeKey: { tenantId: nbfc.tenantId, dedupeKey: `hot:${nbfcLead.id}` } }
    });
    check(autopilotResult.posted >= 1 && hotCard?.kind === 'HOT_LEAD_UNCALLED', 'Hot-lead "call now" card posted', { autopilotResult, hotCard });
    const feed = await autopilotService.getFeed(nbfc.tenantId);
    check(feed.items.some((item) => item.id === hotCard!.id), 'Card visible in the autopilot feed', feed.items.length);
    const dismissed = await autopilotService.act(nbfc.tenantId, nbfc.profileId, hotCard!.id, 'DISMISS');
    check(dismissed.status === 'DISMISSED', 'Owner can dismiss a card', dismissed);

    section('10. Auto-setup: business intake -> tailored AI defaults per tenant');
    await prisma.tenant.update({
      where: { id: kirana.tenantId },
      data: {
        businessCategory: 'Retail / Kirana',
        productsOrServices: 'Rice, dal, cooking oil and daily essentials',
        priceRange: '₹50 – ₹2,000',
        customerType: 'B2C',
        serviceArea: 'LOCAL',
        primaryGoal: 'REPEAT_ORDERS',
        customerLanguages: ['tanglish', 'en'],
        brandTone: 'FRIENDLY_LOCAL',
        workingHoursJson: { days: 'ALL_DAYS', open: '07:00', close: '22:00' }
      }
    });
    await prisma.tenant.update({
      where: { id: nbfc.tenantId },
      data: {
        businessCategory: 'Finance / NBFC',
        productsOrServices: 'Personal loans and small business loans',
        priceRange: '₹50,000 – ₹10 lakh',
        customerType: 'B2C',
        serviceArea: 'STATE',
        primaryGoal: 'PAYMENT_RECOVERY',
        customerLanguages: ['en'],
        brandTone: 'PROFESSIONAL'
      }
    });
    const [setupKirana, setupNbfc] = await Promise.all([
      autoSetupTenantBusiness(kirana.tenantId, { ai: 'await' }),
      autoSetupTenantBusiness(nbfc.tenantId, { ai: 'await' })
    ]);
    check(setupKirana?.industryKey === 'retail' && setupNbfc?.industryKey === 'finance', 'Auto-setup resolved each industry', [
      setupKirana?.industryKey,
      setupNbfc?.industryKey
    ]);
    check(
      setupKirana?.aiSystemTone === 'friendly_local' && setupNbfc?.aiSystemTone === 'formal_english',
      'Brand tone mapped onto each BotConfig (friendly local vs formal English)',
      [setupKirana?.aiSystemTone, setupNbfc?.aiSystemTone]
    );
    for (const [label, setup] of [['Kirana', setupKirana], ['NBFC', setupNbfc]] as const) {
      check(
        setup?.quickActions.slice(0, 4).map((c) => c.label).join('|') ===
          "Launch Offer Ad|Follow Up Hot Leads|Send Today's Offer|Check Pending Dues",
        `${label}: 4 default quick-action chips installed`,
        setup?.quickActions
      );
      check(setup?.dailyBriefing.status === 'ON' && setup.dailyBriefing.hourIst === 9, `${label}: 9 AM IST briefing ON`, setup?.dailyBriefing);
      check(setup?.aiPhase === 'completed', `${label}: AI tailoring finished before onboarding returns`, setup?.aiPhase);
    }

    const [profileKirana, profileNbfc] = await Promise.all([
      prisma.tenantAiProfile.findUniqueOrThrow({ where: { tenantId: kirana.tenantId } }),
      prisma.tenantAiProfile.findUniqueOrThrow({ where: { tenantId: nbfc.tenantId } })
    ]);
    const playbookKirana = profileKirana.salesPlaybookJson as {
      persona: { name: string; role: string; intro: string };
      faqs: Array<{ answer: string }>;
    };
    const playbookNbfc = profileNbfc.salesPlaybookJson as typeof playbookKirana & {
      qualification: { hot: string[] };
    };
    check(profileKirana.playbookSource === 'ai' && playbookKirana.persona.role.includes(PLAYBOOK_MARKER), 'Kirana playbook tailored by AI', profileKirana.playbookSource);
    check(playbookKirana.persona.name === 'Jeenu', 'Persona name pinned to Jeenu even if the model renames it', playbookKirana.persona.name);
    check(
      playbookKirana.persona.intro.includes('Vanakkam') && playbookKirana.faqs.some((f) => f.answer.includes('Rice, dal')),
      'Kirana persona speaks Tanglish-first and knows its products',
      playbookKirana.persona.intro
    );
    check(
      /loan advisor/i.test(playbookNbfc.persona.role) && playbookNbfc.qualification.hot.some((r) => /loan amount/i.test(r)),
      'NBFC persona is a loan advisor with loan-specific HOT rules',
      playbookNbfc.persona.role
    );
    check(
      !JSON.stringify(playbookKirana).includes('Kaveri Finance') && !JSON.stringify(playbookNbfc).includes('Sri Murugan'),
      'No cross-tenant leakage in playbooks',
      null
    );
    const kiranaWorkflowCopy = JSON.stringify(
      await prisma.workflow.findMany({ where: { tenantId: kirana.tenantId }, select: { nodesJson: true } })
    );
    check(!kiranaWorkflowCopy.includes('Kaveri'), 'No NBFC copy inside Kirana workflows', null);
    const kiranaCadence = await prisma.workflow.findFirstOrThrow({
      where: { tenantId: kirana.tenantId, templateKey: 'common_lead_cadence' }
    });
    check(
      JSON.stringify(kiranaCadence.nodesJson).includes('{{business.products}}'),
      'Greeting instruction carries the products placeholder',
      null
    );

    const dtoAfter = await blueprintService.getBlueprint(kirana.tenantId);
    check(
      dtoAfter?.aiAgent.persona?.name === 'Jeenu' &&
        dtoAfter.aiAgent.followUpSchedule.map((s) => s.delay).join('|') === 'Instant|+2 hours|+24 hours|+3 days|+7 days',
      'Blueprint DTO exposes persona + follow-up schedule for the "Jeenu AI Ready" sheet',
      dtoAfter?.aiAgent
    );
    check(
      dtoAfter?.aiAgent.businessProfile.customerLanguages.join(',') === 'Tanglish,English',
      'Blueprint DTO shows the owner language choices',
      dtoAfter?.aiAgent.businessProfile
    );

    section('11. Auto-setup: owner edits survive re-runs; new tenants start with safe defaults');
    const edited = await tenantService.getSalesPlaybook(nbfc.tenantId);
    await tenantService.updateSalesPlaybook(nbfc.tenantId, {
      playbook: { ...edited.playbook, offerIdeas: ['Owner-written: zero processing fee till Diwali'] }
    });
    await tenantService.updateBusinessProfile(nbfc.tenantId, { brandTone: 'URGENT_OFFER' });
    const afterEdit = await tenantService.getSalesPlaybook(nbfc.tenantId);
    check(
      afterEdit.userEdited && afterEdit.playbook.offerIdeas[0]?.startsWith('Owner-written'),
      'Owner-edited playbook kept after a business profile update',
      afterEdit
    );
    const nbfcBot = await prisma.botConfig.findUniqueOrThrow({ where: { tenantId: nbfc.tenantId } });
    check(nbfcBot.aiSystemTone === 'auto_match', 'Tone change re-mapped BotConfig', nbfcBot.aiSystemTone);

    const freshProfile = await prisma.profile.create({
      data: { fullName: 'Blueprint Fresh Owner', email: `blueprint-fresh-${runId}@example.invalid`, preferredLanguage: 'en' }
    });
    const fresh = await tenantService.createTenant(freshProfile.id, {
      businessName: `Fresh Clinic ${runId}`,
      businessCategory: 'Medical / Clinic'
    });
    tenants.push({ profileId: freshProfile.id, tenantId: fresh.tenant.id });
    check(fresh.setup?.industryKey === 'medical', 'New tenant provisioned with its own blueprint', fresh.setup);
    check(
      (fresh.setup?.workflows.waitingForApp ?? 0) > 0 && fresh.setup?.dailyBriefing.status === 'ON',
      'Channel workflows WAITING_FOR_APP, briefing ON (no WhatsApp yet)',
      fresh.setup?.workflows
    );
    const freshProfileRow = await prisma.tenantAiProfile.findUnique({ where: { tenantId: fresh.tenant.id } });
    check(freshProfileRow?.playbookSource === 'defaults', 'New tenant has a default playbook without any AI call', freshProfileRow?.playbookSource);
    const freshOwnRows = await prisma.workflow.count({ where: { tenantId: fresh.tenant.id } });
    const totalTestRows = await prisma.workflow.count({
      where: { tenantId: { in: [kirana.tenantId, nbfc.tenantId, fresh.tenant.id] } }
    });
    check(freshOwnRows > 0 && totalTestRows > freshOwnRows, 'Each tenant owns its own workflow rows', { freshOwnRows, totalTestRows });

    console.log(
      `\n✅ blueprint test PASSED — ${passedChecks} checks, ${sentWhatsApp.length} mocked WhatsApp sends, ` +
        `${blockedRequests.length} other outbound call(s) blocked`
    );
  } finally {
    cancelScheduledAutoSetups();
    workflowClock.now = realClock;
    restoreQueue?.();
    restoreFetch();
    await cleanup(tenants).catch((err) => console.error('Cleanup failed:', err));
    if (bossStarted) {
      await boss.stop({ graceful: false, wait: true }).catch(() => undefined);
    }
    console.log(tenants.length ? `Cleaned up ${tenants.length} test tenant(s)` : 'No test tenant created');
  }
}

main()
  .catch((err) => {
    console.error(`\n❌ blueprint test FAILED after ${passedChecks} checks:`, err instanceof Error ? err.message : err);
    if (blockedRequests.length > 0) {
      console.error('Blocked outbound requests:', blockedRequests);
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
    await pgPool.end().catch(() => undefined);
  });
