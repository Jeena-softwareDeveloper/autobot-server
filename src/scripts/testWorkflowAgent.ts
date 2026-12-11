/**
 * Workflow AI agent step (n8n-style "AI Agent" node) on one throw-away tenant:
 *   agent reads the lead, ignores a tool it was not given, sends a WhatsApp message, asks the owner
 *   before an AI voice call, resumes after approval, places the (mocked) call, and finishes with
 *   data the next step reads through {{steps.<nodeId>.*}}.
 *
 * Safety: every outbound HTTP call is intercepted (DeepSeek is scripted), the voice provider
 * transport is mocked, no pg-boss workers are started, and the tenant is deleted in `finally`.
 */
import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { pgPool, prisma } from '../config/prisma.js';
import { voiceTransport, type VoiceHttpRequest } from '../modules/voice/voiceCall.providers.js';
import { ensureVoiceTablesOnce } from '../modules/voice/voiceCall.schema.js';
import { istAt, workflowClock } from '../modules/workflows/istTime.js';
import { ensureWorkflowTablesOnce } from '../modules/workflows/workflow.schema.js';
import { workflowEngine } from '../modules/workflows/workflowEngine.js';
import { encryptSecret } from '../utils/crypto.js';

type ScriptedTurn = Array<{ name: string; args: Record<string, unknown> }>;

let passedChecks = 0;
const sentWhatsApp: Array<{ to: string; body: string }> = [];
const blockedRequests: string[] = [];
const agentRequests: Array<{ messages: Array<Record<string, unknown>>; toolNames: string[] }> = [];

function check(condition: unknown, label: string, detail?: unknown): void {
  if (!condition) {
    throw new Error(`Check failed: ${label}${detail === undefined ? '' : ` (got: ${JSON.stringify(detail)})`}`);
  }
  passedChecks += 1;
  console.log(`  ✔ ${label}`);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function installFetchMock(script: ScriptedTurn[], phoneNumberId: string): () => void {
  const realFetch = globalThis.fetch;
  const deepseekEndpoint = `${env.DEEPSEEK_BASE_URL.replace(/\/+$/, '')}/chat/completions`;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.startsWith(deepseekEndpoint)) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<Record<string, unknown>>;
        tools?: Array<{ function: { name: string } }>;
      };
      if (!body.tools) {
        blockedRequests.push('DeepSeek without tools');
        return jsonResponse({ error: { message: 'Not mocked' } }, 400);
      }
      agentRequests.push({ messages: body.messages, toolNames: body.tools.map((t) => t.function.name) });
      const turn = script.shift() ?? [{ name: 'finish', args: { result: 'Script exhausted' } }];
      return jsonResponse({
        id: 'mock',
        model: 'mock-deepseek',
        choices: [
          {
            message: {
              content: null,
              tool_calls: turn.map((call, i) => ({
                id: `call_${agentRequests.length}_${i}`,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args) }
              }))
            }
          }
        ],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      });
    }

    const graph = /^https:\/\/graph\.facebook\.com\/v\d+\.\d+\/([^/?]+)\/messages$/.exec(url.split('?')[0] ?? '');
    if (method === 'POST' && graph?.[1] && decodeURIComponent(graph[1]) === phoneNumberId) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { to?: string; text?: { body?: string } };
      sentWhatsApp.push({ to: body.to ?? '', body: body.text?.body ?? '' });
      return jsonResponse({ messaging_product: 'whatsapp', messages: [{ id: `wamid.TEST_${crypto.randomUUID()}` }] });
    }

    blockedRequests.push(`${method} ${url.split('?')[0]}`);
    throw new Error(`Outbound HTTP blocked by agent test: ${method} ${url.split('?')[0]}`);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = realFetch;
  };
}

