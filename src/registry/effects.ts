import { randomBytes } from 'node:crypto';
import { query, queryOne } from '../db/pool';
import { errorMessage } from '../lib/errors';
import { fillText } from '../lib/template';
import { recordMessage } from '../domain/conversations';
import { normalizePhone } from '../domain/leads';
import { businessContext, getTenant } from '../domain/tenants';
import type { ExecutionSource } from './executor';
import type { ActionDefinition, AppDefinition } from './types';

export interface EffectContext {
  tenantId: string;
  profileId: string;
  app: AppDefinition;
  action: ActionDefinition;
  inputs: Record<string, unknown>;
  result: Record<string, unknown>;
  ctx: Record<string, unknown>;
  source: ExecutionSource;
  demo: boolean;
}

/** Returns the app screens to refresh after the effect. */
type Effect = (c: EffectContext) => Promise<string[]>;

const DEMO_CALL_COMPLETE_MS = 20_000;

/**
 * Domain side effects an action can opt into through its `effects` metadata. They are
 * keyed by name, not by app, so any app definition can reuse them.
 */
const effects: Record<string, Effect> = {
  record_ai_call: async ({ tenantId, app, inputs, result, source, demo }) => {
    const leadId = String(result['leadId'] ?? inputs['leadId']);
    const row = await queryOne<{ id: string }>(
      `insert into "AiVoiceCall" ("tenantId", "leadId", provider, mode, "providerCallId", status, source, "toPhone",
         "languageCode", objective, "webhookToken", "updatedAt")
       values ($1, $2, $3, $4, $5, 'INITIATED', $6, $7, $8, $9, $10, now()) returning id`,
      [
        tenantId,
        leadId,
        app.appKey,
        demo ? 'DEMO' : 'LIVE',
        result['providerCallId'] ?? null,
        source,
        String(result['to'] ?? ''),
        String(result['languageCode'] ?? inputs['languageCode'] ?? 'ta-IN'),
        result['objective'] ?? inputs['objective'] ?? null,
        randomBytes(16).toString('hex')
      ]
    );
    result['callId'] = row!.id;
    await query(`update "Lead" set "lastContactedAt" = now(), "updatedAt" = now() where id = $1`, [leadId]);
    if (demo) {
      // Demo mode has no telephony provider; finish the call so the UI shows a full lifecycle.
      setTimeout(() => {
        query(
          `update "AiVoiceCall" set status = 'COMPLETED', outcome = 'INTERESTED', "durationSec" = 74,
             summary = '[Demo] Customer is interested and asked for the price list on WhatsApp.',
             "completedAt" = now(), "updatedAt" = now()
           where id = $1 and status = 'INITIATED'`,
          [row!.id]
        ).catch(() => undefined);
      }, DEMO_CALL_COMPLETE_MS).unref?.();
    }
    return ['LEADS', 'LIVE_ACTIVITIES'];
  },

  record_outbound_message: async ({ tenantId, profileId, inputs, result, source }) => {
    const to = typeof inputs['to'] === 'string' ? inputs['to'] : null;
    if (!to) return [];
    const lead = await queryOne<{ id: string }>(`select id from "Lead" where "tenantId" = $1 and "contactPhone" = $2`, [
      tenantId,
      normalizePhone(to)
    ]).catch(() => null);
    if (lead) {
      await recordMessage({
        tenantId,
        leadId: lead.id,
        senderType: source === 'WORKFLOW' || source === 'WEBHOOK' ? 'AI_BOT' : 'HUMAN_STAFF',
        senderProfileId: source === 'WORKFLOW' || source === 'WEBHOOK' ? null : profileId,
        content: String(inputs['message'] ?? ''),
        externalMessageId: typeof result['messageId'] === 'string' ? result['messageId'] : null
      });
    }
    return ['LIVE_ACTIVITIES'];
  },

  broadcast_whatsapp: async ({ tenantId, profileId, inputs, result }) => {
    const { sendOutboundMessage } = await import('./channels');
    const tenant = await getTenant(tenantId);
    const limit = Math.min(Number(inputs['limit']) || 50, 200);
    const audience = await query<{ id: string; contactName: string; contactPhone: string }>(
      `select id, "contactName", "contactPhone" from "Lead"
       where "tenantId" = $1 and status in ('WON', 'CONVERTED') and "updatedAt" > now() - interval '90 days'
       order by "updatedAt" desc limit $2`,
      [tenantId, limit]
    );
    let sent = 0;
    const failures: string[] = [];
    for (const lead of audience) {
      const text = fillText(String(inputs['text'] ?? ''), {
        lead: { name: lead.contactName.split(' ')[0], fullName: lead.contactName },
        business: tenant ? businessContext(tenant) : {}
      });
      try {
        await sendOutboundMessage({ tenantId, profileId, to: lead.contactPhone, message: text, source: 'WORKFLOW' });
        sent += 1;
      } catch (error) {
        failures.push(`${lead.contactName}: ${errorMessage(error)}`);
      }
    }
    Object.assign(result, { audienceSize: audience.length, sent, failed: failures.length, failures: failures.slice(0, 5) });
    return ['LIVE_ACTIVITIES'];
  },

  notify_owner: async ({ tenantId, inputs }) => {
    const owner = await queryOne<{ ownerProfileId: string }>(`select "ownerProfileId" from "Tenant" where id = $1`, [tenantId]);
    if (!owner) return [];
    const title = String(inputs['title'] ?? 'Task from your AI Assistant');
    const body = typeof inputs['body'] === 'string' ? inputs['body'] : undefined;
    const prompt = typeof inputs['prompt'] === 'string' ? inputs['prompt'] : undefined;
    const { postAssistantCard } = await import('../domain/chat');
    await postAssistantCard(tenantId, owner.ownerProfileId, {
      role: 'assistant',
      text: title,
      intent: 'GENERATIVE_UI',
      uiWidget: {
        type: 'GENERATIVE_UI',
        data: {
          surfaceId: `task-${Date.now()}`,
          title,
          ...(body ? { subtitle: body } : {}),
          blocks: [
            { kind: 'callout', text: body ?? title, tone: 'warning', ...(prompt ? { actionLabel: 'Do it now', actionPrompt: prompt } : {}) }
          ]
        }
      }
    });
    return ['TASKS_HUB'];
  },

  /** Native Gmail send used when the owner approves a gmailSendMessage / send_gmail preview. */
  send_gmail_native: async ({ tenantId, inputs, result }) => {
    const { google } = await import('googleapis');
    const { getAuthenticatedGoogleClient } = await import('../services/googleOAuthService');
    const to = String(inputs['to'] ?? '');
    const subject = String(inputs['subject'] ?? '');
    const body = String(inputs['body'] ?? '');
    const html = inputs['html'] === true || inputs['html'] === 'true';
    if (!to || !subject || !body) {
      throw new Error('to, subject and body are required to send Gmail');
    }
    const auth = await getAuthenticatedGoogleClient(tenantId);
    const gmail = google.gmail({ version: 'v1', auth });
    const profile = await gmail.users.getProfile({ userId: 'me' }).catch(() => null);
    const from = profile?.data.emailAddress ?? null;
    const contentType = html ? 'text/html; charset=UTF-8' : 'text/plain; charset=UTF-8';
    const lines = [
      `To: ${to}`,
      from ? `From: ${from}` : null,
      `Subject: ${subject}`,
      'MIME-Version: 1.0',
      `Content-Type: ${contentType}`,
      '',
      body
    ].filter((line): line is string => line !== null);
    const raw = Buffer.from(lines.join('\r\n'))
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const sent = await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
    result['messageId'] = sent.data.id ?? null;
    result['threadId'] = sent.data.threadId ?? null;
    result['to'] = to;
    result['subject'] = subject;
    return ['TASKS_HUB'];
  }
};

export async function runEffects(names: string[], context: EffectContext): Promise<string[]> {
  const screens = new Set<string>(['LIVE_ACTIVITIES']);
  for (const name of names) {
    const effect = effects[name];
    if (!effect) {
      console.warn(`[effects] registry metadata references unknown effect "${name}"`);
      continue;
    }
    for (const screen of await effect(context)) screens.add(screen);
  }
  return [...screens];
}
