/**
 * v1.0 revenue pipeline E2E check:
 *   Meta leadgen webhook -> Lead (NEW) -> instant AI WhatsApp greeting -> pg-boss follow-up cadence
 *   -> prospect WhatsApp reply (auto-cancel guard + AI qualification -> QUALIFIED)
 *   -> call outcome -> CLOSED_WON (₹15,000) -> Today's Pipeline KPIs.
 *
 * Safety: runs against an isolated, throw-away tenant that is deleted in `finally`. All outbound
 * HTTP (Meta Graph, WhatsApp Cloud, DeepSeek, embeddings) is intercepted, so no ad spend is incurred
 * and no real message is sent. No pg-boss workers are started; jobs the pipeline would run
 * immediately are deferred in the queue (so a deployed worker sharing this database can never pick
 * them up), executed in-process, and every job created by this run is cancelled and deleted.
 */
import crypto from 'node:crypto';
import type PgBoss from 'pg-boss';
import { env } from '../config/env.js';
import { pgPool, prisma } from '../config/prisma.js';
import { boss } from '../config/queue.js';
import { activitiesRepository } from '../modules/activities/activities.repository.js';
import { INBOX_QUEUE_NAMES, inboxService } from '../modules/inbox/inbox.service.js';
import { processInboxAiReplyJobs } from '../modules/inbox/inbox.worker.js';
import { LEAD_QUEUE_NAMES, leadService } from '../modules/leads/lead.service.js';
import {
  processMetaLeadIngestJobs,
  processOutreachLeadsJobs
} from '../modules/leads/lead.worker.js';
import {
  LEAD_FOLLOW_UP_QUEUE,
  leadFollowUpService,
  type FollowUpLeadJob
} from '../modules/leads/leadFollowUp.service.js';
import { voiceTransport, type VoiceHttpRequest } from '../modules/voice/voiceCall.providers.js';
import { ensureVoiceTablesOnce } from '../modules/voice/voiceCall.schema.js';
import { voiceCallService } from '../modules/voice/voiceCall.service.js';
import { istAt, workflowClock } from '../modules/workflows/istTime.js';
import { ensureWorkflowTablesOnce } from '../modules/workflows/workflow.schema.js';
import { encryptSecret } from '../utils/crypto.js';

const DEFERRED_QUEUES = new Set<string>([
  LEAD_QUEUE_NAMES.META_INGEST,
  LEAD_QUEUE_NAMES.OUTREACH,
  INBOX_QUEUE_NAMES.AI_REPLY
]);
const ALL_TOUCHED_QUEUES = [...DEFERRED_QUEUES, LEAD_FOLLOW_UP_QUEUE];
const DEAL_AMOUNT_RUPEES = 15000;

type CapturedJob = { queue: string; id: string | null; data: unknown; processed: boolean };
type SentWhatsApp = { phoneNumberId: string; to: string; body: string };

const capturedJobs: CapturedJob[] = [];
const sentWhatsApp: SentWhatsApp[] = [];
const blockedRequests: string[] = [];
let metaTokenExchangeCount = 0;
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