async function main(): Promise<void> {
  const runId = crypto.randomBytes(4).toString('hex');
  const phoneNumberId = `test-pnid-agent-${runId}`;
  const leadPhone = `+9199${crypto.randomInt(10_000_000, 99_999_999)}`;
  const script: ScriptedTurn[] = [
    [
      { name: 'get_lead_context', args: {} },
      { name: 'run_app_action', args: { appKey: 'gmail', actionKey: 'send_email', props: {} } }
    ],
    [{ name: 'send_whatsapp_message', args: { text: 'Hi Karthik, the Redmi 13 is in stock. Shall our team call you?' } }],
    [{ name: 'ai_voice_call', args: { objective: 'Confirm the Redmi 13 variant and book a store visit' } }],
    [{ name: 'finish', args: { result: 'Messaged and AI-called Karthik', decision: 'yes', data: { nextStep: 'store visit' } } }]
  ];

  const restoreFetch = installFetchMock(script, phoneNumberId);
  const realClock = workflowClock.now;
  workflowClock.now = () => istAt(new Date(), 11);
  const dispatched: VoiceHttpRequest[] = [];
  const realVoiceSend = voiceTransport.send;
  voiceTransport.send = async (request) => {
    dispatched.push(request);
    return { status: 200, json: { status: 'queued', execution_id: `exec-${runId}` } };
  };

  let profileId: string | null = null;
  let tenantId: string | null = null;
  console.log(`Workflow AI agent E2E (run ${runId}) — external HTTP mocked`);

  try {
    await ensureWorkflowTablesOnce();
    await ensureVoiceTablesOnce();
    const profile = await prisma.profile.create({
      data: { fullName: 'Agent Test Owner', email: `agent-${runId}@example.invalid`, preferredLanguage: 'en' }
    });
    profileId = profile.id;
    const tenant = await prisma.tenant.create({
      data: {
        ownerProfileId: profile.id,
        businessName: `Agent Test Mobiles ${runId}`,
        businessCategory: 'Retail',
        businessDetails: 'Mobile phone shop with EMI.',
        city: 'Chennai',
        onboardingCompleted: false
      }
    });
    tenantId = tenant.id;
    const waToken = encryptSecret(`test-wa-token-${runId}`);
    await Promise.all([
      prisma.botConfig.create({ data: { tenantId, updatedByProfileId: profile.id } }),
      prisma.tenantQuota.create({ data: { tenantId, updatedByProfileId: profile.id } }),
      prisma.whatsAppConnection.create({
        data: {
          tenantId,
          wabaId: `test-waba-agent-${runId}`,
          phoneNumberId,
          displayPhoneNumber: '+91 90000 00000',
          accessTokenEncrypted: waToken,
          status: 'CONNECTED'
        }
      }),
      prisma.tenantIntegration.create({
        data: {
          tenantId,
          connectedByProfileId: profile.id,
          appKey: 'whatsapp',
          externalAccountId: phoneNumberId,
          accountLabel: 'Test WhatsApp',
          accessTokenEncrypted: waToken,
          metadataJson: { phoneNumberId, wabaId: `test-waba-agent-${runId}` },
          status: 'CONNECTED'
        }
      }),
      prisma.tenantIntegration.create({
        data: {
          tenantId,
          connectedByProfileId: profile.id,
          appKey: 'ai_voice_call',
          externalAccountId: 'ai_voice_call',
          accountLabel: 'Test Bolna',
          apiKeyEncrypted: encryptSecret(`test-bolna-key-${runId}`),
          metadataJson: { mode: 'BYOK', provider: 'BOLNA', agentId: `test-agent-${runId}` },
          status: 'CONNECTED'
        }
      })
    ]);
    const source = await prisma.leadSource.findFirstOrThrow();
    const lead = await prisma.lead.create({
      data: { tenantId, sourceId: source.id, contactName: 'Karthik Raja', contactPhone: leadPhone, status: 'HOT' }
    });

    const workflow = await prisma.workflow.create({
      data: {
        tenantId,
        templateKey: `test_agent_${runId}`,
        name: 'Agent test flow',
        description: 'test',
        status: 'ON',
        triggerJson: { type: 'event', event: 'lead.status_changed' },
        nodesJson: [
          {
            id: 'agent',
            type: 'ai_agent',
            label: 'AI sales agent',
            params: {
              instructions: 'Help {{lead.name}} buy a phone. Message first, then call.',
              approveCalls: true,
              guards: { stopIfLeadStatusIn: ['WON', 'LOST'] }
            }
          },
          {
            id: 'report',
            type: 'notify_owner',
            label: 'Report',
            params: { title: 'Agent: {{steps.agent.result}} → {{steps.agent.data.nextStep}}', body: 'done' }
          }
        ],
        edgesJson: [{ from: 'agent', to: 'report', when: 'true' }]
      }
    });
    const run = await prisma.workflowRun.create({
      data: {
        tenantId,
        workflowId: workflow.id,
        subjectType: 'lead',
        subjectId: lead.id,
        leadId: lead.id,
        status: 'RUNNING',
        currentNodeId: 'agent',
        contextJson: { event: 'lead.status_changed', data: { status: 'HOT' } }
      }
    });

    console.log('\n▶ 1. Agent runs tools until the call needs approval');
    const first = await workflowEngine.advance(run.id, 'agent');
    check(first === 'WAITING_APPROVAL', 'Run pauses for owner approval', first);
    check(agentRequests.length === 3, 'Three model turns before the pause', agentRequests.length);
    check(
      agentRequests[0]!.toolNames.includes('ai_voice_call') && !agentRequests[0]!.toolNames.includes('run_app_action'),
      'Only built-in tools offered when no app actions are attached',
      agentRequests[0]!.toolNames
    );
    const secondTurnTools = agentRequests[1]!.messages.filter((m) => m['role'] === 'tool').map((m) => String(m['content']));
    check(secondTurnTools.some((c) => c.includes('Karthik Raja')), 'get_lead_context returned the lead', secondTurnTools);
    check(secondTurnTools.some((c) => c.includes('not allowed')), 'Unlisted app action refused', secondTurnTools);
    check(sentWhatsApp.length === 1 && sentWhatsApp[0]!.body.includes('Redmi 13'), 'WhatsApp sent via the agent', sentWhatsApp);
    check(dispatched.length === 0, 'No call before approval', dispatched.length);
    const pending = await prisma.pendingAgentAction.findFirst({
      where: { tenantId, appKey: 'jeenu_workflow' },
      orderBy: { createdAt: 'desc' }
    });
    check(pending?.actionKey === 'ai_agent', 'Approval card created for the agent step', pending?.actionKey);

    console.log('\n▶ 2. Owner approves → call placed → agent finishes → next step reads its output');
    const resolved = await workflowEngine.resolveApproval(tenantId, pending!.payloadJson as Record<string, unknown>, 'APPROVE');
    check(resolved['runStatus'] === 'COMPLETED', 'Run completes after approval', resolved);
    check(dispatched.length === 1, 'AI voice call dispatched once', dispatched.length);
    const callBody = JSON.parse(dispatched[0]!.body) as Record<string, unknown>;
    check(callBody['recipient_phone_number'] === leadPhone, 'Call dials the lead', callBody['recipient_phone_number']);
    const lastMessages = agentRequests[3]?.messages ?? [];
    check(
      lastMessages.some((m) => m['role'] === 'tool' && String(m['content']).startsWith('approved by owner')),
      'Model saw the approved call result',
      lastMessages.slice(-2)
    );
    const report = await prisma.workflowStepRun.findFirst({
      where: { runId: run.id, nodeId: 'report' },
      select: { outputJson: true }
    });
    const title = String((report?.outputJson as Record<string, unknown> | null)?.['title'] ?? '');
    check(
      title === 'Agent: Messaged and AI-called Karthik → store visit',
      'Next step interpolated {{steps.agent.*}} (yes branch)',
      title
    );
    check(blockedRequests.length === 0, 'No unexpected outbound requests', blockedRequests);

    console.log(`\n✅ workflow agent test PASSED — ${passedChecks} checks`);
  } finally {
    voiceTransport.send = realVoiceSend;
    workflowClock.now = realClock;
    restoreFetch();
    if (tenantId) {
      await prisma.tenant.delete({ where: { id: tenantId } }).catch((err) => console.error('Cleanup tenant failed', err));
    }
    if (profileId) {
      await prisma.profile.delete({ where: { id: profileId } }).catch((err) => console.error('Cleanup profile failed', err));
    }
    console.log('Cleaned up test tenant');
    await prisma.$disconnect();
    await pgPool.end();
  }
}

main().catch((err) => {
  console.error('❌ workflow agent test FAILED:', err);
  process.exitCode = 1;
});
