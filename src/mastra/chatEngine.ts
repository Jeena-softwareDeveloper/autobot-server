import { streamSSE } from 'hono/streaming';
import type { Context } from 'hono';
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
  describeJeenuModel,
  hasGoogleApiKey,
  jeenuAgent,
  resolveJeenuModel,
  resolveJeenuVisionModel,
  shouldUseGoogleProvider
} from './agents/jeenu';
import {
  type AttachmentEnrichment,
  type ChatAttachmentInput,
  type MultimodalPart,
  buildMultimodalParts,
  buildPersistedUserText,
  buildVisionMemoryNote,
  enrichChatAttachments,
  logChatAttachments,
  normalizeChatMimeType,
  parseChatAttachments
} from './chatAttachments';
import { CHAT_TURN_KEY, type ChatTurn } from './tools/context';

export type { ChatAttachmentInput };
export { normalizeChatMimeType, parseChatAttachments };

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

export type ChatStreamEvent =
  | { type: 'meta'; sessionId: string; assistantName: string | null }
  | { type: 'status'; message: string }
  | { type: 'text'; delta: string }
  | { type: 'done'; result: ChatResult }
  | { type: 'error'; message: string; code?: string };

interface TurnOutput {
  replyText: string;
  widget: UiWidget | null;
  invalidateScreens: string[];
  assistantName?: string;
}

function toolStatusLabel(toolName: string): string {
  switch (toolName) {
    case 'set_assistant_name':
      return 'Saving assistant name...';
    case 'lookup_app_schema':
      return 'Looking up apps...';
    case 'run_dynamic_app_action':
      return 'Working on that action...';
    case 'manage_leads_and_calls':
      return 'Checking leads and calls...';
    case 'schedule_followup_flow':
      return 'Scheduling follow-up...';
    default:
      return `Using ${toolName.replace(/_/g, ' ')}...`;
  }
}

function resolveMaxSteps(message: string, needsVision: boolean): number {
  if (needsVision) return 4;
  if (message.trim().length < 100) return 3;
  return 5;
}

function googleFastProviderOptions() {
  return {
    google: {
      thinkingConfig: {
        thinkingBudget: 0,
        includeThoughts: false
      }
    }
  };
}

function logChatTiming(params: {
  tenantId: string;
  mode: 'sync' | 'stream';
  dbMs: number;
  llmMs: number;
  totalMs: number;
  attachments: number;
  maxSteps: number;
}) {
  console.log(
    `[jeenu] chat timing mode=${params.mode} tenant=${params.tenantId} dbMs=${params.dbMs} llmMs=${params.llmMs} totalMs=${params.totalMs} attachments=${params.attachments} maxSteps=${params.maxSteps}`
  );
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
  const [connections, pending, { playbook }] = await Promise.all([
    listConnections(tenant.id),
    listPendingActions(tenant.id),
    getPlaybook(tenant.id)
  ]);
  const biz = businessContext(tenant);
  const connected = [...connections.values()]
    .filter((c) => c.status === 'CONNECTED')
    .map((c) => `${c.appKey}${c.metadata['managedMode'] === 'demo' ? ' (demo)' : ''}`);
  const goal = onboardingTemplate().primaryGoalLabels[tenant.primaryGoal ?? ''] ?? tenant.primaryGoal ?? '';
  return [
    `Now: ${formatIst(new Date())} IST.`,
    `Business: ${biz.name} — ${biz.category}; sells ${biz.products}; city ${biz.city || 'unknown'}; price range ${biz.priceRange || 'unknown'}; goal ${goal || 'unknown'}.`,
    `Languages: ${tenant.customerLanguages.join(', ') || 'unknown'}.`,
    tenant.assistantName
      ? ''
      : "Owner hasn't named you yet — ask once, then call set_assistant_name.",
    playbook ? `Tone: ${playbook.persona.tone}.` : '',
    `Apps: ${connected.join(', ') || 'none'}.`,
    pending.length ? `${pending.length} pending approvals.` : ''
  ]
    .filter(Boolean)
    .join('\n');
}

interface PreparedAgentTurn {
  turn: ChatTurn;
  requestContext: RequestContext;
  prompt: string | Array<{ role: 'user'; content: MultimodalPart[] }>;
  useGoogle: boolean;
  maxSteps: number;
  dbMs: number;
  enrichment: AttachmentEnrichment;
}

