import { RequestContext } from '@mastra/core/request-context';
import { AppError, errorMessage } from '../lib/errors';
import { formatIst } from '../lib/ist';
import { appendMessages, ensureActiveSession } from '../domain/chat';
import { applyBusinessAnswers, autoSetupTenant, getPlaybook, needsOnboarding, onboardingTemplate, onboardingWidget, parseSubmittedAnswers } from '../domain/onboarding';
import { listPendingActions } from '../domain/pending';
import { assistantNameOf, businessContext, getTenant, type TenantRow } from '../domain/tenants';
import { appStatus, getBaseApps, getApp } from '../registry/appRegistry';
import { prepareAppAction } from '../registry/chatActions';
import { listConnections } from '../registry/connections';
import { generativeUiWidget, intentForWidget, type UiWidget } from '../registry/widgets';
import { ASSISTANT_NAME_KEY, JEENU_CONTEXT_KEY, jeenuAgent } from './agents/jeenu';
import { CHAT_TURN_KEY, type ChatTurn } from './tools/context';

export interface ChatResult {
  sessionId: string;
  userMessageId: string;
  assistantMessageId: string;
  replyText: string;
  intent: string;
  uiWidget: UiWidget | null;
  invalidateScreens: string[];
  /** Null until the owner names their assistant. */
  assistantName: string | null;
}

interface TurnOutput {
  replyText: string;
  widget: UiWidget | null;
  invalidateScreens: string[];
  assistantName?: string;
}

async function onboardingPrompt(tenant: TenantRow): Promise<TurnOutput> {
  const greeting = tenant.assistantName ? `Vanakkam! I'm ${tenant.assistantName}.` : "Vanakkam! I'm your new AI Assistant — first, give me a name.";
  return {
    replyText: `${greeting} Answer a few quick questions about ${tenant.businessName} and I'll set up your AI sales assistant, follow-ups and ads.`,
    widget: onboardingWidget(),
    invalidateScreens: []
  };
}

async function onboardingTurn(tenantId: string, profileId: string, answers: Record<string, string>): Promise<TurnOutput> {
  const tenant = await applyBusinessAnswers(tenantId, answers);
  const setup = await autoSetupTenant(tenantId, profileId);
  const connections = await listConnections(tenantId);
  const featured = [...getBaseApps().values()].filter((a) => a.featured && !a.hidden).sort((a, b) => (a.featuredRank ?? 99) - (b.featuredRank ?? 99));

  return {
    replyText: `Done! ${setup.persona.name} is ready for ${tenant.businessName}. I set up ${setup.workflows.total} automations for ${setup.industryLabel.toLowerCase()}.`,
    widget: generativeUiWidget({
      surfaceId: `onboarding-${tenantId}`,
      title: 'Your AI sales setup is ready',
      subtitle: `${setup.industryLabel} · ${setup.playbookSource === 'ai' ? 'Personalised by AI' : 'Smart defaults'}`,
      blocks: [
        {
          kind: 'metrics',
          items: [
            { label: 'Automations on', value: String(setup.workflows.on), tone: 'success' },
            { label: 'Waiting for an app', value: String(setup.workflows.waitingForApp), tone: setup.workflows.waitingForApp ? 'warning' : 'default' },
            { label: 'Morning briefing', value: `${setup.dailyBriefing.hourIst} AM IST` }
          ]
        },
        { kind: 'callout', text: `“${setup.persona.intro}”`, tone: 'success' },
        {
          kind: 'rows',
          items: featured.map((app) => {
            const status = appStatus(app, connections.get(app.appKey));
            return {
              id: app.appKey,
              icon: app.category === 'MARKETING' ? 'rocket' : 'sparkles',
              title: app.displayName,
              subtitle: app.tagline ?? undefined,
              badge: status === 'CONNECTED' ? 'Connected' : status === 'MANAGED_READY' ? '1-tap ready' : 'Not connected',
              tone: status === 'CONNECTED' ? 'success' : 'default',
              ...(status === 'CONNECTED' ? {} : { actionLabel: 'Connect', actionPrompt: `Connect ${app.displayName}` })
            };
          })
        },
        { kind: 'actions', buttons: setup.quickActions.slice(0, 3).map((q, i) => ({ label: q.label, prompt: q.prompt, primary: i === 0 })) }
      ]
    }),
    invalidateScreens: ['TASKS_HUB', 'LIVE_ACTIVITIES'],
    ...(tenant.assistantName ? { assistantName: tenant.assistantName } : {})
  };
}

async function guidedActionTurn(tenantId: string, profileId: string, workflowKey: string, answers: Record<string, string>): Promise<TurnOutput | null> {
  const dot = workflowKey.indexOf('.');
  if (dot < 1) return null;
  const appKey = workflowKey.slice(0, dot);
  const actionKey = workflowKey.slice(dot + 1);
  const app = await getApp(appKey, tenantId);
  if (!app?.actions.some((a) => a.key === actionKey)) return null;

  const outcome = await prepareAppAction({ tenantId, profileId, appKey, actionKey, inputs: answers, source: 'CHAT' });
  if (outcome.status === 'ERROR') return { replyText: outcome.message, widget: null, invalidateScreens: [] };
  const reply =
    outcome.status === 'PENDING_APPROVAL'
      ? 'Here is the preview. Tap Approve when it looks right.'
      : outcome.status === 'EXECUTED'
        ? 'Done — here is the result.'
        : outcome.status === 'NEEDS_INPUT'
          ? 'A couple more details are needed.'
          : outcome.message;
  return {
    replyText: reply,
    widget: outcome.widget,
    invalidateScreens: outcome.status === 'EXECUTED' ? outcome.invalidateScreens : outcome.status === 'PENDING_APPROVAL' ? ['TASKS_HUB'] : []
  };
}

