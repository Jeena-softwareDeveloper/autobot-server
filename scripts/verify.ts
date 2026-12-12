/**
 * End-to-end verification against the real database with a throwaway profile + tenant.
 * Usage: npm run verify            (cleans up afterwards)
 *        npm run verify -- --keep  (keeps the test tenant for inspection)
 */
import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pool, query, queryOne } from '../src/db/pool';
import { getHistory } from '../src/domain/chat';
import { scheduleFollowUp } from '../src/domain/followups';
import { upsertLead } from '../src/domain/leads';
import { getPlaybook, onboardingTemplate } from '../src/domain/onboarding';
import { businessContext, getTenant, setAssistantName } from '../src/domain/tenants';
import { listPendingActions, resolvePendingAction } from '../src/domain/pending';
import { createTenant } from '../src/domain/tenantAdmin';
import { processMetaWebhook, processVoiceWebhook } from '../src/domain/webhooks';
import { registerWorkflowEventListener } from '../src/domain/workflowEngine';
import { restApp } from '../src/http/app';
import { istDateKey, istDayStart } from '../src/lib/ist';
import { signToken } from '../src/lib/jwt';
import { handleChat } from '../src/mastra/chatEngine';
import { buildCatalog, getBaseApps } from '../src/registry/appRegistry';
import { prepareAppAction } from '../src/registry/chatActions';
import { listConnections, saveConnection } from '../src/registry/connections';
import { isExecutable } from '../src/registry/executor';
import { buildAuthorizationUrl } from '../src/registry/oauth';

const keep = process.argv.includes('--keep');
const results: Array<{ section: string; name: string; ok: boolean; detail?: string; soft?: boolean }> = [];
let section = '';
const check = (name: string, ok: boolean, detail?: string, soft = false) => {
  results.push({ section, name, ok, detail, soft });
  console.log(`  ${ok ? 'PASS' : soft ? 'WARN' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const heading = (title: string) => {
  section = title;
  console.log(`\n▶ ${title}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith('.ts') ? [full] : [];
  });
}

