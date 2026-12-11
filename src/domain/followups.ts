import { createHash } from 'node:crypto';
import { query, queryOne } from '../db/pool';
import { AppError } from '../lib/errors';
import { readRegistryJson } from '../registry/registryData';
import { findLeadRow } from './leads';
import { advanceRun, startRun } from './workflowEngine';
import { insertWorkflow, type WorkflowEdge, type WorkflowNode, type WorkflowRow } from './workflows';

export interface FollowUpStep {
  step: string;
  delayMinutes: number;
  channel: 'whatsapp' | 'ai_voice_call';
  purpose?: string;
  text?: string;
  objective?: string;
}
export interface FollowUpSchedule {
  label: string;
  steps: FollowUpStep[];
}

const CLOSED_STATUSES = ['WON', 'CONVERTED', 'LOST'];
const CANCEL_ON = ['deal.won', 'deal.lost'];

export function followUpSchedules(): Record<string, FollowUpSchedule> {
  return readRegistryJson<{ followUpSchedules: Record<string, FollowUpSchedule> }>('templates', 'onboarding.json').followUpSchedules;
}

function delayLabel(minutes: number): string {
  if (minutes <= 0) return 'Now';
  if (minutes < 60) return `After ${minutes} min`;
  if (minutes < 1440) return `After ${Math.round(minutes / 60)} hours`;
  const days = Math.round(minutes / 1440);
  return `Day ${days}`;
}

/** Compiles a schedule into a linear wait → send graph the workflow engine already understands. */
export function compileSchedule(schedule: FollowUpSchedule): { nodes: WorkflowNode[]; edges: WorkflowEdge[]; requiredApps: string[] } {
  const steps = [...schedule.steps].sort((a, b) => a.delayMinutes - b.delayMinutes);
  const nodes: WorkflowNode[] = [];
  let elapsed = 0;
  steps.forEach((step, index) => {
    const gap = step.delayMinutes - elapsed;
    if (gap > 0) {
      nodes.push({ id: `wait${index}`, type: 'wait', label: delayLabel(step.delayMinutes), params: { minutes: gap, cancelOn: CANCEL_ON } });
    }
    elapsed = step.delayMinutes;
    nodes.push(
      step.channel === 'ai_voice_call'
        ? {
            id: `step${index}`,
            type: 'ai_call',
            label: step.step,
            params: { objective: step.objective ?? step.purpose ?? 'Follow up', followUpStep: index, stopIfLeadStatusIn: CLOSED_STATUSES }
          }
        : {
            id: `step${index}`,
            type: 'send_whatsapp',
            label: step.step,
            params: { text: step.text ?? step.purpose ?? '', followUpStep: index, stopIfLeadStatusIn: CLOSED_STATUSES }
          }
    );
  });
  const edges = nodes.slice(1).map((n, i) => ({ from: nodes[i]!.id, to: n.id }));
  return { nodes, edges, requiredApps: [...new Set(steps.map((s) => s.channel))] };
}

async function ensureFollowUpWorkflow(tenantId: string, templateKey: string, schedule: FollowUpSchedule): Promise<WorkflowRow> {
  const compiled = compileSchedule(schedule);
  await insertWorkflow(tenantId, {
    templateKey,
    name: schedule.label,
    description: schedule.steps.map((s) => s.step).join(' → '),
    category: 'SALES',
    trigger: { type: 'manual' },
    ...compiled
  });
  return (await queryOne<WorkflowRow>(`select * from "Workflow" where "tenantId" = $1 and "templateKey" = $2`, [tenantId, templateKey]))!;
}