function signMetaPayload(payload: unknown): { rawBody: Buffer; signature: string } {
  const rawBody = Buffer.from(JSON.stringify(payload));
  const signature = `sha256=${crypto
    .createHmac('sha256', env.META_APP_SECRET)
    .update(rawBody)
    .digest('hex')}`;
  return { rawBody, signature };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function buildFixture() {
  const runId = crypto.randomBytes(4).toString('hex');
  const leadDigits = `9${crypto.randomInt(100_000_000, 999_999_999)}`;
  return {
    runId,
    email: `v1-pipeline-${runId}@example.invalid`,
    pageId: `${crypto.randomInt(100_000_000, 999_999_999)}${crypto.randomInt(1000, 9999)}`,
    leadgenId: `${crypto.randomInt(100_000_000, 999_999_999)}${crypto.randomInt(1000, 9999)}`,
    campaignId: `120${crypto.randomInt(100_000_000, 999_999_999)}`,
    adId: `121${crypto.randomInt(100_000_000, 999_999_999)}`,
    formId: `122${crypto.randomInt(100_000_000, 999_999_999)}`,
    phoneNumberId: `test-pnid-${runId}`,
    leadName: 'Priya Test Lead',
    leadPhoneE164: `+91${leadDigits}`,
    leadWaId: `91${leadDigits}`
  };
}

type Fixture = ReturnType<typeof buildFixture>;

function installFetchMock(fx: Fixture): () => void {
  const realFetch = globalThis.fetch;
  const deepseekEndpoint = `${env.DEEPSEEK_BASE_URL.replace(/\/+$/, '')}/chat/completions`;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.startsWith(deepseekEndpoint)) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ content?: string }>;
      };
      const systemPrompt = body.messages?.[0]?.content ?? '';
      const content = systemPrompt.includes('isHotLead')
        ? {
            replyText: 'Great choice! The 15k package includes delivery this week. Shall I call you to confirm?',
            isHotLead: true,
            leadSummary: 'Interested, budget ~₹15k, wants delivery this week.',
            confidenceScore: 0.92
          }
        : systemPrompt.includes('follow-up #')
          ? { messageText: 'Hi Priya, just checking in — any questions about our offer?' }
          : { messageText: 'Hi Priya! Thanks for your interest in our ad. What are you looking for and by when?' };
      return jsonResponse({
        id: 'mock-completion',
        model: 'mock-deepseek',
        choices: [{ message: { content: JSON.stringify(content) } }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      });
    }

    const graph = /^https:\/\/graph\.facebook\.com\/v\d+\.\d+\/(.+)$/.exec(url);
    if (graph?.[1]) {
      const path = graph[1];
      if (path.startsWith('oauth/access_token') && path.includes('fb_exchange_token')) {
        metaTokenExchangeCount += 1;
        return jsonResponse({
          access_token: `test-extended-meta-token-${fx.runId}`,
          token_type: 'bearer',
          expires_in: 60 * 24 * 60 * 60
        });
      }
      if (method === 'GET' && path.startsWith(`${fx.leadgenId}?`)) {
        return jsonResponse({
          id: fx.leadgenId,
          created_time: new Date().toISOString(),
          ad_id: fx.adId,
          ad_name: 'Test Ad',
          campaign_id: fx.campaignId,
          campaign_name: 'v1 Pipeline Test Campaign',
          form_id: fx.formId,
          field_data: [
            { name: 'full_name', values: [fx.leadName] },
            { name: 'phone_number', values: [fx.leadPhoneE164] },
            { name: 'city', values: ['Chennai'] },
            { name: 'budget', values: ['15000'] }
          ]
        });
      }
      if (method === 'POST' && path === `${encodeURIComponent(fx.phoneNumberId)}/messages`) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          to?: string;
          text?: { body?: string };
        };
        sentWhatsApp.push({
          phoneNumberId: fx.phoneNumberId,
          to: body.to ?? '',
          body: body.text?.body ?? ''
        });
        return jsonResponse({
          messaging_product: 'whatsapp',
          messages: [{ id: `wamid.TEST_${crypto.randomUUID()}` }]
        });
      }
    }

    blockedRequests.push(`${method} ${url.split('?')[0]}`);
    throw new Error(`Outbound HTTP blocked by v1 pipeline test: ${method} ${url.split('?')[0]}`);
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
    const sendOptions = DEFERRED_QUEUES.has(name)
      ? { ...options, startAfter: new Date(Date.now() + 24 * 60 * 60 * 1000) }
      : options;
    const id = await realSend(name, data, sendOptions);
    capturedJobs.push({ queue: name, id, data, processed: false });
    return id;
  };

  return () => {
    target.send = realSend;
  };
}

async function runCapturedJobs<T>(
  queue: string,
  processor: (jobs: PgBoss.Job<T>[]) => Promise<void>
): Promise<CapturedJob[]> {
  const pending = capturedJobs.filter((job) => job.queue === queue && !job.processed);
  for (const job of pending) {
    job.processed = true;
    await processor([
      { id: job.id ?? crypto.randomUUID(), name: queue, data: job.data as T, expireInSeconds: 900 }
    ]);
    if (job.id) {
      await boss.cancel(queue, job.id).catch(() => undefined);
    }
  }
  return pending;
}