async function prepareAgentTurn(
  tenant: TenantRow,
  profileId: string,
  message: string,
  attachments: ChatAttachmentInput[]
): Promise<PreparedAgentTurn> {
  const dbStart = Date.now();
  const turn: ChatTurn = { tenantId: tenant.id, profileId, widgets: [], invalidateScreens: new Set() };
  const enrichment =
    attachments.length > 0
      ? await enrichChatAttachments(message, attachments)
      : {
          enrichedMessage: message,
          visionAttachments: [],
          documentBlocks: [],
          needsVision: false
        };

  // Any attachment turn uses Gemini (text PDFs via extracted text; scanned/images via multimodal).
  const hasAttachments = attachments.length > 0;
  if (hasAttachments && !hasGoogleApiKey()) {
    throw AppError.badRequest(
      'Attachment chat needs GOOGLE_API_KEY / GEMINI_API_KEY configured on the server.',
      'GOOGLE_API_KEY_REQUIRED'
    );
  }
  const useGoogle = shouldUseGoogleProvider(hasAttachments);
  const resolvedModel = resolveJeenuModel(useGoogle);
  console.log(
    `[chat] attachments=${attachments.length} useGoogle=${hasAttachments} model=${describeJeenuModel(resolvedModel)}`
  );

  const context = await buildAgentContext(tenant);
  const dbMs = Date.now() - dbStart;

  const requestContext = new RequestContext();
  requestContext.set(CHAT_TURN_KEY, turn);
  requestContext.set(ASSISTANT_NAME_KEY, assistantNameOf(tenant));
  requestContext.set(JEENU_CONTEXT_KEY, context);
  // Force Google LanguageModel via agent `model` callback whenever files are attached.
  requestContext.set(USE_GOOGLE_MODEL_KEY, useGoogle);

  const prompt: PreparedAgentTurn['prompt'] =
    enrichment.needsVision
      ? [
          {
            role: 'user' as const,
            content: buildMultimodalParts(enrichment.enrichedMessage, enrichment.visionAttachments)
          }
        ]
      : enrichment.enrichedMessage;

  return {
    turn,
    requestContext,
    prompt,
    useGoogle,
    maxSteps: resolveMaxSteps(enrichment.enrichedMessage, enrichment.needsVision || hasAttachments),
    dbMs,
    enrichment
  };
}

function agentOptions(prepared: PreparedAgentTurn, sessionId: string) {
  return {
    memory: { thread: sessionId, resource: prepared.turn.tenantId },
    requestContext: prepared.requestContext,
    maxSteps: prepared.maxSteps,
    ...(prepared.useGoogle
      ? {
          model: resolveJeenuVisionModel(),
          providerOptions: googleFastProviderOptions()
        }
      : {})
  };
}

function turnFromAgent(turn: ChatTurn, replyText: string | undefined | null): TurnOutput {
  const widget = turn.widgets.at(-1) ?? null;
  return {
    replyText: replyText?.trim() || (widget ? 'Here you go.' : "Sorry, I couldn't work that out. Could you rephrase?"),
    widget,
    invalidateScreens: [...turn.invalidateScreens],
    ...(turn.assistantName ? { assistantName: turn.assistantName } : {})
  };
}

async function agentTurn(
  tenant: TenantRow,
  profileId: string,
  sessionId: string,
  message: string,
  attachments: ChatAttachmentInput[] = [],
  timingMode: 'sync' | 'stream' = 'sync'
): Promise<{ output: TurnOutput; enrichment: AttachmentEnrichment }> {
  const totalStart = Date.now();
  const prepared = await prepareAgentTurn(tenant, profileId, message, attachments);
  const llmStart = Date.now();

  try {
    const out = await jeenuAgent.generate(prepared.prompt, agentOptions(prepared, sessionId));
    const llmMs = Date.now() - llmStart;
    logChatTiming({
      tenantId: tenant.id,
      mode: timingMode,
      dbMs: prepared.dbMs,
      llmMs,
      totalMs: Date.now() - totalStart,
      attachments: attachments.length,
      maxSteps: prepared.maxSteps
    });
    return { output: turnFromAgent(prepared.turn, out.text), enrichment: prepared.enrichment };
  } catch (error) {
    const llmMs = Date.now() - llmStart;
    logChatTiming({
      tenantId: tenant.id,
      mode: timingMode,
      dbMs: prepared.dbMs,
      llmMs,
      totalMs: Date.now() - totalStart,
      attachments: attachments.length,
      maxSteps: prepared.maxSteps
    });
    // Never swallow Google/attachment errors into a silent DeepSeek fallback — log the full error.
    if (prepared.useGoogle || attachments.length > 0) {
      console.error('[chat] google/vision agent turn failed (full error):', error);
    } else {
      console.error('[jeenu] agent turn failed:', error);
    }
    const widget = prepared.turn.widgets.at(-1) ?? null;
    return {
      output: {
        replyText: widget ? 'Here is what I have so far.' : 'I hit a problem reaching my AI brain. Please try again in a moment.',
        widget,
        invalidateScreens: [...prepared.turn.invalidateScreens],
        ...(prepared.turn.assistantName ? { assistantName: prepared.turn.assistantName } : {})
      },
      enrichment: prepared.enrichment
    };
  }
}

