import { env } from '../config/env';
import { ensureServerTables, query, queryOne } from '../db/pool';
import { errorMessage } from '../lib/errors';
import { generateText } from '../lib/llm';
import { getFirstPath, getPath } from '../lib/template';
import { getBaseApps } from '../registry/appRegistry';
import { sendOutboundMessage } from '../registry/channels';
import { runHttpSteps } from '../registry/httpRunner';
import { tryDecrypt } from '../lib/crypto';
import type { AppDefinition, WebhookRoutingSpec } from '../registry/types';
import { postAssistantCard } from './chat';
import { recordMessage } from './conversations';
import { emitDomainEvent } from './events';
import { getPlaybook } from './onboarding';
import { businessContext, getTenant } from './tenants';
import { upsertLead } from './leads';

/** Returns true the first time an event id is seen; replays return false. */
export async function claimWebhookEvent(id: string, source: string): Promise<boolean> {
  await ensureServerTables();
  const rows = await query(`insert into jeenora_webhook_events (id, source) values ($1, $2) on conflict (id) do nothing returning id`, [id, source]);
  return rows.length > 0;
}

interface RoutedConnection {
  tenantId: string;
  ownerProfileId: string;
  accessToken: string | null;
}

function metadataMatches(metadata: Record<string, unknown>, keys: string[], value: string): boolean {
  return keys.some((key) => {
    const found = getPath(metadata, key);
    return Array.isArray(found) ? found.map(String).includes(value) : found !== undefined && String(found) === value;
  });
}

async function routeToTenant(app: AppDefinition, routeValue: string): Promise<RoutedConnection | null> {
  const rows = await query<{ tenantId: string; metadataJson: Record<string, unknown> | null; accessTokenEncrypted: string | null; ownerProfileId: string }>(
    `select i."tenantId", i."metadataJson", i."accessTokenEncrypted", t."ownerProfileId"
     from "TenantIntegration" i join "Tenant" t on t.id = i."tenantId"
     where i."appKey" = $1 and i.status = 'CONNECTED'`,
    [app.appKey]
  );
  const match = rows.find((r) => metadataMatches(r.metadataJson ?? {}, app.webhookRouting?.metadataKeys ?? [], routeValue));
  return match ? { tenantId: match.tenantId, ownerProfileId: match.ownerProfileId, accessToken: tryDecrypt(match.accessTokenEncrypted) } : null;
}

function appsForField(field: string): Array<AppDefinition & { webhookRouting: WebhookRoutingSpec }> {
  return [...getBaseApps().values()].filter((a): a is AppDefinition & { webhookRouting: WebhookRoutingSpec } => a.webhookRouting?.field === field);
}

export interface WebhookSummary {
  received: number;
  processed: number;
  duplicates: number;
  unrouted: number;
  errors: string[];
}

/** Handles Meta webhook payloads (`entry[].changes[]`) for every app whose metadata claims the change field. */
export async function processMetaWebhook(payload: Record<string, any>, source: string): Promise<WebhookSummary> {
  const summary: WebhookSummary = { received: 0, processed: 0, duplicates: 0, unrouted: 0, errors: [] };
  for (const entry of (payload['entry'] as any[]) ?? []) {
    for (const change of (entry?.changes as any[]) ?? []) {
      for (const app of appsForField(String(change?.field ?? ''))) {
        const spec = app.webhookRouting;
        const value = (change.value ?? {}) as Record<string, unknown>;
        const items = spec.itemsPath ? ((getPath(value, spec.itemsPath) as unknown[]) ?? []) : [value];
        for (const item of items) {
          summary.received += 1;
          try {
            const outcome = await processItem(app, spec, value, item as Record<string, unknown>, source);
            summary[outcome] += 1;
          } catch (error) {
            summary.errors.push(errorMessage(error));
          }
        }
      }
    }
  }
  return summary;
}

