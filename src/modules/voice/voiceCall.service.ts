import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { getPlatformConfig } from '../platform/platformSettings.js';
import { logger } from '../../config/logger.js';
import { pgPool, prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import { universalIntegrations } from '../engine/universalIntegrations.js';
import { leadFollowUpService } from '../leads/leadFollowUp.service.js';
import { invalidateDashboardSummaryCache } from '../tenants/tenant.service.js';
import { isIstQuietHours, istStartOfDay, nextIstHour, workflowClock } from '../workflows/istTime.js';
import { workflowEngine } from '../workflows/workflowEngine.js';
import { emitLeadStatusEvents } from '../workflows/workflowEvents.js';
import {
  AI_CALL_WINDOW_IST,
  buildVoiceCallContext,
  leadStatusForOutcome,
  normalizeVoiceWebhook,
  type AiCallOutcome,
  type AiCallStatus,
  type VoiceCallHistoryItem,
  type VoiceCallPlaybook
} from './voiceCall.context.js';
import {
  byokVoiceConfig,
  dispatchProviderCall,
  managedVoiceConfig,
  type VoiceProviderConfig
} from './voiceCall.providers.js';
import { ensureVoiceTablesOnce } from './voiceCall.schema.js';

export const AI_VOICE_APP_KEY = 'ai_voice_call';
export const VOICE_INVALIDATE_SCREENS = ['LEADS', 'LIVE_ACTIVITIES'] as const;

const AI_CALL_DAILY_LIMIT = 100;
const IN_PROGRESS_WINDOW_MS = 15 * 60 * 1000;
const CLOSED_STATUSES = new Set(['WON', 'CONVERTED', 'LOST']);

export type VoiceCallSource = 'CHAT' | 'AUTOMATION' | 'WORKFLOW' | 'SCHEDULE' | 'DASHBOARD' | 'MCP';

export interface DispatchAiLeadCallInput {
  tenantId: string;
  leadId: string;
  customObjective?: string | null;
  source?: VoiceCallSource;
  /** Skip the 9 AM – 8 PM IST window check (callers that already deferred). */
  skipCallingWindow?: boolean;
}

export interface AiVoiceCallRecord {
  id: string;
  leadId: string;
  provider: string;
  mode: string;
  providerCallId: string | null;
  status: AiCallStatus;
  outcome: AiCallOutcome | null;
  source: string;
  languageCode: string;
  objective: string | null;
  durationSec: number | null;
  summary: string | null;
  transcript: string | null;
  recordingUrl: string | null;
  errorMessage: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

export interface VoiceWebhookResult {
  callId: string;
  leadId: string;
  duplicate: boolean;
  status: string;
  outcome: string | null;
  leadStatus?: string | null;
  invalidateScreens: string[];
}

const CALL_COLUMNS = `
  "id", "leadId", "provider", "mode", "providerCallId", "status", "outcome", "source",
  "languageCode", "objective", "durationSec", "summary", "transcript", "recordingUrl",
  "errorMessage",
  "createdAt" AT TIME ZONE 'UTC' AS "createdAt",
  "completedAt" AT TIME ZONE 'UTC' AS "completedAt"
`;

function toE164India(phone: string): string {
  const digits = phone.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) {
    return digits;
  }
  const bare = digits.replace(/^0+/, '');
  if (bare.length === 10) {
    return `+91${bare}`;
  }
  if (bare.length === 12 && bare.startsWith('91')) {
    return `+${bare}`;
  }
  return `+${bare}`;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function outcomeLabel(outcome: AiCallOutcome | null): string {
  switch (outcome) {
    case 'INTERESTED':
      return 'Interested';
    case 'CALLBACK_REQUESTED':
      return 'Callback requested';
    case 'NOT_INTERESTED':
      return 'Not interested';
    case 'NO_ANSWER':
      return 'No answer';
    default:
      return 'Completed';
  }
}

export function voiceWebhookUrl(token: string): string {
  return `${env.SERVER_PUBLIC_BASE_URL.replace(/\/+$/, '')}/api/v1/webhooks/voice-call?token=${encodeURIComponent(token)}`;
}

class VoiceCallService {
  async resolveProvider(
    tenantId: string
  ): Promise<{ config: VoiceProviderConfig; mode: 'MANAGED' | 'BYOK' }> {
    const creds = await universalIntegrations.getValidCredentials(tenantId, AI_VOICE_APP_KEY);
    if (!creds) {
      throw new AppError(400, 'INTEGRATION_NOT_CONNECTED', 'AI Voice Call is not enabled for this workspace', {
        hint: 'Open Apps and tap "Enable Managed AI Calling".',
        recovery: 'RECONNECT_APP'
      });
    }
    if (creds.metadata['mode'] === 'MANAGED') {
      const managed = await managedVoiceConfig();
      if (!managed) {
        throw new AppError(503, 'MANAGED_VOICE_UNAVAILABLE', 'Managed AI calling is not configured on this server', {
          hint: 'Ask the platform admin to add Bolna or Sarvam + Exotel keys.',
          recovery: 'CONTACT_SUPPORT'
        });
      }
      return { config: managed, mode: 'MANAGED' };
    }
    const byok = byokVoiceConfig(creds.apiKey, creds.metadata);
    if (!byok) {
      throw new AppError(400, 'VOICE_BYOK_INCOMPLETE', 'Voice provider keys are incomplete', {
        hint: 'Reconnect AI Voice Call with your Bolna API key and agent ID.',
        recovery: 'RECONNECT_APP'
      });
    }
    return { config: byok, mode: 'BYOK' };
  }

  /** Validates platform keys and returns the metadata for a 1-tap managed connection. */
  async isManagedCallingAvailable(): Promise<boolean> {
    return (await managedVoiceConfig()) !== null;
  }

  async managedActivationMetadata(): Promise<{ metadata: Record<string, unknown>; accountLabel: string }> {
    const managed = await managedVoiceConfig();
    if (!managed) {
      throw new AppError(503, 'MANAGED_VOICE_UNAVAILABLE', 'Managed AI calling is not configured on this server', {
        hint: 'Ask the platform admin to add Bolna or Sarvam + Exotel keys.',
        recovery: 'CONTACT_SUPPORT'
      });
    }
    return {
      metadata: {
        mode: 'MANAGED',
        provider: managed.provider,
        activatedAt: new Date().toISOString()
      },
      accountLabel: managed.provider === 'BOLNA' ? 'Managed AI Calling · Bolna' : 'Managed AI Calling · Sarvam'
    };
  }

  private async loadCallInputs(tenantId: string, leadId: string) {
    const lead = await prisma.lead.findFirst({
      where: { id: leadId, tenantId },
      select: {
        id: true,
        contactName: true,
        contactPhone: true,
        companyName: true,
        city: true,
        status: true,
        aiSummary: true,
        lastOutcome: true,
        activities: {
          orderBy: { createdAt: 'desc' },
          take: 6,
          select: { activityType: true, outcome: true, notes: true, createdAt: true }
        },
        conversation: {
          select: {
            messages: {
              orderBy: { createdAt: 'desc' },
              take: 6,
              select: { senderType: true, content: true, createdAt: true }
            }
          }
        }
      }
    });
    if (!lead) {
      throw AppError.notFound('Lead not found', 'LEAD_NOT_FOUND');
    }

    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        businessName: true,
        businessCategory: true,
        city: true,
        productsOrServices: true,
        priceRange: true,
        primaryGoal: true,
        brandTone: true,
        customerLanguages: true,
        paymentLink: true,
        aiProfile: { select: { salesPlaybookJson: true } }
      }
    });
    if (!tenant) {
      throw AppError.notFound('Workspace not found', 'TENANT_NOT_FOUND');
    }

    const history: VoiceCallHistoryItem[] = [
      ...lead.activities.map((a) => ({
        at: a.createdAt,
        kind: 'ACTIVITY' as const,
        text: [a.activityType, a.outcome, a.notes?.split('\n')[0]].filter(Boolean).join(' · ')
      })),
      ...(lead.conversation?.messages ?? []).map((m) => ({
        at: m.createdAt,
        kind: m.senderType === 'LEAD' ? ('LEAD_MESSAGE' as const) : ('BUSINESS_MESSAGE' as const),
        text: m.content
      }))
    ];

    return { lead, tenant, history, playbook: asRecord(tenant.aiProfile?.salesPlaybookJson) as VoiceCallPlaybook };
  }

  async dispatchAiLeadCall(input: DispatchAiLeadCallInput) {
    await ensureVoiceTablesOnce();
    const now = workflowClock.now();
    const { lead, tenant, history, playbook } = await this.loadCallInputs(input.tenantId, input.leadId);

    if (CLOSED_STATUSES.has(lead.status)) {
      throw AppError.badRequest(`This lead is already ${lead.status.toLowerCase()}`, 'LEAD_CLOSED');
    }
    if (!input.skipCallingWindow && isIstQuietHours(now, AI_CALL_WINDOW_IST.endHour, AI_CALL_WINDOW_IST.startHour)) {
      throw new AppError(400, 'OUTSIDE_CALLING_HOURS', 'AI calls run between 9 AM and 8 PM IST', {
        hint: 'Try again after 9 AM, or let a workflow schedule it.',
        recovery: 'RETRY',
        nextWindowAt: nextIstHour(now, AI_CALL_WINDOW_IST.startHour).toISOString()
      });
    }

    const busy = await pgPool.query<{ id: string }>(
      `SELECT "id" FROM "AiVoiceCall"
        WHERE "tenantId" = $1 AND "leadId" = $2 AND "status" = 'INITIATED'
          AND "createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC')
        LIMIT 1`,
      [input.tenantId, input.leadId, new Date(now.getTime() - IN_PROGRESS_WINDOW_MS).toISOString()]
    );
    if (busy.rows.length > 0) {
      throw AppError.conflict('An AI call to this lead is already in progress', 'AI_CALL_IN_PROGRESS');
    }

    const today = await pgPool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM "AiVoiceCall"
        WHERE "tenantId" = $1 AND "createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC')`,
      [input.tenantId, istStartOfDay(now).toISOString()]
    );
    if (Number(today.rows[0]?.count ?? 0) >= AI_CALL_DAILY_LIMIT) {
      throw AppError.tooManyRequests(`Daily AI call limit (${AI_CALL_DAILY_LIMIT}) reached`, 'AI_CALL_DAILY_LIMIT');
    }

    const { config, mode } = await this.resolveProvider(input.tenantId);
    const context = buildVoiceCallContext({
      business: tenant,
      playbook,
      lead,
      history,
      customObjective: input.customObjective
    });
    const toPhone = toE164India(lead.contactPhone);
    const webhookToken = crypto.randomBytes(24).toString('hex');
    const source = input.source ?? 'DASHBOARD';

    const inserted = await pgPool.query<{ id: string }>(
      `INSERT INTO "AiVoiceCall"
        ("tenantId", "leadId", "provider", "mode", "status", "source", "toPhone", "languageCode",
         "objective", "contextJson", "webhookToken", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, 'INITIATED', $5, $6, $7, $8, $9::jsonb, $10,
               ($11::timestamptz AT TIME ZONE 'UTC'), ($11::timestamptz AT TIME ZONE 'UTC'))
       RETURNING "id"`,
      [
        input.tenantId,
        input.leadId,
        config.provider,
        mode,
        source,
        toPhone,
        context.languageCode,
        context.objective,
        JSON.stringify({
          languageStyle: context.languageStyle,
          agentName: context.agentName,
          openingLine: context.openingLine,
          systemPrompt: context.systemPrompt
        }),
        webhookToken,
        now.toISOString()
      ]
    );
    const callId = inserted.rows[0]!.id;

    let providerCallId: string;
    try {
      const result = await dispatchProviderCall(config, {
        callId,
        toPhone,
        context,
        statusCallbackUrl: voiceWebhookUrl(webhookToken)
      });
      providerCallId = result.providerCallId;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Voice provider error';
      await pgPool.query(
        `UPDATE "AiVoiceCall" SET "status" = 'FAILED', "errorMessage" = $2,
           "completedAt" = NOW() AT TIME ZONE 'UTC', "updatedAt" = NOW() AT TIME ZONE 'UTC'
         WHERE "id" = $1`,
        [callId, message.slice(0, 500)]
      );
      throw err;
    }

    await pgPool.query(
      `UPDATE "AiVoiceCall" SET "providerCallId" = $2, "updatedAt" = NOW() AT TIME ZONE 'UTC' WHERE "id" = $1`,
      [callId, providerCallId]
    );
    await prisma.$transaction([
      prisma.leadActivity.create({
        data: {
          tenantId: input.tenantId,
          leadId: input.leadId,
          activityType: 'AI_CALL',
          outcome: 'INITIATED',
          notes: `AI call started (${context.languageStyle === 'ENGLISH' ? 'English' : context.languageStyle === 'TAMIL' ? 'Tamil' : 'Tamil + English'}). Goal: ${context.objective}`
        }
      }),
      prisma.lead.update({ where: { id: input.leadId }, data: { lastContactedAt: now } })
    ]);

    invalidateDashboardSummaryCache(input.tenantId);
    logger.info({ tenantId: input.tenantId, leadId: input.leadId, callId, provider: config.provider }, 'AI voice call initiated');

    return {
      callId,
      providerCallId,
      status: 'INITIATED' as const,
      provider: config.provider,
      mode,
      languageCode: context.languageCode,
      languageStyle: context.languageStyle,
      openingLine: context.openingLine,
      objective: context.objective,
      invalidateScreens: [...VOICE_INVALIDATE_SCREENS]
    };
  }

  private async findCallForWebhook(providerCallId: string | null, callId: string | null) {
    if (!providerCallId && !callId) {
      return null;
    }
    const res = await pgPool.query<{
      id: string;
      tenantId: string;
      leadId: string;
      status: string;
      outcome: string | null;
      webhookToken: string;
    }>(
      `SELECT "id", "tenantId", "leadId", "status", "outcome", "webhookToken" FROM "AiVoiceCall"
        WHERE ($1::text IS NOT NULL AND "providerCallId" = $1)
           OR ($2::uuid IS NOT NULL AND "id" = $2::uuid)
        ORDER BY "createdAt" DESC
        LIMIT 1`,
      [providerCallId, callId]
    );
    return res.rows[0] ?? null;
  }

  async handleCallWebhook(body: Record<string, unknown>, token: string | null): Promise<VoiceWebhookResult> {
    await ensureVoiceTablesOnce();
    const event = normalizeVoiceWebhook(body);
    const call = await this.findCallForWebhook(event.providerCallId, event.callId);
    if (!call) {
      throw AppError.notFound('Unknown AI call', 'AI_CALL_NOT_FOUND');
    }
    const webhookSecret = (await getPlatformConfig()).voice.webhookSecret;
    const authorized =
      Boolean(token) &&
      (safeEqual(token!, call.webhookToken) || (webhookSecret ? safeEqual(token!, webhookSecret) : false));
    if (!authorized) {
      throw AppError.unauthorized('Invalid voice webhook token', 'VOICE_WEBHOOK_UNAUTHORIZED');
    }

    if (call.status !== 'INITIATED') {
      return {
        callId: call.id,
        leadId: call.leadId,
        duplicate: true,
        status: call.status,
        outcome: call.outcome,
        invalidateScreens: [...VOICE_INVALIDATE_SCREENS]
      };
    }

    if (event.status === 'INITIATED') {
      await pgPool.query(
        `UPDATE "AiVoiceCall" SET "updatedAt" = NOW() AT TIME ZONE 'UTC' WHERE "id" = $1`,
        [call.id]
      );
      return {
        callId: call.id,
        leadId: call.leadId,
        duplicate: false,
        status: 'INITIATED',
        outcome: null,
        invalidateScreens: [...VOICE_INVALIDATE_SCREENS]
      };
    }

    return this.completeCall(call, event);
  }

  private async completeCall(
    call: { id: string; tenantId: string; leadId: string },
    event: ReturnType<typeof normalizeVoiceWebhook>
  ): Promise<VoiceWebhookResult> {
    const { tenantId, leadId } = call;
    const now = workflowClock.now();
    const outcome: AiCallOutcome | null =
      event.status === 'FAILED'
        ? null
        : event.outcome ?? (event.summary || event.transcript ? null : 'NO_ANSWER');

    const claimed = await pgPool.query(
      `UPDATE "AiVoiceCall" SET
          "status" = $2, "outcome" = $3, "durationSec" = $4, "summary" = $5, "transcript" = $6,
          "recordingUrl" = $7, "completedAt" = ($8::timestamptz AT TIME ZONE 'UTC'),
          "updatedAt" = ($8::timestamptz AT TIME ZONE 'UTC')
        WHERE "id" = $1 AND "tenantId" = $9 AND "status" = 'INITIATED'`,
      [
        call.id,
        event.status,
        outcome,
        event.durationSec,
        event.summary,
        event.transcript,
        event.recordingUrl,
        now.toISOString(),
        tenantId
      ]
    );
    if (claimed.rowCount === 0) {
      return {
        callId: call.id,
        leadId,
        duplicate: true,
        status: event.status,
        outcome,
        invalidateScreens: [...VOICE_INVALIDATE_SCREENS]
      };
    }

    const lead = await prisma.lead.findFirst({
      where: { id: leadId, tenantId },
      select: { status: true }
    });
    if (!lead) {
      return {
        callId: call.id,
        leadId,
        duplicate: false,
        status: event.status,
        outcome,
        leadStatus: null,
        invalidateScreens: [...VOICE_INVALIDATE_SCREENS]
      };
    }

    const previousStatus = lead.status;
    const mapped = leadStatusForOutcome(outcome);
    const nextStatus = mapped && !(previousStatus === 'WON' || previousStatus === 'CONVERTED') ? mapped : null;
    const callbackAt = outcome === 'CALLBACK_REQUESTED' ? nextIstHour(now, 11) : null;

    const notes = [
      `AI call · ${outcomeLabel(outcome)}${event.durationSec !== null ? ` · ${event.durationSec}s` : ''}`,
      event.summary ? `Summary: ${event.summary}` : '',
      event.transcript ? `Transcript:\n${event.transcript.slice(0, 8000)}` : ''
    ]
      .filter(Boolean)
      .join('\n\n');

    await prisma.$transaction([
      prisma.leadActivity.create({
        data: {
          tenantId,
          leadId,
          activityType: 'AI_CALL',
          outcome: outcome ?? 'FAILED',
          notes,
          nextFollowUpAt: callbackAt
        }
      }),
      prisma.lead.update({
        where: { id: leadId },
        data: {
          lastOutcome: `AI_CALL_${outcome ?? 'FAILED'}`,
          ...(event.summary ? { aiSummary: event.summary } : {}),
          ...(nextStatus ? { status: nextStatus } : {}),
          ...(nextStatus === 'LOST' ? { closedAt: now, nextFollowUpAt: null } : {}),
          ...(nextStatus === 'QUALIFIED' ? { nextFollowUpAt: null } : {}),
          ...(callbackAt ? { nextFollowUpAt: callbackAt } : {})
        }
      })
    ]);

    if (outcome === 'NOT_INTERESTED' || outcome === 'INTERESTED') {
      await leadFollowUpService.cancelFollowUpsForLead(tenantId, leadId, `AI_CALL_${outcome}`);
    }

    const callData = {
      outcome: outcome ?? 'FAILED',
      channel: 'AI_VOICE',
      callId: call.id,
      durationSec: event.durationSec,
      nextFollowUpAt: callbackAt?.toISOString() ?? null
    };
    try {
      await workflowEngine.emit(tenantId, 'call.logged', { leadId, data: callData });
      await emitLeadStatusEvents(tenantId, leadId, previousStatus, nextStatus, callData);
    } catch (err) {
      logger.warn({ err, tenantId, leadId, callId: call.id }, 'AI call workflow events failed');
    }

    invalidateDashboardSummaryCache(tenantId);
    return {
      callId: call.id,
      leadId,
      duplicate: false,
      status: event.status,
      outcome,
      leadStatus: nextStatus ?? previousStatus,
      invalidateScreens: [...VOICE_INVALIDATE_SCREENS]
    };
  }

  async listCallsForLead(tenantId: string, leadId: string, limit = 10): Promise<AiVoiceCallRecord[]> {
    await ensureVoiceTablesOnce();
    const res = await pgPool.query<AiVoiceCallRecord>(
      `SELECT ${CALL_COLUMNS} FROM "AiVoiceCall"
        WHERE "tenantId" = $1 AND "leadId" = $2
        ORDER BY "createdAt" DESC
        LIMIT $3`,
      [tenantId, leadId, Math.min(Math.max(limit, 1), 50)]
    );
    return res.rows;
  }

  async latestCallsForLeads(tenantId: string, leadIds: string[]): Promise<Map<string, AiVoiceCallRecord>> {
    const map = new Map<string, AiVoiceCallRecord>();
    if (leadIds.length === 0) {
      return map;
    }
    await ensureVoiceTablesOnce();
    const res = await pgPool.query<AiVoiceCallRecord>(
      `SELECT DISTINCT ON ("leadId") ${CALL_COLUMNS} FROM "AiVoiceCall"
        WHERE "tenantId" = $1 AND "leadId" = ANY($2::uuid[])
        ORDER BY "leadId", "createdAt" DESC`,
      [tenantId, leadIds]
    );
    for (const row of res.rows) {
      map.set(row.leadId, row);
    }
    return map;
  }
}

export const voiceCallService = new VoiceCallService();