async function seedTenant(fx: Fixture) {
  const profile = await prisma.profile.create({
    data: { fullName: 'v1 Pipeline Test Owner', email: fx.email, preferredLanguage: 'en' }
  });
  const tenant = await prisma.tenant.create({
    data: {
      ownerProfileId: profile.id,
      businessName: `v1 Pipeline Test Store ${fx.runId}`,
      businessCategory: 'Electronics Retail',
      businessDetails: 'Automated E2E test tenant. Safe to delete.',
      city: 'Chennai',
      onboardingCompleted: true
    }
  });

  const waToken = encryptSecret(`test-wa-token-${fx.runId}`);
  await Promise.all([
    prisma.botConfig.create({
      data: {
        tenantId: tenant.id,
        autoOutreachEnabled: true,
        aiCloserEnabled: true,
        updatedByProfileId: profile.id
      }
    }),
    prisma.tenantQuota.create({
      data: { tenantId: tenant.id, updatedByProfileId: profile.id }
    }),
    prisma.whatsAppConnection.create({
      data: {
        tenantId: tenant.id,
        wabaId: `test-waba-${fx.runId}`,
        phoneNumberId: fx.phoneNumberId,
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
        externalAccountId: fx.phoneNumberId,
        accountLabel: 'Test WhatsApp',
        accessTokenEncrypted: waToken,
        metadataJson: { phoneNumberId: fx.phoneNumberId, wabaId: `test-waba-${fx.runId}` },
        status: 'CONNECTED'
      }
    }),
    prisma.tenantIntegration.create({
      data: {
        tenantId: tenant.id,
        connectedByProfileId: profile.id,
        appKey: 'meta_ads',
        externalAccountId: `test-meta-user-${fx.runId}`,
        accountLabel: 'Test Meta Business',
        accessTokenEncrypted: encryptSecret(`test-meta-token-${fx.runId}`),
        metadataJson: { pageId: fx.pageId, pages: [{ id: fx.pageId, name: 'Test Page' }] },
        status: 'CONNECTED',
        // Inside the 7-day window, so the pre-flight Meta token extension must kick in.
        expiresAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000)
      }
    })
  ]);

  return { profileId: profile.id, tenantId: tenant.id };
}

async function cleanup(ids: { profileId: string; tenantId: string } | null): Promise<void> {
  const jobIdsByQueue = new Map<string, Set<string>>();
  const addJob = (queue: string, id: string | null | undefined) => {
    if (!id) return;
    const set = jobIdsByQueue.get(queue) ?? new Set<string>();
    set.add(id);
    jobIdsByQueue.set(queue, set);
  };
  capturedJobs.forEach((job) => addJob(job.queue, job.id));

  if (ids) {
    const followUpRows = await prisma.leadFollowUpJob
      .findMany({ where: { tenantId: ids.tenantId }, select: { bossJobId: true } })
      .catch(() => []);
    followUpRows.forEach((row) => addJob(LEAD_FOLLOW_UP_QUEUE, row.bossJobId));
  }

  for (const [queue, set] of jobIdsByQueue) {
    const jobIds = [...set];
    await boss.cancel(queue, jobIds).catch(() => undefined);
    await boss.deleteJob(queue, jobIds).catch(() => undefined);
  }

  if (ids) {
    await prisma.tenant.delete({ where: { id: ids.tenantId } }).catch((err) => {
      console.error('Cleanup: failed to delete test tenant', ids.tenantId, err);
    });
    await prisma.profile.delete({ where: { id: ids.profileId } }).catch((err) => {
      console.error('Cleanup: failed to delete test profile', ids.profileId, err);
    });
  }
}

/**
 * AI voice call: mocked Bolna dispatch built from the tenant AI profile, then the completion
 * webhook moves the lead to QUALIFIED / LOST with summary + transcript on the timeline.
 */