async function processItem(
  app: AppDefinition,
  spec: WebhookRoutingSpec,
  value: Record<string, unknown>,
  item: Record<string, unknown>,
  source: string
): Promise<'processed' | 'duplicates' | 'unrouted'> {
  const dedupeId = String(getPath(item, spec.dedupePath ?? 'id') ?? '');
  if (!dedupeId) return 'unrouted';
  const routeValue = String(getPath(value, spec.routeValuePath ?? '') ?? '');
  const routed = routeValue ? await routeToTenant(app, routeValue) : null;
  if (!routed) return 'unrouted';
  if (!(await claimWebhookEvent(`${app.appKey}:${dedupeId}`, source))) return 'duplicates';

  const scope: Record<string, unknown> = { value, item };
  if (spec.fetch) {
    const ctx: Record<string, unknown> = { ...scope, credentials: { accessToken: routed.accessToken }, env: process.env };
    const results = await runHttpSteps([spec.fetch], ctx);
    scope['record'] = results[spec.fetch.id];
  }
  const field = (name: string) => {
    const path = spec.fields[name];
    const v = path ? getFirstPath(scope, path) : undefined;
    return v === undefined || v === null ? undefined : String(v);
  };
  const phone = field('phone');
  if (!phone) return 'unrouted';

  const { lead, isNew } = await upsertLead(routed.tenantId, null, {
    contactName: field('name') ?? 'Unknown',
    contactPhone: phone,
    city: field('city') ?? null,
    campaignId: field('campaignId') ?? null,
    sourceCode: spec.leadSource ?? app.appKey,
    metadata: { webhook: app.appKey, externalId: dedupeId }
  });

  const text = field('text');
  if (text) {
    await recordMessage({ tenantId: routed.tenantId, leadId: lead.id, senderType: 'LEAD', content: text, externalMessageId: dedupeId });
    emitDomainEvent({ tenantId: routed.tenantId, type: 'whatsapp.inbound', leadId: lead.id, data: { text, isNew } });
    void autoReply(routed, lead.id, lead.contactName, phone, text).catch((e) => console.error('[webhooks] auto-reply failed:', errorMessage(e)));
  }
  return 'processed';
}

/** AI first response on inbound WhatsApp, only when the owner left AI replies on for this lead. */
async function autoReply(routed: RoutedConnection, leadId: string, name: string, phone: string, text: string) {
  const settings = await queryOne<{ aiAutoReply: boolean; aiCloserEnabled: boolean | null }>(
    `select l."aiAutoReply", b."aiCloserEnabled" from "Lead" l left join "BotConfig" b on b."tenantId" = l."tenantId" where l.id = $1`,
    [leadId]
  );
  if (!settings?.aiAutoReply || settings.aiCloserEnabled === false) return;
  const [tenant, { playbook }, history] = await Promise.all([
    getTenant(routed.tenantId),
    getPlaybook(routed.tenantId),
    query<{ senderType: string; content: string }>(
      `select m."senderType", m.content from "Message" m join "Conversation" c on c.id = m."conversationId"
       where c."leadId" = $1 order by m."createdAt" desc limit 8`,
      [leadId]
    )
  ]);
  if (!tenant) return;
  const biz = businessContext(tenant);
  const persona = playbook?.persona;
  const reply = await generateText(
    `You are ${biz.assistantName}, ${persona?.role ?? `assistant for ${biz.name}`}. Tone: ${persona?.tone ?? 'warm and short'}.
Business: ${biz.name}, sells ${biz.products} in ${biz.city || 'India'}. Price range: ${biz.priceRange || 'ask the owner'}.
Rules: ${(persona?.doList ?? []).join('; ')}. Never: ${(persona?.dontList ?? []).join('; ')}.
Reply on WhatsApp in the customer's language in at most 2 short sentences, and ask one question to qualify them.`,
    `Conversation (newest last):\n${history
      .reverse()
      .map((m) => `${m.senderType === 'LEAD' ? name : 'You'}: ${m.content}`)
      .join('\n')}\nLatest: ${text}`
  );
  if (!reply) return;
  await sendOutboundMessage({ tenantId: routed.tenantId, profileId: routed.ownerProfileId, to: phone, message: reply, source: 'WEBHOOK' });
  await query(`update "Lead" set status = 'AI_CHATTING', "updatedAt" = now() where id = $1 and status = 'NEW'`, [leadId]);
}

