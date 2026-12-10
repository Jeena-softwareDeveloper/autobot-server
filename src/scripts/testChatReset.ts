/**
 * Daily IST chat reset check on one throw-away tenant:
 *   23:50 IST chat (bubbles + a pending approval card + an open guided form) -> 00:05 IST hydration
 *   archives the old day and returns an empty chat, while the Workflow schedule, AutomationRule,
 *   PENDING PendingAgentAction and TenantIntegration rows are byte-for-byte untouched and the
 *   unfinished cards come back as Pending Flows carry-over. Then manual "Clear Chat" follows the
 *   same rules. No AI or outbound HTTP calls are made; the tenant is deleted in `finally`.
 */
import crypto from 'node:crypto';
import { pgPool, prisma } from '../config/prisma.js';
import { chatClock, istChatDayKey, istChatDayStart } from '../modules/jeenu/chatDay.js';
import { jeenuRepository } from '../modules/jeenu/jeenu.repository.js';
import { jeenuService } from '../modules/jeenu/jeenu.service.js';
import { ensureEngineTablesOnce } from '../modules/engine/universalIntegrations.js';
import { ensureWorkflowTablesOnce } from '../modules/workflows/workflow.schema.js';

let passedChecks = 0;

function check(condition: unknown, label: string, detail?: unknown): void {
  if (!condition) {
    const suffix = detail === undefined ? '' : ` (got: ${JSON.stringify(detail)})`;
    throw new Error(`Check failed: ${label}${suffix}`);
  }
  passedChecks += 1;
  console.log(`  ✔ ${label}`);
}

function section(title: string): void {
  console.log(`\n▶ ${title}`);
}

async function snapshotPreservedState(tenantId: string) {
  const [workflows, rules, pending, integrations] = await Promise.all([
    prisma.workflow.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
    prisma.automationRule.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
    prisma.pendingAgentAction.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
    prisma.tenantIntegration.findMany({ where: { tenantId }, orderBy: { id: 'asc' } })
  ]);
  return JSON.stringify({ workflows, rules, pending, integrations });
}

