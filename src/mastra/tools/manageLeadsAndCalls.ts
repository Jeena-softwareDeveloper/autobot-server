import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { errorMessage } from '../../lib/errors';
import { getLead, listLeads, logLeadActivity, LEAD_STATUSES, normalizePhone, updateLead, upsertLead, type SerializedLead } from '../../domain/leads';
import { query } from '../../db/pool';
import { capability } from '../../registry/channels';
import { prepareAppAction } from '../../registry/chatActions';
import { generativeUiWidget } from '../../registry/widgets';
import { chatTurn, emit, type ChatTurn } from './context';

const HOT = ['HOT', 'QUALIFIED'];

function leadRows(leads: SerializedLead[]) {
  return leads.slice(0, 10).map((l) => ({
    id: l.id,
    icon: 'users' as const,
    title: l.contactName,
    subtitle: [l.contactPhone, l.city, l.source.label].filter(Boolean).join(' · '),
    badge: l.status,
    tone: HOT.includes(l.status) ? ('success' as const) : l.status === 'LOST' ? ('warning' as const) : ('default' as const),
    actionLabel: 'AI call',
    actionPrompt: `AI call lead ${l.contactName} (${l.id})`
  }));
}

async function findLead(turn: ChatTurn, ref: { leadId?: string; phone?: string; name?: string }): Promise<SerializedLead | null> {
  if (ref.leadId && /^[0-9a-f-]{36}$/i.test(ref.leadId)) {
    return getLead(turn.tenantId, ref.leadId).catch(() => null);
  }
  const search = ref.phone ? normalizePhone(ref.phone).slice(-10) : ref.name;
  if (!search) return null;
  const { items } = await listLeads(turn.tenantId, { search, limit: 2 });
  return items[0] ?? null;
}