/** Voice provider callbacks, mapped through the app's `webhook` metadata. */
export async function processVoiceWebhook(payload: Record<string, unknown>, appKey?: string) {
  const app = [...getBaseApps().values()].find((a) => a.webhook && (!appKey || a.appKey === appKey));
  if (!app?.webhook) return { processed: false, reason: 'no voice app' };
  const spec = app.webhook;
  const providerCallId = spec.idPaths.map((p) => getPath(payload, p)).find((v) => typeof v === 'string' && v);
  if (!providerCallId) return { processed: false, reason: 'missing call id' };
  const providerStatus = String(getPath(payload, spec.statusPath) ?? '').toLowerCase();
  const status = spec.completedStatuses.includes(providerStatus) ? 'COMPLETED' : spec.failedStatuses.includes(providerStatus) ? 'FAILED' : null;

  const call = await queryOne<{ id: string; tenantId: string; leadId: string; status: string }>(
    `select id, "tenantId", "leadId", status from "AiVoiceCall" where provider = $1 and "providerCallId" = $2`,
    [app.appKey, providerCallId]
  );
  if (!call) return { processed: false, reason: 'unknown call' };
  if (!(await claimWebhookEvent(`voice:${providerCallId}:${providerStatus || 'update'}`, 'voice-call'))) return { processed: false, duplicate: true };

  const field = (name: string) => {
    const path = spec.fields[name];
    const v = path ? getFirstPath(payload, path) : undefined;
    return v === undefined || v === null || v === '' ? null : v;
  };
  const duration = Number(field('durationSec'));
  const transcriptRaw = field('transcript');
  const transcript =
    typeof transcriptRaw === 'string'
      ? transcriptRaw
      : transcriptRaw
        ? JSON.stringify(transcriptRaw)
        : null;
  const summaryRaw = field('summary');
  const summary =
    typeof summaryRaw === 'string'
      ? summaryRaw
      : summaryRaw && typeof summaryRaw === 'object'
        ? JSON.stringify(summaryRaw)
        : summaryRaw != null
          ? String(summaryRaw)
          : null;
  const outcomeRaw = field('outcome');
  const outcome = outcomeRaw == null ? null : String(outcomeRaw);
  await query(
    `update "AiVoiceCall" set status = coalesce($2, status), summary = coalesce($3, summary), transcript = coalesce($4, transcript),
       "durationSec" = coalesce($5, "durationSec"), "recordingUrl" = coalesce($6, "recordingUrl"), outcome = coalesce($7, outcome),
       "completedAt" = case when $2 is not null then now() else "completedAt" end, "updatedAt" = now()
     where id = $1`,
    [
      call.id,
      status,
      summary,
      transcript,
      Number.isFinite(duration) && duration > 0 ? Math.round(duration) : null,
      field('recordingUrl') as string | null,
      outcome
    ]
  );

  if (status && call.status === 'INITIATED') {
    const owner = await queryOne<{ ownerProfileId: string; contactName: string }>(
      `select t."ownerProfileId", l."contactName" from "Tenant" t join "Lead" l on l.id = $2 where t.id = $1`,
      [call.tenantId, call.leadId]
    );
    if (owner) {
      await postAssistantCard(call.tenantId, owner.ownerProfileId, {
        role: 'assistant',
        text: `AI call with ${owner.contactName} ${status === 'COMPLETED' ? 'finished' : 'did not connect'}.`,
        intent: 'GENERATIVE_UI',
        uiWidget: {
          type: 'GENERATIVE_UI',
          data: {
            surfaceId: `ai-call-${call.id}`,
            title: `AI call · ${owner.contactName}`,
            blocks: [
              { kind: 'callout', text: String(field('summary') ?? (status === 'COMPLETED' ? 'Call completed.' : 'Call failed.')), tone: status === 'COMPLETED' ? 'success' : 'warning' },
              { kind: 'actions', buttons: [{ label: 'Schedule follow-up', prompt: `Schedule a follow-up for lead ${call.leadId}`, primary: true }] }
            ]
          }
        }
      });
    }
    emitDomainEvent({ tenantId: call.tenantId, type: 'ai_call.finished', leadId: call.leadId, data: { status, outcome: field('outcome') } });
  }
  return { processed: true, callId: call.id, status: status ?? 'IN_PROGRESS' };
}

export function voiceWebhookAuthorized(secretHeader: string | undefined, secretQuery: string | undefined): boolean {
  if (!env.VOICE_WEBHOOK_SECRET) return true;
  return secretHeader === env.VOICE_WEBHOOK_SECRET || secretQuery === env.VOICE_WEBHOOK_SECRET;
}