async function agentTurnStream(
  tenant: TenantRow,
  profileId: string,
  sessionId: string,
  message: string,
  attachments: ChatAttachmentInput[],
  emit: (event: ChatStreamEvent) => Promise<void>
): Promise<{ output: TurnOutput; enrichment: AttachmentEnrichment }> {
  const totalStart = Date.now();
  const prepared = await prepareAgentTurn(tenant, profileId, message, attachments);
  const llmStart = Date.now();
  let replyText = '';

  try {
    const stream = await jeenuAgent.stream(prepared.prompt, agentOptions(prepared, sessionId));

    for await (const chunk of stream.fullStream) {
      if (!chunk || typeof chunk !== 'object' || !('type' in chunk)) {
        continue;
      }
      const type = (chunk as { type: string }).type;
      if (type === 'text-delta') {
        const delta = (chunk as { payload?: { text?: string } }).payload?.text ?? '';
        if (delta) {
          replyText += delta;
          await emit({ type: 'text', delta });
        }
      } else if (type === 'tool-call') {
        const toolName = (chunk as { payload?: { toolName?: string } }).payload?.toolName ?? '';
        if (toolName) {
          await emit({ type: 'status', message: toolStatusLabel(toolName) });
        }
      }
    }

    // Prefer final aggregated text when available.
    try {
      const finalText = await stream.text;
      if (typeof finalText === 'string' && finalText.trim()) {
        replyText = finalText;
      }
    } catch {
      // keep accumulated deltas
    }

    logChatTiming({
      tenantId: tenant.id,
      mode: 'stream',
      dbMs: prepared.dbMs,
      llmMs: Date.now() - llmStart,
      totalMs: Date.now() - totalStart,
      attachments: attachments.length,
      maxSteps: prepared.maxSteps
    });
    return { output: turnFromAgent(prepared.turn, replyText), enrichment: prepared.enrichment };
  } catch (error) {
    logChatTiming({
      tenantId: tenant.id,
      mode: 'stream',
      dbMs: prepared.dbMs,
      llmMs: Date.now() - llmStart,
      totalMs: Date.now() - totalStart,
      attachments: attachments.length,
      maxSteps: prepared.maxSteps
    });
    if (prepared.useGoogle || attachments.length > 0) {
      console.error('[chat] google/vision agent stream failed (full error):', error);
    } else {
      console.error('[jeenu] agent stream failed:', error);
    }
    const widget = prepared.turn.widgets.at(-1) ?? null;
    return {
      output: {
        replyText:
          replyText.trim() ||
          (widget ? 'Here is what I have so far.' : 'I hit a problem reaching my AI brain. Please try again in a moment.'),
        widget,
        invalidateScreens: [...prepared.turn.invalidateScreens],
        ...(prepared.turn.assistantName ? { assistantName: prepared.turn.assistantName } : {})
      },
      enrichment: prepared.enrichment
    };
  }
}

interface ChatPrep {
  message: string;
  attachments: ChatAttachmentInput[];
  tenant: TenantRow;
  sessionId: string;
  output: TurnOutput | null;
}

async function prepareChat(
  tenantId: string,
  profileId: string,
  payload: { message?: unknown; sessionId?: unknown; attachments?: unknown }
): Promise<ChatPrep> {
  const message = typeof payload.message === 'string' ? payload.message.trim() : '';
  const rawAttachments = payload.attachments;
  const attachments = parseChatAttachments(rawAttachments);
  logChatAttachments(attachments);

  // Client claimed files but none survived parsing (wrong mime / missing data).
  if (Array.isArray(rawAttachments) && rawAttachments.length > 0 && attachments.length === 0) {
    throw AppError.badRequest(
      'Could not read the attached file(s). Send image or PDF with base64 data (or url) and a mimeType.',
      'ATTACHMENTS_INVALID'
    );
  }

  if (!message && attachments.length === 0) {
    throw AppError.badRequest('Message is required', 'MESSAGE_REQUIRED');
  }
  if (attachments.length > 0 && !hasGoogleApiKey()) {
    throw AppError.badRequest(
      'Attachment chat needs GOOGLE_API_KEY / GEMINI_API_KEY configured on the server.',
      'GOOGLE_API_KEY_REQUIRED'
    );
  }

  const [tenant, sessionId] = await Promise.all([
    getTenant(tenantId),
    ensureActiveSession(tenantId, profileId, typeof payload.sessionId === 'string' ? payload.sessionId : null)
  ]);
  if (!tenant) throw AppError.notFound('Business not found', 'TENANT_NOT_FOUND');

  const submitted = parseSubmittedAnswers(message);
  let output: TurnOutput | null = null;
  if (attachments.length === 0 && submitted?.workflowKey === onboardingTemplate().guidedQuestions.workflowKey) {
    output = await onboardingTurn(tenantId, profileId, submitted.answers);
  } else if (attachments.length === 0 && submitted) {
    output = await guidedActionTurn(tenantId, profileId, submitted.workflowKey, submitted.answers);
  }
  if (!output && needsOnboarding(tenant) && attachments.length === 0) output = await onboardingPrompt(tenant);

  return { message, attachments, tenant, sessionId, output };
}