async function main() {
  registerWorkflowEventListener();
  const tag = randomBytes(4).toString('hex');
  const profile = (await queryOne<{ id: string }>(
    `insert into "Profile" ("fullName", email, "emailVerified", "updatedAt") values ($1, $2, true, now()) returning id`,
    [`Verify ${tag}`, `verify-${tag}@jeenora.test`]
  ))!;
  const { tenant } = await createTenant(profile.id, { businessName: `Verify Stores ${tag}`, businessCategory: 'General' });
  const tenantId = tenant.id;
  const profileId = profile.id;
  console.log(`Test tenant ${tenantId} (profile ${profileId})`);

  try {
    // ------------------------------------------------------------------
    heading('1. All apps list dynamically from the registry');
    const apps = [...getBaseApps().values()];
    const visible = apps.filter((a) => !a.hidden);
    check('Registry loads catalog + overlays', apps.length >= 700, `${apps.length} apps (${visible.length} visible)`);
    const catalog = await buildCatalog(tenantId, await listConnections(tenantId));
    check('Catalog returns every visible app', catalog.length === visible.length, `${catalog.length} items`);
    check(
      'Featured apps come first in rank order',
      catalog.slice(0, 3).map((a) => a.appKey).join(',') === 'meta_ads,whatsapp,ai_voice_call',
      catalog.slice(0, 3).map((a) => a.appKey).join(', ')
    );
    const statuses = new Set(catalog.map((a) => a.status));
    check('Per-tenant status values present', statuses.has('NOT_CONNECTED') && [...statuses].every((s) => ['CONNECTED', 'MANAGED_READY', 'NOT_CONNECTED'].includes(s)), [...statuses].join(', '));
    check('Managed app is 1-tap ready before onboarding', catalog.find((a) => a.appKey === 'ai_voice_call')?.status === 'MANAGED_READY', catalog.find((a) => a.appKey === 'ai_voice_call')?.status);
    const registryDir = join(process.cwd(), 'src', 'registry');
    const literalHits = sourceFiles(registryDir)
      .filter((f) => /['"](meta_ads|whatsapp|ai_voice_call|jeenu_workflow)['"]/.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(registryDir.length + 1));
    check('Registry code has no hardcoded app keys', literalHits.length === 0, literalHits.join(', ') || 'clean');

    const token = signToken('access', profileId);
    const http = (path: string, init: RequestInit = {}, withTenant = true) =>
      restApp.fetch(
        new Request(`http://local/api/v1${path}`, {
          ...init,
          headers: { Authorization: `Bearer ${token}`, ...(withTenant ? { 'x-tenant-id': tenantId } : {}), 'Content-Type': 'application/json', ...(init.headers ?? {}) }
        })
      );
    const res = await http('/integrations');
    const body = (await res.json()) as { success: boolean; data: unknown[] };
    check('GET /api/v1/integrations returns the catalog envelope', res.status === 200 && body.success && body.data.length === visible.length, `HTTP ${res.status}, ${body.data?.length} apps`);
    const unauth = await restApp.fetch(new Request('http://local/api/v1/integrations/catalog'));
    check('Tenant routes reject missing token', unauth.status === 401, `HTTP ${unauth.status}`);
    const noTenant = await http('/tenants/mine', {}, false);
    check('Profile routes work without a tenant header', noTenant.status === 200, `HTTP ${noTenant.status}`);

    // ------------------------------------------------------------------
    heading('1b. Meta Login for Business OAuth URL parity');
    const metaApp = getBaseApps().get('meta_ads');
    const waApp = getBaseApps().get('whatsapp');
    if (metaApp && process.env.META_APP_ID && process.env.META_APP_SECRET && process.env.META_ADS_CONFIG_ID) {
      const metaUrl = new URL(await buildAuthorizationUrl(metaApp, tenantId, profileId));
      check('Meta Ads uses facebook dialog/oauth', metaUrl.hostname.includes('facebook.com') && metaUrl.pathname.includes('/dialog/oauth'), metaUrl.origin + metaUrl.pathname);
      check('Meta Ads passes config_id', metaUrl.searchParams.get('config_id') === process.env.META_ADS_CONFIG_ID, metaUrl.searchParams.get('config_id') ?? 'missing');
      check('Meta Ads passes override_default_response_type=true', metaUrl.searchParams.get('override_default_response_type') === 'true');
      check('Meta Ads response_type=code', metaUrl.searchParams.get('response_type') === 'code');
      check('Meta Ads omits conflicting scope with config_id', !metaUrl.searchParams.has('scope'));
      check(
        'Meta Ads redirect_uri matches META_REDIRECT_URI',
        metaUrl.searchParams.get('redirect_uri') === (process.env.META_REDIRECT_URI ?? ''),
        metaUrl.searchParams.get('redirect_uri') ?? 'missing'
      );
      check('Meta Ads client_id is META_APP_ID', metaUrl.searchParams.get('client_id') === process.env.META_APP_ID);
    } else {
      check('Meta Ads OAuth env present for URL check', false, 'META_APP_ID / META_APP_SECRET / META_ADS_CONFIG_ID', true);
    }
    if (waApp && process.env.META_APP_ID && process.env.META_APP_SECRET && process.env.META_WA_CONFIG_ID) {
      const waUrl = new URL(await buildAuthorizationUrl(waApp, tenantId, profileId));
      check('WhatsApp passes config_id', waUrl.searchParams.get('config_id') === process.env.META_WA_CONFIG_ID, waUrl.searchParams.get('config_id') ?? 'missing');
      check('WhatsApp passes override_default_response_type=true', waUrl.searchParams.get('override_default_response_type') === 'true');
      check('WhatsApp omits conflicting scope with config_id', !waUrl.searchParams.has('scope'));
      check(
        'WhatsApp redirect_uri matches META_WA_REDIRECT_URI',
        waUrl.searchParams.get('redirect_uri') === (process.env.META_WA_REDIRECT_URI ?? ''),
        waUrl.searchParams.get('redirect_uri') ?? 'missing'
      );
    } else {
      check('WhatsApp OAuth env present for URL check', false, 'META_APP_ID / META_APP_SECRET / META_WA_CONFIG_ID', true);
    }
    const metaCb = await restApp.fetch(new Request('http://local/api/v1/tenants/oauth/META_ADS/callback?error=access_denied&state=x'));
    check('META_ADS callback route is registered (public)', metaCb.status === 302 || metaCb.status === 200, `HTTP ${metaCb.status}`);
    const waCb = await restApp.fetch(new Request('http://local/api/v1/oauth/whatsapp/callback?error=access_denied&state=x'));
    check('WhatsApp callback route is registered (public)', waCb.status === 302 || waCb.status === 200, `HTTP ${waCb.status}`);

    // ------------------------------------------------------------------
    heading('2. Chat onboarding auto-builds tenant defaults');
    const first = await handleChat(tenantId, profileId, { message: 'Hi' });
    check('First chat shows onboarding questions', first.intent === 'ASK_QUESTIONS' && first.uiWidget?.type === 'GUIDED_QUESTIONS', first.intent);
    check('Unnamed assistant reports null name', first.assistantName === null, String(first.assistantName));
    const questions = (first.uiWidget?.data['questions'] as Array<{ id: string; label: string }>) ?? [];
    check('Onboarding asks for the assistant name', questions.some((q) => q.id === 'assistantName'), questions.find((q) => q.id === 'assistantName')?.label);
    const answers: Record<string, string> = {
      assistantName: `Anbu ${tag}`,
      businessCategory: 'Retail / Kirana (Retail / Kirana)',
      productsOrServices: 'Rice, oil, organic groceries',
      city: 'Coimbatore',
      customerLanguages: 'Tamil, English',
      primaryGoal: 'Get more leads (MORE_LEADS)',
      priceRange: '₹200 – ₹5,000',
      workingHours: '8 AM – 9 PM, all days'
    };
    const submission = `[Submitted Answers · ${onboardingTemplate().guidedQuestions.workflowKey}]\n${questions
      .map((q) => `- ${q.label} (${q.id}): ${answers[q.id] ?? ''}`)
      .join('\n')}`;
    const done = await handleChat(tenantId, profileId, { message: submission, sessionId: first.sessionId });
    check('Submitting answers returns a setup card', done.uiWidget?.type === 'GENERATIVE_UI', done.replyText);
    const t = await queryOne(`select * from "Tenant" where id = $1`, [tenantId]);
    check('Tenant profile saved from answers', t?.onboardingCompleted && t.city === 'Coimbatore' && t.primaryGoal === 'MORE_LEADS', `${t?.businessCategory} · ${t?.city} · ${t?.primaryGoal}`);
    const aiProfile = await queryOne(`select "playbookSource", "salesPlaybookJson" from "TenantAiProfile" where "tenantId" = $1`, [tenantId]);
    check('Sales persona generated', Boolean(aiProfile?.salesPlaybookJson?.persona?.intro), `source=${aiProfile?.playbookSource}`);
    check(
      'Assistant name saved and used by the persona',
      done.assistantName === answers['assistantName'] && aiProfile?.salesPlaybookJson?.persona?.name === answers['assistantName'],
      `${done.assistantName} · "${aiProfile?.salesPlaybookJson?.persona?.intro}"`
    );
    const mine = (await (await http('/tenants/mine', {}, false)).json()) as { data: Array<{ id: string; assistantName: string | null }> };
    const historyRes = (await (await http('/jeenu/history')).json()) as { data: { assistantName: string | null } };
    check(
      'assistantName returned by /tenants/mine and /jeenu/history',
      mine.data.find((x) => x.id === tenantId)?.assistantName === answers['assistantName'] && historyRes.data.assistantName === answers['assistantName']
    );
    await setAssistantName(tenantId, 'Kavya');
    const renamed = await getPlaybook(tenantId);
    const renamedTenant = await getTenant(tenantId);
    check(
      'Rename updates persona, intro and template context',
      renamed.playbook?.persona.name === 'Kavya' && !renamed.playbook.persona.intro.includes(answers['assistantName']!) && businessContext(renamedTenant!).assistantName === 'Kavya',
      `"${renamed.playbook?.persona.intro}"`
    );
    const wfRows = await query<{ templateKey: string }>(`select "templateKey" from "Workflow" where "tenantId" = $1`, [tenantId]);
    check('Industry workflows installed (retail + common)', wfRows.some((w) => w.templateKey.startsWith('retail_')) && wfRows.some((w) => w.templateKey.startsWith('common_')), `${wfRows.length} workflows`);
    check('Bot config + blueprint created', Boolean(await queryOne(`select 1 from "BotConfig" where "tenantId" = $1`, [tenantId])) && Boolean(await queryOne(`select 1 from "TenantBlueprint" where "tenantId" = $1`, [tenantId])));
    const voiceConn = (await listConnections(tenantId)).get('ai_voice_call');
    check('Managed voice app auto-activated', voiceConn?.status === 'CONNECTED', voiceConn?.accountLabel ?? 'missing');

    // ------------------------------------------------------------------
    heading('3. App actions execute dynamically from their schema');
    const notConnected = await prepareAppAction({ tenantId, profileId, appKey: 'meta_ads', actionKey: 'list_campaigns', inputs: {} });
    check('Unconnected app → CONNECT_APP card', notConnected.status === 'NEEDS_CONNECTION' && 'widget' in notConnected && notConnected.widget.type === 'CONNECT_APP', notConnected.status);
    const missing = await prepareAppAction({ tenantId, profileId, appKey: 'ai_voice_call', actionKey: 'call_lead', inputs: {} });
    const missingQs = missing.status === 'NEEDS_INPUT' ? (missing.widget.data['questions'] as Array<{ id: string }>) : [];
    check('Missing required input → GUIDED_QUESTIONS from props', missing.status === 'NEEDS_INPUT' && missingQs.some((q) => q.id === 'leadId'), missingQs.map((q) => q.id).join(', '));
    const { lead } = await upsertLead(tenantId, profileId, { contactName: 'Priya Verify', contactPhone: `98${String(Date.now()).slice(-8)}`, sourceCode: 'manual' });
    const guided = await handleChat(tenantId, profileId, { message: `[Submitted Answers · ai_voice_call.call_lead]\n- Lead (leadId): ${lead.id}\n- Language (languageCode): English (en-IN)` });
    const pendingId = guided.uiWidget?.data['pendingActionId'] as string | undefined;
    check('Guided answers → ACTION_PREVIEW awaiting approval', guided.intent === 'ACTION_EXECUTION' && Boolean(pendingId), guided.replyText);
    const approved = await resolvePendingAction(tenantId, profileId, pendingId!, 'APPROVE');
    const call = await queryOne(`select * from "AiVoiceCall" where "tenantId" = $1 and "leadId" = $2`, [tenantId, lead.id]);
    check('Approve executes the action from metadata steps', approved.executed && call?.languageCode === 'en-IN', `mode=${call?.mode} provider=${call?.provider} id=${call?.providerCallId}`);
    const logged = await queryOne(`select status from "UnifiedExecutionLog" where "tenantId" = $1 and "actionKey" = 'call_lead' order by "createdAt" desc limit 1`, [tenantId]);
    check('Execution logged', logged?.status === 'SUCCESS');
    const catalogOnly = apps.find((a) => a.source === 'catalog' && a.auth.authType !== 'NONE' && a.actions.length > 0 && !a.actions.some(isExecutable));
    if (catalogOnly) {
      await saveConnection({ tenantId, profileId, appKey: catalogOnly.appKey, credentials: { apiKey: 'verify' }, accountLabel: 'verify' });
      const r = await prepareAppAction({ tenantId, profileId, appKey: catalogOnly.appKey, actionKey: catalogOnly.actions[0]!.key, inputs: {} });
      check('Catalog-only action reports it has no runtime', r.status === 'ERROR' && r.code === 'ACTION_NOT_EXECUTABLE', `${catalogOnly.appKey}.${catalogOnly.actions[0]!.key}`);
    }

    const agent = await handleChat(tenantId, profileId, { message: 'Show my latest leads' });
    check('LLM agent turn uses a registry tool', agent.uiWidget !== null, `${agent.intent}: ${agent.replyText.slice(0, 80)}`, true);
    const rename = await handleChat(tenantId, profileId, { message: 'From now on your name is Meena.' });
    const renamedRow = await getTenant(tenantId);
    check('Owner can rename the assistant in chat', rename.assistantName === 'Meena' && renamedRow?.assistantName === 'Meena', `${rename.assistantName}: ${rename.replyText.slice(0, 80)}`, true);

    // ------------------------------------------------------------------
    heading('4. IST daily reset keeps schedules and pending work');
    const follow = await scheduleFollowUp({ tenantId, leadId: lead.id });
    const second = await handleChat(tenantId, profileId, { message: `[Submitted Answers · ai_voice_call.call_lead]\n- Lead (leadId): ${lead.id}` });
    const carryId = second.uiWidget?.data['pendingActionId'] as string;
    const before = {
      jobs: (await queryOne<{ n: number }>(`select count(*)::int as n from "LeadFollowUpJob" where "tenantId" = $1 and status = 'SCHEDULED'`, [tenantId]))!.n,
      runs: (await queryOne<{ n: number }>(`select count(*)::int as n from "WorkflowRun" where "tenantId" = $1 and status = 'WAITING'`, [tenantId]))!.n,
      workflows: wfRows.length + 1,
      leads: (await queryOne<{ n: number }>(`select count(*)::int as n from "Lead" where "tenantId" = $1`, [tenantId]))!.n,
      pending: (await listPendingActions(tenantId)).length
    };
    check('Follow-up scheduled and waiting', before.jobs > 0 && before.runs > 0, `${before.jobs} jobs, ${before.runs} waiting runs (run ${follow.runId})`);

    // Pretend today's chat started yesterday (IST): move every active session before IST midnight.
    await query(`update "JeenuChatSession" set "createdAt" = $2 where "tenantId" = $1 and "archivedAt" is null`, [tenantId, new Date(istDayStart().getTime() - 2 * 3600_000)]);
    const history = await getHistory(tenantId, profileId);
    check('Yesterday’s sessions archived', (history.rolledOverSessions ?? 0) >= 1 && history.messages.length === 0, `rolled=${history.rolledOverSessions}`);
    check('Day key is today in IST', history.dayKey === istDateKey(), history.dayKey);
    check('Pending approval carried over as a card', history.pendingCarryOver?.some((m) => m.uiWidget?.['data']?.['pendingActionId'] === carryId) ?? false, `${history.pendingCarryOver?.length} carried`);
    const after = {
      jobs: (await queryOne<{ n: number }>(`select count(*)::int as n from "LeadFollowUpJob" where "tenantId" = $1 and status = 'SCHEDULED'`, [tenantId]))!.n,
      runs: (await queryOne<{ n: number }>(`select count(*)::int as n from "WorkflowRun" where "tenantId" = $1 and status = 'WAITING'`, [tenantId]))!.n,
      workflows: (await queryOne<{ n: number }>(`select count(*)::int as n from "Workflow" where "tenantId" = $1`, [tenantId]))!.n,
      leads: (await queryOne<{ n: number }>(`select count(*)::int as n from "Lead" where "tenantId" = $1`, [tenantId]))!.n,
      pending: history.pendingActions?.length ?? 0
    };
    check('Schedules, workflows, leads and approvals unchanged', JSON.stringify(before) === JSON.stringify(after), JSON.stringify(after));
    check('Integrations still connected', (await listConnections(tenantId)).get('ai_voice_call')?.status === 'CONNECTED');
    const fresh = await handleChat(tenantId, profileId, { message: `[Submitted Answers · ai_voice_call.call_lead]\n- Lead (leadId): ${lead.id}` });
    check('New day starts a fresh session', fresh.sessionId !== first.sessionId);

    // ------------------------------------------------------------------
    heading('5. Webhooks are idempotent');
    await query(`update "BotConfig" set "aiCloserEnabled" = false where "tenantId" = $1`, [tenantId]);
    const phoneNumberId = `verify-${tag}`;
    await saveConnection({ tenantId, profileId, appKey: 'whatsapp', accessToken: 'verify-token', accountLabel: 'Verify WA', metadata: { phoneNumberId } });
    const waPayload = {
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, contacts: [{ profile: { name: 'Ravi Inbound' } }], messages: [{ id: `wamid.${tag}`, from: `9190${String(Date.now()).slice(-8)}`, type: 'text', text: { body: 'Price for 5kg rice?' } }] } }] }]
    };
    const wa1 = await processMetaWebhook(waPayload, 'whatsapp');
    const wa2 = await processMetaWebhook(waPayload, 'whatsapp');
    check('WhatsApp inbound creates lead once', wa1.processed === 1 && wa2.duplicates === 1, `first=${JSON.stringify(wa1)} replay=${JSON.stringify(wa2)}`);
    const inbound = await queryOne(`select l."contactName", s.code from "Lead" l join "LeadSource" s on s.id = l."sourceId" where l."tenantId" = $1 and s.code = 'whatsapp_inbound'`, [tenantId]);
    check('Inbound lead mapped from metadata fields', inbound?.contactName === 'Ravi Inbound', inbound?.contactName);
    const v1 = await processVoiceWebhook({ execution_id: call!.providerCallId, status: 'completed', summary: 'Wants a callback tomorrow', telephony_data: { duration: 63 } });
    const v2 = await processVoiceWebhook({ execution_id: call!.providerCallId, status: 'completed', summary: 'Wants a callback tomorrow' });
    check('Voice callback applied once', v1.processed === true && (v2 as { duplicate?: boolean }).duplicate === true, `${JSON.stringify(v1)} / ${JSON.stringify(v2)}`);
    await sleep(1500);
  } finally {
    if (keep) {
      console.log(`\n--keep: test tenant ${tenantId} left in place`);
    } else {
      await cleanup(tenantId, profileId);
    }
  }

  const failed = results.filter((r) => !r.ok && !r.soft);
  const warned = results.filter((r) => !r.ok && r.soft);
  console.log(`\n${results.length - failed.length - warned.length}/${results.length} checks passed${warned.length ? `, ${warned.length} warning(s)` : ''}${failed.length ? `, ${failed.length} FAILED` : ''}`);
  return failed.length === 0;
}