async function buildAgentContext(tenant: TenantRow): Promise<string> {
  const [connections, pending, { playbook }] = await Promise.all([listConnections(tenant.id), listPendingActions(tenant.id), getPlaybook(tenant.id)]);
  const biz = businessContext(tenant);
  const connected = [...connections.values()].filter((c) => c.status === 'CONNECTED').map((c) => `${c.appKey}${c.metadata['managedMode'] === 'demo' ? ' (demo)' : ''}`);
  const goal = onboardingTemplate().primaryGoalLabels[tenant.primaryGoal ?? ''] ?? tenant.primaryGoal ?? '';
  return [
    `Now: ${formatIst(new Date())} IST.`,
    `Business: ${biz.name} — ${biz.category}; sells ${biz.products}; city ${biz.city || 'unknown'}; price range ${biz.priceRange || 'unknown'}; goal ${goal || 'unknown'}.`,
    `Customer languages: ${tenant.customerLanguages.join(', ') || 'unknown'}.`,
    tenant.assistantName
      ? ''
      : "The owner hasn't named you yet. Early in this conversation, ask once what name they'd like for you, then save it with set_assistant_name.",
    playbook ? `Your tone with customers: ${playbook.persona.tone}.` : '',
    `Connected apps: ${connected.join(', ') || 'none yet'}.`,
    pending.length ? `${pending.length} actions are waiting for the owner's approval.` : ''
  ]
    .filter(Boolean)
    .join('\n');
}

async function agentTurn(tenant: TenantRow, profileId: string, sessionId: string, message: string): Promise<TurnOutput> {
  const turn: ChatTurn = { tenantId: tenant.id, profileId, widgets: [], invalidateScreens: new Set() };
  const requestContext = new RequestContext();
  requestContext.set(CHAT_TURN_KEY, turn);
  requestContext.set(ASSISTANT_NAME_KEY, assistantNameOf(tenant));
  requestContext.set(JEENU_CONTEXT_KEY, await buildAgentContext(tenant));
  try {
    const out = await jeenuAgent.generate(message, {
      memory: { thread: sessionId, resource: tenant.id },
      requestContext,
      maxSteps: 6
    });
    const widget = turn.widgets.at(-1) ?? null;
    return {
      replyText: out.text?.trim() || (widget ? 'Here you go.' : "Sorry, I couldn't work that out. Could you rephrase?"),
      widget,
      invalidateScreens: [...turn.invalidateScreens],
      ...(turn.assistantName ? { assistantName: turn.assistantName } : {})
    };
  } catch (error) {
    console.error('[jeenu] agent turn failed:', errorMessage(error));
    const widget = turn.widgets.at(-1) ?? null;
    return {
      replyText: widget ? 'Here is what I have so far.' : 'I hit a problem reaching my AI brain. Please try again in a moment.',
      widget,
      invalidateScreens: [...turn.invalidateScreens],
      ...(turn.assistantName ? { assistantName: turn.assistantName } : {})
    };
  }
}

export async function handleChat(tenantId: string, profileId: string, payload: { message?: unknown; sessionId?: unknown }): Promise<ChatResult> {
  const message = typeof payload.message === 'string' ? payload.message.trim() : '';
  if (!message) throw AppError.badRequest('Message is required', 'MESSAGE_REQUIRED');
  const tenant = await getTenant(tenantId);
  if (!tenant) throw AppError.notFound('Business not found', 'TENANT_NOT_FOUND');
  const sessionId = await ensureActiveSession(tenantId, profileId, typeof payload.sessionId === 'string' ? payload.sessionId : null);

  const submitted = parseSubmittedAnswers(message);
  let output: TurnOutput | null = null;
  if (submitted?.workflowKey === onboardingTemplate().guidedQuestions.workflowKey) {
    output = await onboardingTurn(tenantId, profileId, submitted.answers);
  } else if (submitted) {
    output = await guidedActionTurn(tenantId, profileId, submitted.workflowKey, submitted.answers);
  }
  if (!output && needsOnboarding(tenant)) output = await onboardingPrompt(tenant);
  output ??= await agentTurn(tenant, profileId, sessionId, message);

  const intent = intentForWidget(output.widget);
  const [userMessageId, assistantMessageId] = await appendMessages(tenantId, profileId, sessionId, [
    { role: 'user', text: message },
    { role: 'assistant', text: output.replyText, intent, uiWidget: output.widget }
  ]);
  return {
    sessionId,
    userMessageId: userMessageId!,
    assistantMessageId: assistantMessageId!,
    replyText: output.replyText,
    intent,
    uiWidget: output.widget,
    invalidateScreens: output.invalidateScreens,
    assistantName: output.assistantName ?? (tenant.assistantName?.trim() || null)
  };
}
