import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { errorMessage } from '../../lib/errors';
import { formatIst } from '../../lib/ist';
import { cancelFollowUps, followUpSchedules, listFollowUps, scheduleFollowUp } from '../../domain/followups';
import { listLeads, normalizePhone } from '../../domain/leads';
import { generativeUiWidget } from '../../registry/widgets';
import { chatTurn, emit, type ChatTurn } from './context';

async function resolveLeadId(turn: ChatTurn, ref: { leadId?: string; phone?: string; name?: string }): Promise<string | null> {
  if (ref.leadId && /^[0-9a-f-]{36}$/i.test(ref.leadId)) return ref.leadId;
  const search = ref.phone ? normalizePhone(ref.phone).slice(-10) : ref.name;
  if (!search) return null;
  return (await listLeads(turn.tenantId, { search, limit: 1 })).items[0]?.id ?? null;
}

const stepSchema = z.object({
  step: z.string().describe('Short step name'),
  delayMinutes: z.number().int().min(0).describe('Minutes after scheduling'),
  channel: z.enum(['whatsapp', 'ai_voice_call']),
  text: z.string().optional().describe('WhatsApp text; may use {{lead.name}} and {{business.name}}'),
  objective: z.string().optional().describe('AI call objective')
});

export const scheduleFollowupFlow = createTool({
  id: 'schedule_followup_flow',
  description:
    'Schedule, list or cancel automatic follow-ups for a lead (WhatsApp messages and AI calls over days). ' +
    `Named schedules: ${Object.keys(followUpSchedules()).join(', ')}. ` +
    'Pass customSteps for a bespoke plan. Follow-ups stop automatically when the deal is won or lost and survive daily chat resets.',
  inputSchema: z.object({
    operation: z.enum(['schedule', 'list', 'cancel']),
    leadId: z.string().optional(),
    phone: z.string().optional(),
    name: z.string().optional(),
    scheduleKey: z.string().optional(),
    customLabel: z.string().optional(),
    customSteps: z.array(stepSchema).max(8).optional()
  }),
  execute: async (input, context) => {
    const turn = chatTurn(context);
    try {
      if (input.operation === 'list') {
        const leadId = input.leadId || input.phone || input.name ? await resolveLeadId(turn, input) : undefined;
        const items = await listFollowUps(turn.tenantId, leadId ?? undefined);
        emit(
          turn,
          generativeUiWidget({
            surfaceId: 'followups',
            title: 'Scheduled follow-ups',
            subtitle: `${items.length} upcoming`,
            blocks: items.length
              ? [
                  {
                    kind: 'rows',
                    items: items.slice(0, 10).map((f) => ({
                      id: f.id,
                      icon: 'bell',
                      title: f.leadName,
                      subtitle: `${f.step} · ${formatIst(new Date(f.scheduledFor))}`,
                      badge: f.leadStatus
                    }))
                  }
                ]
              : [{ kind: 'callout', text: 'No follow-ups scheduled.', tone: 'info' }]
          })
        );
        return { count: items.length, followUps: items.slice(0, 20) };
      }

      const leadId = await resolveLeadId(turn, input);
      if (!leadId) return { error: 'Lead not found. Ask for the lead name or phone.' };

      if (input.operation === 'cancel') {
        const cancelled = await cancelFollowUps(turn.tenantId, leadId, 'Cancelled from chat');
        turn.invalidateScreens.add('LEADS');
        return { cancelledRuns: cancelled };
      }

      const result = await scheduleFollowUp({
        tenantId: turn.tenantId,
        leadId,
        ...(input.scheduleKey ? { scheduleKey: input.scheduleKey } : {}),
        ...(input.customSteps?.length ? { customSchedule: { label: input.customLabel ?? 'Custom follow-up', steps: input.customSteps } } : {})
      });
      turn.invalidateScreens.add('LEADS');
      emit(
        turn,
        generativeUiWidget({
          surfaceId: `followup-${result.runId}`,
          title: `${result.label} scheduled`,
          subtitle: `${result.lead.name} · ${result.lead.phone}`,
          blocks: [
            {
              kind: 'rows',
              items: result.steps.map((s) => ({
                id: `${result.runId}-${s.index}`,
                icon: s.channel === 'ai_voice_call' ? 'sparkles' : 'bell',
                title: s.step,
                subtitle: formatIst(new Date(s.at)),
                badge: s.channel === 'ai_voice_call' ? 'AI call' : 'WhatsApp'
              }))
            },
            { kind: 'callout', text: 'Stops automatically if the lead is marked won or lost.', tone: 'info' }
          ]
        })
      );
      return result;
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }
});