async function cleanup(tenantId: string, profileId: string) {
  const byTenant = [
    'WorkflowStepRun', 'LeadFollowUpJob', 'WorkflowRun', 'Workflow', 'PendingAgentAction', 'UnifiedExecutionLog', 'AiVoiceCall',
    'Message', 'Conversation', 'LeadActivity', 'JeenuChatMessage', 'JeenuChatSession', 'TenantIntegration', 'TenantAiProfile',
    'TenantBlueprint', 'BotConfig', 'TenantQuota', 'TenantMemoryFact', 'Lead', 'TenantMember'
  ];
  for (const table of byTenant) await query(`delete from "${table}" where "tenantId" = $1`, [tenantId]);
  await query(`delete from "Tenant" where id = $1`, [tenantId]);
  await query(`delete from "DeviceSession" where "profileId" = $1`, [profileId]);
  await query(`delete from "Profile" where id = $1`, [profileId]);
  await query(`delete from mastra_messages where thread_id in (select id from mastra_threads where "resourceId" = $1)`, [tenantId]).catch(() => undefined);
  await query(`delete from mastra_threads where "resourceId" = $1`, [tenantId]).catch(() => undefined);
  console.log('\nCleaned up test tenant');
}

main()
  .then(async (passed) => {
    await pool.end();
    process.exit(passed ? 0 : 1);
  })
  .catch(async (error) => {
    console.error('\nVerification crashed:', error);
    await pool.end().catch(() => undefined);
    process.exit(1);
  });