async function runAiVoiceCallChecks(fx: Fixture, tenantId: string, profileId: string): Promise<void> {
  section('9. AI voice call (Tamil / English) — mocked provider');
  await ensureVoiceTablesOnce();
  await prisma.tenant.update({
    where: { id: tenantId },
    data: {
      productsOrServices: 'Smartphones, LED TVs and home appliances with EMI',
      customerLanguages: ['Tamil', 'English'],
      brandTone: 'friendly'
    }
  });
  await prisma.tenantIntegration.create({
    data: {
      tenantId,
      connectedByProfileId: profileId,
      appKey: 'ai_voice_call',
      externalAccountId: 'ai_voice_call',
      accountLabel: 'Test Bolna',
      apiKeyEncrypted: encryptSecret(`test-bolna-key-${fx.runId}`),
      metadataJson: { mode: 'BYOK', provider: 'BOLNA', agentId: `test-agent-${fx.runId}` },
      status: 'CONNECTED'
    }
  });

  const [interested, notInterested] = await Promise.all([
    prisma.lead.create({
      data: {
        tenantId,
        sourceId: (await prisma.lead.findFirstOrThrow({ where: { tenantId }, select: { sourceId: true } })).sourceId,
        contactName: 'Karthik Raja',
        contactPhone: `+9198${fx.runId.replace(/\D/g, '').padEnd(8, '1').slice(0, 8)}`,
        status: 'HOT'
      }
    }),
    prisma.lead.create({
      data: {
        tenantId,
        sourceId: (await prisma.lead.findFirstOrThrow({ where: { tenantId }, select: { sourceId: true } })).sourceId,
        contactName: 'Meena S',
        contactPhone: `+9197${fx.runId.replace(/\D/g, '').padEnd(8, '2').slice(0, 8)}`,
        status: 'FOLLOW_UP'
      }
    })
  ]);

  const dispatched: VoiceHttpRequest[] = [];
  const realSend = voiceTransport.send;
  const realNow = workflowClock.now;
  workflowClock.now = () => istAt(new Date(), 11);
  voiceTransport.send = async (request) => {
    dispatched.push(request);
    return { status: 200, json: { status: 'queued', execution_id: `exec-${fx.runId}-${dispatched.length}` } };
  };

  try {
    const otherTenant = crypto.randomUUID();
    const crossTenant = await voiceCallService
      .dispatchAiLeadCall({ tenantId: otherTenant, leadId: interested.id })
      .then(() => 'DISPATCHED')
      .catch((err: { code?: string }) => err.code ?? 'ERROR');
    check(crossTenant === 'LEAD_NOT_FOUND', 'Another tenant cannot AI-call this lead', crossTenant);
    check(dispatched.length === 0, 'No provider request for a cross-tenant call', dispatched.length);

    const first = await voiceCallService.dispatchAiLeadCall({ tenantId, leadId: interested.id });
    check(first.status === 'INITIATED' && Boolean(first.providerCallId), 'Dispatch stores INITIATED with providerCallId', first);
    check(first.languageStyle === 'TANGLISH', 'Tamil + English profile -> Tanglish call', first.languageStyle);
    const body = JSON.parse(dispatched[0]!.body) as Record<string, unknown>;
    const userData = body['user_data'] as Record<string, string>;
    check(body['agent_id'] === `test-agent-${fx.runId}`, 'Bolna payload uses the tenant agent id', body['agent_id']);
    check(body['recipient_phone_number'] === interested.contactPhone, 'Bolna payload dials the lead phone', body['recipient_phone_number']);
    check(userData['business_name']?.includes(fx.runId), 'Call context carries the business name', userData['business_name']);
    check(userData['call_context']?.includes('Smartphones, LED TVs'), 'Call context carries productsOrServices', null);
    check(dispatched[0]!.headers['Authorization'] === `Bearer test-bolna-key-${fx.runId}`, 'BYOK key decrypted for the request', null);

    const inProgress = await voiceCallService
      .dispatchAiLeadCall({ tenantId, leadId: interested.id })
      .then(() => 'DISPATCHED')
      .catch((err: { code?: string }) => err.code ?? 'ERROR');
    check(inProgress === 'AI_CALL_IN_PROGRESS', 'Second call blocked while the first is ringing', inProgress);

    const tokenRow = await pgPool.query<{ webhookToken: string }>(
      `SELECT "webhookToken" FROM "AiVoiceCall" WHERE "id" = $1`,
      [first.callId]
    );
    const token = tokenRow.rows[0]!.webhookToken;

    const forged = await voiceCallService
      .handleCallWebhook({ providerCallId: first.providerCallId, outcome: 'NOT_INTERESTED' }, 'wrong-token')
      .then(() => 'ACCEPTED')
      .catch((err: { code?: string }) => err.code ?? 'ERROR');
    check(forged === 'VOICE_WEBHOOK_UNAUTHORIZED', 'Webhook with a wrong token is rejected', forged);

    const done = await voiceCallService.handleCallWebhook(
      {
        providerCallId: first.providerCallId,
        durationSec: 94,
        outcome: 'INTERESTED',
        summary: 'Wants a 55-inch LED TV on EMI, will visit the store Saturday.',
        transcript: 'Agent: Vanakkam Karthik!\nCustomer: Haan, TV EMI la venum.'
      },
      token
    );
    check(done.outcome === 'INTERESTED' && done.leadStatus === 'QUALIFIED', 'INTERESTED -> lead QUALIFIED', done);
    check(
      JSON.stringify(done.invalidateScreens) === JSON.stringify(['LEADS', 'LIVE_ACTIVITIES']),
      'Webhook returns invalidateScreens LEADS + LIVE_ACTIVITIES',
      done.invalidateScreens
    );
    const qualified = await prisma.lead.findUniqueOrThrow({ where: { id: interested.id } });
    check(qualified.status === 'QUALIFIED' && qualified.aiSummary?.includes('55-inch'), 'Lead status + AI summary updated', qualified.status);
    const activity = await prisma.leadActivity.findFirst({
      where: { tenantId, leadId: interested.id, activityType: 'AI_CALL', outcome: 'INTERESTED' }
    });
    check(activity?.notes?.includes('Transcript:') && activity.notes.includes('TV EMI'), 'Summary + transcript saved to lead activity', activity?.notes);

    const replay = await voiceCallService.handleCallWebhook({ providerCallId: first.providerCallId, outcome: 'INTERESTED' }, token);
    check(replay.duplicate === true, 'Replayed webhook is idempotent', replay);

    await leadFollowUpService.scheduleFollowUpCadence(tenantId, notInterested.id, { reason: 'AI_CALL_TEST' });
    const second = await voiceCallService.dispatchAiLeadCall({ tenantId, leadId: notInterested.id });
    const secondToken = (
      await pgPool.query<{ webhookToken: string }>(`SELECT "webhookToken" FROM "AiVoiceCall" WHERE "id" = $1`, [second.callId])
    ).rows[0]!.webhookToken;
    const lost = await voiceCallService.handleCallWebhook(
      { execution_id: second.providerCallId, status: 'completed', extracted_data: { outcome: 'not interested' }, summary: 'Already bought elsewhere.' },
      secondToken
    );
    check(lost.leadStatus === 'LOST', 'NOT_INTERESTED (Bolna payload) -> lead LOST', lost);
    const pendingAfterLost = await prisma.leadFollowUpJob.count({
      where: { tenantId, leadId: notInterested.id, status: 'SCHEDULED' }
    });
    check(pendingAfterLost === 0, 'Pending follow-ups cancelled for a not-interested lead', pendingAfterLost);

    const listed = await leadService.listLeads(tenantId, { limit: 20 });
    const listedLead = listed.items.find((item) => item.id === interested.id);
    check(listedLead?.latestAiCall?.outcome === 'INTERESTED', 'Lead list exposes the latest AI call', listedLead?.latestAiCall);
    const foreign = await voiceCallService.listCallsForLead(crypto.randomUUID(), interested.id);
    check(foreign.length === 0, 'AI call history is tenant-scoped', foreign.length);
  } finally {
    voiceTransport.send = realSend;
    workflowClock.now = realNow;
  }
}