async function persistChatResult(
  tenantId: string,
  profileId: string,
  sessionId: string,
  message: string,
  attachments: ChatAttachmentInput[],
  output: TurnOutput,
  tenant: TenantRow,
  enrichment?: AttachmentEnrichment
): Promise<ChatResult> {
  const visionNote =
    enrichment?.needsVision
      ? buildVisionMemoryNote(enrichment.visionAttachments, output.replyText)
      : undefined;
  const persistedUserText = buildPersistedUserText({
    message,
    attachments,
    documentBlocks: enrichment?.documentBlocks ?? [],
    ...(visionNote ? { visionNote } : {})
  });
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

export async function handleChat(
  tenantId: string,
  profileId: string,
  payload: { message?: unknown; sessionId?: unknown; attachments?: unknown }
): Promise<ChatResult> {
  const totalStart = Date.now();
  const prep = await prepareChat(tenantId, profileId, payload);
  const dbMs = Date.now() - totalStart;

  let output = prep.output;
  let enrichment: AttachmentEnrichment | undefined;
  if (!output) {
    const result = await agentTurn(prep.tenant, profileId, prep.sessionId, prep.message, prep.attachments, 'sync');
    output = result.output;
    enrichment = result.enrichment;
  } else {
    logChatTiming({
      tenantId,
      mode: 'sync',
      dbMs,
      llmMs: 0,
      totalMs: Date.now() - totalStart,
      attachments: prep.attachments.length,
      maxSteps: 0
    });
  }

  return persistChatResult(
    tenantId,
    profileId,
    prep.sessionId,
    prep.message,
    prep.attachments,
    output,
    prep.tenant,
    enrichment
  );
}

/** SSE handler for POST /jeenu/chat/stream — same auth as /jeenu/chat. */
export async function handleChatStreamResponse(
  c: Context,
  tenantId: string,
  profileId: string,
  payload: { message?: unknown; sessionId?: unknown; attachments?: unknown }
): Promise<Response> {
  return streamSSE(c, async (stream) => {
    const emit = async (event: ChatStreamEvent) => {
      await stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
    };

    try {
      const totalStart = Date.now();
      const prep = await prepareChat(tenantId, profileId, payload);
      const dbMs = Date.now() - totalStart;

      await emit({
        type: 'meta',
        sessionId: prep.sessionId,
        assistantName: prep.tenant.assistantName?.trim() || null
      });

      let output = prep.output;
      let enrichment: AttachmentEnrichment | undefined;
      if (!output) {
        if (prep.attachments.length > 0) {
          await emit({ type: 'status', message: 'Reading attached file(s)...' });
        }
        const result = await agentTurnStream(
          prep.tenant,
          profileId,
          prep.sessionId,
          prep.message,
          prep.attachments,
          emit
        );
        output = result.output;
        enrichment = result.enrichment;
      } else {
        // Guided/onboarding replies: push full text as one chunk.
        if (output.replyText) {
          await emit({ type: 'text', delta: output.replyText });
        }
        logChatTiming({
          tenantId,
          mode: 'stream',
          dbMs,
          llmMs: 0,
          totalMs: Date.now() - totalStart,
          attachments: prep.attachments.length,
          maxSteps: 0
        });
      }

      const result = await persistChatResult(
        tenantId,
        profileId,
        prep.sessionId,
        prep.message,
        prep.attachments,
        output,
        prep.tenant,
        enrichment
      );
      await emit({ type: 'done', result });
    } catch (error) {
      const message = error instanceof AppError ? error.message : errorMessage(error);
      const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
      console.error('[jeenu] chat stream error:', message);
      await emit({ type: 'error', message, code });
    }
  });
}