export async function scheduleFollowUp(params: {
  tenantId: string;
  leadId: string;
  scheduleKey?: string;
  customSchedule?: FollowUpSchedule;
}) {
  const lead = await findLeadRow(params.tenantId, params.leadId);
  if (!lead) throw AppError.notFound('Lead not found', 'LEAD_NOT_FOUND');

  const schedules = followUpSchedules();
  let templateKey: string;
  let schedule: FollowUpSchedule;
  if (params.customSchedule?.steps?.length) {
    schedule = params.customSchedule;
    const digest = createHash('sha1').update(JSON.stringify(schedule.steps)).digest('hex').slice(0, 8);
    templateKey = `followup_custom_${digest}`;
  } else {
    const key = params.scheduleKey && schedules[params.scheduleKey] ? params.scheduleKey : 'default';
    schedule = schedules[key]!;
    templateKey = `followup_${key}`;
  }
  const workflow = await ensureFollowUpWorkflow(params.tenantId, templateKey, schedule);

  const cancelled = await cancelFollowUps(params.tenantId, params.leadId, 'Replaced by a new follow-up plan');
  const runId = await startRun(workflow, { type: 'lead', id: lead.id, leadId: lead.id }, { event: 'followup.scheduled', data: { scheduleKey: templateKey } });
  if (!runId) throw AppError.badRequest('Follow-up schedule has no steps', 'EMPTY_SCHEDULE');

  const now = Date.now();
  const steps = [...schedule.steps].sort((a, b) => a.delayMinutes - b.delayMinutes);
  for (const [index, step] of steps.entries()) {
    await query(
      `insert into "LeadFollowUpJob" ("tenantId", "leadId", "bossJobId", "stepIndex", "delayLabel", "scheduledFor") values ($1, $2, $3, $4, $5, $6)`,
      [params.tenantId, lead.id, runId, index, `${delayLabel(step.delayMinutes)} · ${step.step}`, new Date(now + step.delayMinutes * 60_000)]
    );
  }
  const nextAt = steps.find((s) => s.delayMinutes > 0);
  await query(`update "Lead" set "nextFollowUpAt" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [
    params.tenantId,
    lead.id,
    nextAt ? new Date(now + nextAt.delayMinutes * 60_000) : null
  ]);

  await advanceRun(runId);
  return {
    runId,
    workflowId: workflow.id,
    scheduleKey: templateKey,
    label: schedule.label,
    replacedRuns: cancelled,
    lead: { id: lead.id, name: lead.contactName, phone: lead.contactPhone },
    steps: steps.map((s, i) => ({ index: i, step: s.step, channel: s.channel, at: new Date(now + s.delayMinutes * 60_000).toISOString() }))
  };
}

export async function cancelFollowUps(tenantId: string, leadId: string, reason: string): Promise<number> {
  const runs = await query<{ id: string }>(
    `update "WorkflowRun" r set status = 'CANCELLED', error = $3, "finishedAt" = now(), "updatedAt" = now()
     from "Workflow" w
     where w.id = r."workflowId" and r."tenantId" = $1 and r."leadId" = $2 and w."templateKey" like 'followup\\_%'
       and r.status in ('RUNNING', 'WAITING')
     returning r.id`,
    [tenantId, leadId, reason]
  );
  await query(
    `update "LeadFollowUpJob" set status = 'CANCELLED', "cancelReason" = $3, "resolvedAt" = now()
     where "tenantId" = $1 and "leadId" = $2 and status = 'SCHEDULED'`,
    [tenantId, leadId, reason]
  );
  return runs.length;
}

export async function listFollowUps(tenantId: string, leadId?: string) {
  const rows = await query(
    `select j.*, l."contactName", l."contactPhone", l.status as "leadStatus" from "LeadFollowUpJob" j join "Lead" l on l.id = j."leadId"
     where j."tenantId" = $1 and j.status = 'SCHEDULED' and ($2::uuid is null or j."leadId" = $2::uuid)
     order by j."scheduledFor" asc limit 50`,
    [tenantId, leadId ?? null]
  );
  return rows.map((r) => ({
    id: r.id,
    leadId: r.leadId,
    leadName: r.contactName,
    leadPhone: r.contactPhone,
    leadStatus: r.leadStatus,
    step: r.delayLabel,
    scheduledFor: r.scheduledFor.toISOString()
  }));
}