async function main(): Promise<void> {
  const fx = buildFixture();
  const restoreFetch = installFetchMock(fx);
  let ids: { profileId: string; tenantId: string } | null = null;
  let restoreQueue: (() => void) | null = null;
  let bossStarted = false;

  console.log(`v1 revenue pipeline E2E (run ${fx.runId}) — external HTTP mocked, ₹0 spend`);

  try {
    await ensureWorkflowTablesOnce();
    await boss.start();
    bossStarted = true;
    for (const queue of ALL_TOUCHED_QUEUES) {
      await boss.createQueue(queue);
    }
    restoreQueue = installQueueCapture();

    ids = await seedTenant(fx);
    const { tenantId, profileId } = ids;

    section('1. Meta Leadgen webhook -> Lead capture');
    const leadgenPayload = {
      object: 'page',
      entry: [
        {
          id: fx.pageId,
          time: Math.floor(Date.now() / 1000),
          changes: [
            {
              field: 'leadgen',
              value: {
                leadgen_id: fx.leadgenId,
                page_id: fx.pageId,
                form_id: fx.formId,
                ad_id: fx.adId,
                campaign_id: fx.campaignId
              }
            }
          ]
        }
      ]
    };
    const signedLeadgen = signMetaPayload(leadgenPayload);

    const forged = await leadService
      .handleMetaWebhookEvent(signedLeadgen.rawBody, `sha256=${'0'.repeat(64)}`, leadgenPayload)
      .then(() => 'accepted')
      .catch((err: { code?: string }) => err.code ?? 'error');
    check(forged === 'INVALID_WEBHOOK_SIGNATURE', 'Forged Meta webhook signature is rejected', forged);

    const webhookResult = await leadService.handleMetaWebhookEvent(
      signedLeadgen.rawBody,
      signedLeadgen.signature,
      leadgenPayload
    );
    check(webhookResult.enqueued === 1, 'Signed leadgen event enqueued for ingest', webhookResult);

    const ingested = await runCapturedJobs(LEAD_QUEUE_NAMES.META_INGEST, processMetaLeadIngestJobs);
    check(ingested.length === 1, 'Meta ingest job processed', ingested.length);

    const metaRow = await prisma.tenantIntegration.findUniqueOrThrow({
      where: { tenantId_appKey: { tenantId, appKey: 'meta_ads' } },
      select: { expiresAt: true, status: true }
    });
    check(metaTokenExchangeCount >= 1, 'Pre-flight Meta long-lived token extension called', metaTokenExchangeCount);
    check(
      metaRow.status === 'CONNECTED' &&
        (metaRow.expiresAt?.getTime() ?? 0) > Date.now() + 50 * 24 * 60 * 60 * 1000,
      'Meta token expiry extended (~60 days) and integration stays CONNECTED',
      metaRow
    );

    const lead = await prisma.lead.findUnique({
      where: { tenantId_contactPhone: { tenantId, contactPhone: fx.leadPhoneE164 } },
      include: { source: { select: { code: true } } }
    });
    check(lead, 'Lead upserted in PostgreSQL', lead);
    if (!lead) return;
    const leadId = lead.id;
    const leadMeta = (lead.metadataJson ?? {}) as Record<string, unknown>;
    check(lead.status === 'NEW', "Lead status is 'NEW'", lead.status);
    check(lead.contactName === fx.leadName, 'Lead name captured', lead.contactName);
    check(lead.campaignId === fx.campaignId, 'Lead campaignId captured', lead.campaignId);
    check(
      lead.source.code === 'meta_ad' && leadMeta['source'] === 'META_ADS',
      "Lead source is META_ADS ('meta_ad') with metadataJson",
      { code: lead.source.code, metaSource: leadMeta['source'] }
    );

    section('2. Instant AI WhatsApp greeting');
    const greetingJobs = capturedJobs.filter((job) => job.queue === LEAD_QUEUE_NAMES.OUTREACH);
    check(
      greetingJobs.length === 1 &&
        (greetingJobs[0]?.data as { isMetaInstantGreeting?: boolean }).isMetaInstantGreeting === true,
      'Instant greeting job queued (bypasses cold-outreach gate)',
      greetingJobs.map((job) => job.data)
    );
    await runCapturedJobs(LEAD_QUEUE_NAMES.OUTREACH, processOutreachLeadsJobs);
    const greeting = sentWhatsApp.find((msg) => msg.to === fx.leadWaId);
    check(greeting, 'AI greeting sent to the lead over (mocked) WhatsApp Cloud API', sentWhatsApp);
    const greetingRow = await prisma.message.findFirst({
      where: { tenantId, conversation: { leadId }, senderType: 'AI_BOT', deliveryStatus: 'OUTREACH_SENT' }
    });
    check(greetingRow, 'Greeting persisted in the lead conversation', greetingRow);

    section('3. pg-boss follow-up cadence');
    const scheduled = await prisma.leadFollowUpJob.findMany({
      where: { tenantId, leadId, status: 'SCHEDULED' },
      orderBy: { stepIndex: 'asc' }
    });
    check(
      JSON.stringify(scheduled.map((row) => row.delayLabel)) ===
        JSON.stringify(['+2 hours', '+24 hours', '+3 days', '+7 days']),
      'Follow-ups scheduled at +2h, +24h, +3d, +7d',
      scheduled.map((row) => row.delayLabel)
    );
    for (const row of scheduled) {
      const job = row.bossJobId ? await boss.getJobById(LEAD_FOLLOW_UP_QUEUE, row.bossJobId) : null;
      check(job?.state === 'created', `pg-boss job for ${row.delayLabel} is queued`, job?.state);
    }

    const firstStep = scheduled[0];
    if (!firstStep?.bossJobId) throw new Error('First follow-up step missing pg-boss job');
    await leadFollowUpService.processFollowUpJobs([
      {
        id: firstStep.bossJobId,
        name: LEAD_FOLLOW_UP_QUEUE,
        expireInSeconds: 7200,
        data: {
          tenantId,
          leadId,
          followUpRowId: firstStep.id,
          stepIndex: firstStep.stepIndex,
          totalSteps: scheduled.length,
          delayLabel: firstStep.delayLabel
        } satisfies FollowUpLeadJob
      }
    ]);
    await boss.cancel(LEAD_FOLLOW_UP_QUEUE, firstStep.bossJobId).catch(() => undefined);
    const firstStepAfter = await prisma.leadFollowUpJob.findUniqueOrThrow({ where: { id: firstStep.id } });
    const leadAfterFollowUp = await prisma.lead.findUniqueOrThrow({ where: { id: leadId } });
    check(firstStepAfter.status === 'SENT', 'Follow-up #1 (+2h) delivered when due', firstStepAfter.status);
    check(leadAfterFollowUp.status === 'FOLLOW_UP', "Lead moves to 'FOLLOW_UP' after silence", leadAfterFollowUp.status);

    section('4. Prospect replies on WhatsApp -> auto-cancel + AI qualification');
    const replyPayload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: `test-waba-${fx.runId}`,
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: fx.phoneNumberId, display_phone_number: '919000000000' },
                contacts: [{ wa_id: fx.leadWaId, profile: { name: fx.leadName } }],
                messages: [
                  {
                    id: `wamid.IN_${fx.runId}`,
                    from: fx.leadWaId,
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: 'text',
                    text: { body: 'Yes interested! Budget around 15k, need delivery this week. Price?' }
                  }
                ]
              }
            }
          ]
        }
      ]
    };
    const signedReply = signMetaPayload(replyPayload);
    const inboundResult = await inboxService.handleWhatsAppWebhookEvent(
      signedReply.rawBody,
      signedReply.signature,
      replyPayload
    );
    check(
      inboundResult.processed === 1 && inboundResult.aiEnqueued === 1,
      'Inbound reply stored and AI qualification reply queued',
      inboundResult
    );

    const remaining = await prisma.leadFollowUpJob.findMany({
      where: { tenantId, leadId, stepIndex: { gt: 1 } }
    });
    check(
      remaining.length === 3 &&
        remaining.every(
          (row) => row.status === 'CANCELLED' && row.cancelReason === 'CUSTOMER_REPLIED_WHATSAPP'
        ),
      'Remaining follow-ups auto-cancelled on reply',
      remaining.map((row) => [row.status, row.cancelReason])
    );
    for (const row of remaining) {
      const job = row.bossJobId ? await boss.getJobById(LEAD_FOLLOW_UP_QUEUE, row.bossJobId) : null;
      check(job?.state === 'cancelled', `pg-boss job for ${row.delayLabel} cancelled`, job?.state);
    }

    const sentBeforeAiReply = sentWhatsApp.length;
    await runCapturedJobs(INBOX_QUEUE_NAMES.AI_REPLY, processInboxAiReplyJobs);
    const qualifiedLead = await prisma.lead.findUniqueOrThrow({ where: { id: leadId } });
    check(sentWhatsApp.length === sentBeforeAiReply + 1, 'AI qualification reply sent on WhatsApp', sentWhatsApp.length);
    check(qualifiedLead.status === 'QUALIFIED', "Lead promoted to 'QUALIFIED' on buying intent", qualifiedLead.status);
    check(qualifiedLead.nextFollowUpAt === null, 'No pending follow-up remains on the lead', qualifiedLead.nextFollowUpAt);

    section('5. Call outcome -> CLOSED_WON (₹15,000) -> pipeline KPIs');
    const callbackAt = new Date(Date.now() + 26 * 60 * 60 * 1000);
    const afterCallback = await leadService.logLeadActivity(tenantId, profileId, leadId, {
      outcome: 'CALL_BACK_LATER',
      notes: 'Asked to call back tomorrow evening.',
      nextFollowUpAt: callbackAt.toISOString()
    });
    check(afterCallback.status === 'FOLLOW_UP', "CALL_BACK_LATER sets 'FOLLOW_UP'", afterCallback.status);
    const rescheduled = await prisma.leadFollowUpJob.findMany({
      where: { tenantId, leadId, status: 'SCHEDULED' },
      orderBy: { stepIndex: 'asc' }
    });
    check(
      rescheduled.length === 4 &&
        Math.abs((rescheduled[0]?.scheduledFor.getTime() ?? 0) - callbackAt.getTime()) < 5000,
      'Cadence re-scheduled from the requested callback time',
      rescheduled.map((row) => row.scheduledFor)
    );

    const won = await leadService.logLeadActivity(tenantId, profileId, leadId, {
      outcome: 'CLOSED_WON',
      notes: 'Paid via UPI.',
      dealAmount: DEAL_AMOUNT_RUPEES
    });
    check(won.status === 'WON', "CLOSED_WON sets 'WON'", won.status);
    check(won.dealAmountPaise === String(DEAL_AMOUNT_RUPEES * 100), 'Deal amount stored as ₹15,000', won.dealAmountPaise);

    const stillScheduled = await prisma.leadFollowUpJob.count({
      where: { tenantId, leadId, status: 'SCHEDULED' }
    });
    check(stillScheduled === 0, 'All follow-ups stopped once the sale is closed', stillScheduled);
    for (const row of rescheduled) {
      const job = row.bossJobId ? await boss.getJobById(LEAD_FOLLOW_UP_QUEUE, row.bossJobId) : null;
      check(job?.state === 'cancelled', `pg-boss job ${row.delayLabel} cancelled after WON`, job?.state);
    }

    const callLogs = await prisma.leadActivity.count({
      where: { tenantId, leadId, activityType: 'CALL_LOG' }
    });
    check(callLogs === 2, 'Both call outcomes logged as lead activity', callLogs);

    const snapshot = await activitiesRepository.getLiveWorkspaceSnapshot(tenantId);
    const pipeline = snapshot?.pipeline;
    check(pipeline?.leadsTodayCount === 1, "Today's Pipeline: 1 new lead today", pipeline?.leadsTodayCount);
    check(pipeline?.wonTodayCount === 1, "Today's Pipeline: 1 sale closed today", pipeline?.wonTodayCount);
    check(
      pipeline?.wonRevenueTodayPaise === BigInt(DEAL_AMOUNT_RUPEES * 100),
      "Today's Pipeline: ₹15,000 closed revenue",
      pipeline?.wonRevenueTodayPaise
    );
    check(pipeline?.pendingFollowUpsCount === 0, "Today's Pipeline: no pending follow-ups", pipeline?.pendingFollowUpsCount);

    const closedToday = await leadService.listLeads(tenantId, { closedToday: true, limit: 20 });
    check(
      closedToday.items.length === 1 && closedToday.items[0]?.id === leadId,
      '"Sales Closed Today" list returns the won lead',
      closedToday.items.map((item) => item.id)
    );

    await runAiVoiceCallChecks(fx, tenantId, profileId);

    console.log(
      `\n✅ v1 pipeline PASSED — ${passedChecks} checks, ${sentWhatsApp.length} mocked WhatsApp sends, ` +
        `${blockedRequests.length} other outbound call(s) blocked`
    );
    if (blockedRequests.length > 0) {
      console.log('Blocked (non-critical) outbound calls:', [...new Set(blockedRequests)]);
    }
  } finally {
    restoreQueue?.();
    restoreFetch();
    await cleanup(ids).catch((err) => console.error('Cleanup failed:', err));
    if (bossStarted) {
      await boss.stop({ graceful: false, wait: true }).catch(() => undefined);
    }
    console.log(ids ? `Cleaned up test tenant ${ids.tenantId}` : 'No test tenant created');
  }
}

main()
  .catch((err) => {
    console.error(`\n❌ v1 pipeline FAILED after ${passedChecks} checks:`, err instanceof Error ? err.message : err);
    if (blockedRequests.length > 0) {
      console.error('Blocked outbound requests:', blockedRequests);
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
    await pgPool.end().catch(() => undefined);
  });