export const manageLeadsAndCalls = createTool({
  id: 'manage_leads_and_calls',
  description:
    'Work with the lead pipeline and AI voice calls. Operations: ' +
    '"list" (filter by status or search), "get" (one lead with activity), "create" (add a lead), ' +
    '"update_status", "log_call" (owner logged a call outcome), "ai_call" (queue an AI voice call — owner approves first), ' +
    '"pipeline" (counts by status). Identify a lead by leadId, phone, or name.',
  inputSchema: z.object({
    operation: z.enum(['list', 'get', 'create', 'update_status', 'log_call', 'ai_call', 'pipeline']),
    leadId: z.string().optional(),
    phone: z.string().optional(),
    name: z.string().optional(),
    status: z.enum(LEAD_STATUSES).optional().describe('Filter for list, or new status for update_status'),
    statuses: z.array(z.enum(LEAD_STATUSES)).optional().describe('Multiple statuses for list, e.g. ["HOT","QUALIFIED"]'),
    search: z.string().optional(),
    city: z.string().optional(),
    notes: z.string().optional(),
    outcome: z.enum(['ANSWERED_INTERESTED', 'CALL_BACK_LATER', 'NO_ANSWER', 'CLOSED_WON', 'CLOSED_LOST']).optional(),
    objective: z.string().optional().describe('What the AI call should achieve'),
    languageCode: z.string().optional()
  }),
  execute: async (input, context) => {
    const turn = chatTurn(context);
    try {
      switch (input.operation) {
        case 'pipeline': {
          const rows = await query<{ status: string; n: number }>(
            `select status::text, count(*)::int as n from "Lead" where "tenantId" = $1 group by status order by n desc`,
            [turn.tenantId]
          );
          emit(
            turn,
            generativeUiWidget({
              surfaceId: 'lead-pipeline',
              title: 'Lead pipeline',
              blocks: [
                { kind: 'bars', items: rows.map((r) => ({ label: r.status, value: r.n, displayValue: String(r.n) })) },
                { kind: 'actions', buttons: [{ label: 'Show hot leads', prompt: 'Show my hot leads', primary: true }] }
              ]
            })
          );
          return { pipeline: rows };
        }
        case 'list': {
          const statuses = input.statuses ?? (input.status ? [input.status] : []);
          const results = statuses.length
            ? (await Promise.all(statuses.map((s) => listLeads(turn.tenantId, { status: s, limit: 10, ...(input.search ? { search: input.search } : {}) })))).flatMap((r) => r.items)
            : (await listLeads(turn.tenantId, { limit: 10, ...(input.search ? { search: input.search } : {}) })).items;
          const title = statuses.length ? `${statuses.join(' / ')} leads` : input.search ? `Leads matching "${input.search}"` : 'Latest leads';
          emit(
            turn,
            generativeUiWidget({
              surfaceId: `leads-${statuses.join('-') || 'latest'}`,
              title,
              subtitle: `${results.length} found`,
              blocks: results.length
                ? [{ kind: 'rows', items: leadRows(results) }]
                : [{ kind: 'callout', text: 'No leads here yet. Run a Meta ad or share your WhatsApp link to get enquiries.', tone: 'info', actionLabel: 'Run an ad', actionPrompt: 'Create a Meta ad for my business' }]
            })
          );
          return { count: results.length, leads: results.map((l) => ({ id: l.id, name: l.contactName, phone: l.contactPhone, status: l.status, city: l.city })) };
        }
        case 'get': {
          const lead = await findLead(turn, input);
          if (!lead) return { found: false };
          return { found: true, lead };
        }
        case 'create': {
          if (!input.phone) return { error: 'A phone number is needed to add a lead.' };
          const { lead, isNew } = await upsertLead(turn.tenantId, turn.profileId, {
            contactName: input.name ?? 'Unknown',
            contactPhone: input.phone,
            city: input.city ?? null,
            notes: input.notes ?? null,
            sourceCode: 'manual'
          });
          turn.invalidateScreens.add('LEADS');
          emit(turn, generativeUiWidget({ surfaceId: `lead-${lead.id}`, title: isNew ? 'Lead added' : 'Lead already exists', blocks: [{ kind: 'rows', items: leadRows([lead]) }] }));
          return { isNew, lead: { id: lead.id, name: lead.contactName, phone: lead.contactPhone, status: lead.status } };
        }
        case 'update_status': {
          const lead = await findLead(turn, input);
          if (!lead || !input.status) return { error: lead ? 'Which status?' : 'Lead not found' };
          const updated = await updateLead(turn.tenantId, lead.id, { status: input.status });
          turn.invalidateScreens.add('LEADS');
          return { lead: { id: updated.id, name: updated.contactName, status: updated.status } };
        }
        case 'log_call': {
          const lead = await findLead(turn, input);
          if (!lead || !input.outcome) return { error: lead ? 'What was the call outcome?' : 'Lead not found' };
          const updated = await logLeadActivity(turn.tenantId, lead.id, turn.profileId, { outcome: input.outcome, ...(input.notes ? { notes: input.notes } : {}) });
          turn.invalidateScreens.add('LEADS');
          return { lead: { id: updated.id, name: updated.contactName, status: updated.status } };
        }
        case 'ai_call': {
          const lead = await findLead(turn, input);
          if (!lead) return { error: 'Lead not found. Ask for the name or phone number.' };
          const voice = capability('record_ai_call');
          const outcome = await prepareAppAction({
            tenantId: turn.tenantId,
            profileId: turn.profileId,
            appKey: voice.app.appKey,
            actionKey: voice.action.key,
            inputs: { leadId: lead.id, ...(input.objective ? { objective: input.objective } : {}), ...(input.languageCode ? { languageCode: input.languageCode } : {}) },
            summaryTitle: `AI call ${lead.contactName} (${lead.contactPhone})`,
            goal: `AI call ${lead.contactName}`
          });
          if ('widget' in outcome) emit(turn, outcome.widget, outcome.status === 'PENDING_APPROVAL' ? ['TASKS_HUB'] : []);
          return { status: outcome.status, message: outcome.message };
        }
      }
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }
});
