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
import {
  ASSISTANT_NAME_KEY,
  JEENU_CONTEXT_KEY,
  USE_GOOGLE_MODEL_KEY,
  jeenuAgent,
  resolveJeenuVisionModel,
  shouldUseGoogleProvider
} from './agents/jeenu';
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

export interface ChatAttachmentInput {
  url?: string;
  data?: string;
  mimeType: string;
  name?: string;
}

interface TurnOutput {
  replyText: string;
  widget: UiWidget | null;
  invalidateScreens: string[];
  assistantName?: string;
}

type MultimodalPart =
  | { type: 'text'; text: string }
  | { type: 'image'; image: string | Uint8Array; mimeType?: string }
  | { type: 'file'; data: string | Uint8Array | URL; mimeType: string; filename?: string };

const MAX_ATTACHMENTS = 4;
const ALLOWED_IMAGE_PREFIX = 'image/';
const ALLOWED_PDF = 'application/pdf';

function stripDataUrlPrefix(value: string): string {
  const match = /^data:[^;]+;base64,(.+)$/i.exec(value.trim());
  return match?.[1] ?? value.trim();
}

function decodeBase64(data: string): Uint8Array {
  return Uint8Array.from(Buffer.from(stripDataUrlPrefix(data), 'base64'));
}

export function parseChatAttachments(raw: unknown): ChatAttachmentInput[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const parsed: ChatAttachmentInput[] = [];
  for (const item of raw.slice(0, MAX_ATTACHMENTS)) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const row = item as Record<string, unknown>;
    const mimeType = typeof row['mimeType'] === 'string' ? row['mimeType'].trim().toLowerCase() : '';
    if (!mimeType) {
      continue;
    }
    const isImage = mimeType.startsWith(ALLOWED_IMAGE_PREFIX);
    const isPdf = mimeType === ALLOWED_PDF;
    if (!isImage && !isPdf) {
      continue;
    }

    const url = typeof row['url'] === 'string' ? row['url'].trim() : '';
    const data = typeof row['data'] === 'string' ? row['data'].trim() : '';
    if (!url && !data) {
      continue;
    }

    const name = typeof row['name'] === 'string' ? row['name'].trim() : undefined;
    parsed.push({
      mimeType,
      ...(url ? { url } : {}),
      ...(data ? { data } : {}),
      ...(name ? { name } : {})
    });
  }
  return parsed;
}

function buildMultimodalParts(message: string, attachments: ChatAttachmentInput[]): MultimodalPart[] {
  const parts: MultimodalPart[] = [
    {
      type: 'text',
      text:
        message.trim() ||
        'Please review the attached file(s). Extract useful business details (prices, products, invoice totals, contact info) and help me act on them.'
    }
  ];

  for (const attachment of attachments) {
    const mimeType = attachment.mimeType;
    if (mimeType.startsWith(ALLOWED_IMAGE_PREFIX)) {
      if (attachment.url) {
        parts.push({ type: 'image', image: attachment.url, mimeType });
      } else if (attachment.data) {
        parts.push({ type: 'image', image: decodeBase64(attachment.data), mimeType });
      }
      continue;
    }

    if (mimeType === ALLOWED_PDF) {
      if (attachment.url) {
        parts.push({
          type: 'file',
          data: attachment.url,
          mimeType,
          ...(attachment.name ? { filename: attachment.name } : {})
        });
      } else if (attachment.data) {
        parts.push({
          type: 'file',
          data: decodeBase64(attachment.data),
          mimeType,
          ...(attachment.name ? { filename: attachment.name } : {})
        });
      }
    }
  }

  return parts;
}

function attachmentSummary(attachments: ChatAttachmentInput[]): string {
  if (attachments.length === 0) {
    return '';
  }
  const labels = attachments.map((item, index) => item.name?.trim() || `file-${index + 1}`);
  return `[Attached: ${labels.join(', ')}]`;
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

async function agentTurn(
  tenant: TenantRow,
  profileId: string,
  sessionId: string,
  message: string,
  attachments: ChatAttachmentInput[] = []
): Promise<TurnOutput> {
  const turn: ChatTurn = { tenantId: tenant.id, profileId, widgets: [], invalidateScreens: new Set() };
  const useGoogle = shouldUseGoogleProvider(attachments.length > 0);
  const requestContext = new RequestContext();
  requestContext.set(CHAT_TURN_KEY, turn);
  requestContext.set(ASSISTANT_NAME_KEY, assistantNameOf(tenant));
  requestContext.set(JEENU_CONTEXT_KEY, await buildAgentContext(tenant));
  requestContext.set(USE_GOOGLE_MODEL_KEY, useGoogle);

  const prompt =
    attachments.length > 0
      ? [
          {
            role: 'user' as const,
            content: buildMultimodalParts(message, attachments)
          }
        ]
      : message;

  try {
    const out = await jeenuAgent.generate(prompt, {
      memory: { thread: sessionId, resource: tenant.id },
      requestContext,
      maxSteps: 6,
      ...(useGoogle ? { model: resolveJeenuVisionModel() } : {})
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

export async function handleChat(
  tenantId: string,
  profileId: string,
  payload: { message?: unknown; sessionId?: unknown; attachments?: unknown }
): Promise<ChatResult> {
  const message = typeof payload.message === 'string' ? payload.message.trim() : '';
  const attachments = parseChatAttachments(payload.attachments);
  if (!message && attachments.length === 0) {
    throw AppError.badRequest('Message is required', 'MESSAGE_REQUIRED');
  }
  if (attachments.length > 0 && shouldUseGoogleProvider(true) && !process.env.GOOGLE_API_KEY?.trim()) {
    throw AppError.badRequest(
      'Image and PDF chat needs GOOGLE_API_KEY configured on the server.',
      'GOOGLE_API_KEY_REQUIRED'
    );
  }

  const tenant = await getTenant(tenantId);
  if (!tenant) throw AppError.notFound('Business not found', 'TENANT_NOT_FOUND');
  const sessionId = await ensureActiveSession(tenantId, profileId, typeof payload.sessionId === 'string' ? payload.sessionId : null);

  const submitted = parseSubmittedAnswers(message);
  let output: TurnOutput | null = null;
  if (attachments.length === 0 && submitted?.workflowKey === onboardingTemplate().guidedQuestions.workflowKey) {
    output = await onboardingTurn(tenantId, profileId, submitted.answers);
  } else if (attachments.length === 0 && submitted) {
    output = await guidedActionTurn(tenantId, profileId, submitted.workflowKey, submitted.answers);
  }
  if (!output && needsOnboarding(tenant) && attachments.length === 0) output = await onboardingPrompt(tenant);
  output ??= await agentTurn(tenant, profileId, sessionId, message, attachments);

  const persistedUserText = [attachmentSummary(attachments), message].filter(Boolean).join('\n').trim() || attachmentSummary(attachments);
  const intent = intentForWidget(output.widget);
  const [userMessageId, assistantMessageId] = await appendMessages(tenantId, profileId, sessionId, [
    { role: 'user', text: persistedUserText },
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