async function main(): Promise<void> {
  const runId = crypto.randomBytes(4).toString('hex');
  const realClock = chatClock.now;
  let ids: { profileId: string; tenantId: string } | null = null;

  try {
    await ensureWorkflowTablesOnce();
    await ensureEngineTablesOnce();

    section('Seed tenant with schedules, a rule, a pending approval and a connection');
    const profile = await prisma.profile.create({
      data: { fullName: 'Chat Reset Owner', email: `chat-reset-${runId}@example.invalid`, preferredLanguage: 'en' }
    });
    const tenant = await prisma.tenant
      .create({
        data: {
          ownerProfileId: profile.id,
          businessName: `Chat Reset Kirana ${runId}`,
          businessCategory: 'retail',
          city: 'Chennai',
          onboardingCompleted: false
        }
      })
      .catch(async (err) => {
        await prisma.profile.delete({ where: { id: profile.id } }).catch(() => undefined);
        throw err;
      });
    ids = { profileId: profile.id, tenantId: tenant.id };
    const { tenantId, profileId } = ids;

    await prisma.workflow.create({
      data: {
        tenantId,
        templateKey: 'common_daily_briefing',
        name: '9 AM business briefing',
        description: 'Morning summary',
        status: 'ON',
        triggerJson: { type: 'schedule', cron: '0 9 * * *', timeZone: 'Asia/Kolkata' },
        nodesJson: [{ id: 'briefing', type: 'notify_owner', params: { briefing: true } }],
        edgesJson: []
      }
    });
    await prisma.automationRule.create({
      data: {
        tenantId,
        name: 'Follow up hot leads',
        triggerAppKey: 'schedule',
        triggerKey: 'every_day',
        actionAppKey: 'whatsapp',
        actionKey: 'send_message',
        webhookSecret: crypto.randomBytes(20).toString('hex')
      }
    });
    const pendingAction = await prisma.pendingAgentAction.create({
      data: {
        tenantId,
        profileId,
        appKey: 'facebook-ads',
        actionKey: 'create_campaign',
        previewType: 'ACTION_PREVIEW',
        payloadJson: { campaignName: 'Diwali Offer' }
      }
    });
    await prisma.tenantIntegration.create({
      data: {
        tenantId,
        connectedByProfileId: profileId,
        appKey: 'test-app',
        externalAccountId: `test-${runId}`,
        accountLabel: 'Test App',
        accessTokenEncrypted: 'not-a-real-token',
        status: 'CONNECTED'
      }
    });
    const before = await snapshotPreservedState(tenantId);
    check(before.includes('"status":"PENDING"'), 'pending approval seeded');

    section('Chat at 23:50 IST');
    const realNow = realClock();
    const todayStart = istChatDayStart(realNow);
    const lateNight = new Date(todayStart.getTime() - 10 * 60 * 1000);
    const afterMidnight = new Date(todayStart.getTime() + 5 * 60 * 1000);
    chatClock.now = () => lateNight;

    const saved = await jeenuRepository.recordChatMessages({
      tenantId,
      profileId,
      messages: [
        { role: 'user', text: 'Launch a Diwali ad' },
        {
          role: 'assistant',
          text: 'Here is the ad preview',
          intent: 'CREATE_META_AD',
          uiWidget: { type: 'ACTION_PREVIEW', data: { pendingActionId: pendingAction.id, actionName: 'Create Campaign' } }
        },
        {
          role: 'assistant',
          text: 'A few details for the invoice',
          uiWidget: { type: 'GUIDED_QUESTIONS', data: { workflowKey: 'invoice', title: 'Invoice details', questions: [] } }
        },
        { role: 'assistant', text: 'Anything else?' }
      ]
    });
    const sameDay = await jeenuRepository.getChatHistory({ tenantId, profileId });
    check(sameDay.dayKey === istChatDayKey(lateNight), 'history reports the late-night IST day', sameDay.dayKey);
    check(sameDay.sessionId === saved.sessionId && sameDay.messages.length === 4, 'same-day hydration shows the 4 bubbles');
    check(sameDay.rolledOverSessions === 0, 'nothing archived before midnight');

    section('Hydration at 00:05 IST next day');
    chatClock.now = () => afterMidnight;
    const morning = await jeenuRepository.getChatHistory({ tenantId, profileId });
    check(morning.dayKey === istChatDayKey(afterMidnight) && morning.dayKey !== sameDay.dayKey, 'new IST day key', morning.dayKey);
    check(morning.rolledOverSessions === 1, 'previous day session archived on hydration', morning.rolledOverSessions);
    check(morning.sessionId === null && morning.messages.length === 0, 'chat box starts clean', morning.messages.length);
    const carriedTypes = morning.pendingCarryOver.map((m) => m.uiWidget?.['type']);
    check(
      carriedTypes.includes('ACTION_PREVIEW') && carriedTypes.includes('GUIDED_QUESTIONS') && carriedTypes.length === 2,
      'pending approval + open guided form carried into Pending Flows',
      carriedTypes
    );
    check(morning.pendingActions.some((a) => a.id === pendingAction.id && a.title === 'Diwali Offer'), 'PENDING action listed');
    const archivedSession = await prisma.jeenuChatSession.findUniqueOrThrow({ where: { id: saved.sessionId } });
    check(archivedSession.archivedAt !== null, 'session soft-archived, not deleted');
    check(
      (await prisma.jeenuChatMessage.count({ where: { sessionId: saved.sessionId } })) === 4,
      'archived bubbles kept in the database'
    );
    check((await snapshotPreservedState(tenantId)) === before, 'workflows, rules, pending actions and integrations untouched');

    section('First message of the new day');
    const reply = await jeenuRepository.appendChatExchange({
      tenantId,
      profileId,
      sessionId: saved.sessionId,
      userText: 'Good morning',
      replyText: 'Vanakkam!'
    });
    check(reply.sessionId !== saved.sessionId, 'yesterday\'s sessionId is not reused');
    const prompt = await jeenuRepository.listRecentMessagesForPrompt(tenantId, profileId, saved.sessionId);
    check(prompt.length === 0, 'archived bubbles are not fed back into the AI prompt');
    const afterReply = await jeenuRepository.getChatHistory({ tenantId, profileId });
    check(afterReply.sessionId === reply.sessionId && afterReply.messages.length === 2, 'today shows only today\'s exchange');

    section('Manual Clear Chat');
    const cleared = await jeenuService.clearChat(tenantId, profileId);
    check(cleared.archivedSessions === 1, 'today\'s session archived by Clear Chat', cleared.archivedSessions);
    check(cleared.history.messages.length === 0 && cleared.history.sessionId === null, 'chat box empty after Clear Chat');
    check(
      cleared.history.pendingActions.some((a) => a.id === pendingAction.id) &&
        cleared.history.pendingCarryOver.some((m) => m.uiWidget?.['type'] === 'ACTION_PREVIEW'),
      'pending approval still reachable after Clear Chat'
    );
    check((await snapshotPreservedState(tenantId)) === before, 'schedules and pending work untouched after Clear Chat');

    section('Tenant isolation');
    const otherTenantPending = await prisma.pendingAgentAction.count({
      where: { id: pendingAction.id, NOT: { tenantId } }
    });
    check(otherTenantPending === 0, 'pending action belongs only to this tenant');

    console.log(`\n✅ chat reset test PASSED — ${passedChecks} checks`);
  } finally {
    chatClock.now = realClock;
    if (ids) {
      await prisma.tenant.delete({ where: { id: ids.tenantId } }).catch((err) => console.error('Cleanup tenant failed', err));
      await prisma.profile.delete({ where: { id: ids.profileId } }).catch((err) => console.error('Cleanup profile failed', err));
      console.log('Cleaned up test tenant');
    }
  }
}

main()
  .catch((err) => {
    console.error(`\n❌ chat reset test FAILED after ${passedChecks} checks:`, err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
    await pgPool.end().catch(() => undefined);
  });
