import { json, query, queryOne } from '../db/pool';
import { errorMessage } from '../lib/errors';
import { istDayStart, istHour, istWeekday } from '../lib/ist';
import { generateText } from '../lib/llm';
import { fillText, getPath } from '../lib/template';
import { capability, runCapability, sendOutboundMessage } from '../registry/channels';
import { executeAction } from '../registry/executor';
import { postAssistantCard } from './chat';
import { leadRepliedSince } from './conversations';
import { onDomainEvent, type DomainEvent } from './events';
import { findLeadRow, updateLead, type LeadStatus } from './leads';
import { businessContext, getTenant } from './tenants';
import { listWorkflowRows, usableApps, workflowStatus, type WorkflowNode, type WorkflowRow } from './workflows';

interface RunRow {
  id: string;
  tenantId: string;
  workflowId: string;
  subjectType: string;
  subjectId: string;
  leadId: string | null;
  status: string;
  currentNodeId: string | null;
  contextJson: { event?: string; data?: Record<string, unknown>; [k: string]: unknown };
  startedAt: Date;
}

type NodeOutcome =
  | { kind: 'next'; output?: unknown; branch?: 'true' | 'false' }
  | { kind: 'wait'; until: Date; cancelOn: string[] }
  | { kind: 'stop'; status: 'COMPLETED' | 'CANCELLED'; reason: string }
  | { kind: 'approval'; output?: unknown };

interface NodeContext {
  run: RunRow;
  workflow: WorkflowRow;
  ownerProfileId: string;
  vars: Record<string, any>;
}

function nextNodeId(workflow: WorkflowRow, nodeId: string, branch?: 'true' | 'false'): string | null {
  const edges = workflow.edgesJson.filter((e) => e.from === nodeId);
  const edge = branch ? edges.find((e) => e.when === branch) : edges.find((e) => !e.when) ?? edges[0];
  return edge?.to ?? null;
}

function firstNodeId(workflow: WorkflowRow): string | null {
  const targets = new Set(workflow.edgesJson.map((e) => e.to));
  return workflow.nodesJson.find((n) => !targets.has(n.id))?.id ?? workflow.nodesJson[0]?.id ?? null;
}

async function buildVars(run: RunRow, tenantId: string) {
  const tenant = await getTenant(tenantId);
  const lead = run.leadId ? await findLeadRow(tenantId, run.leadId) : null;
  return {
    business: tenant ? businessContext(tenant) : {},
    lead: lead
      ? {
          id: lead.id,
          name: String(lead.contactName).split(' ')[0],
          fullName: lead.contactName,
          phone: lead.contactPhone,
          status: lead.status,
          city: lead.city
        }
      : null,
    event: { type: run.contextJson.event, ...(run.contextJson.data ?? {}) },
    invoice: run.contextJson['invoice'] ?? null
  };
}

function guardStop(node: WorkflowNode, vars: Record<string, any>): string | null {
  const stopIn = (node.params['stopIfLeadStatusIn'] ?? node.params['guards']?.['stopIfLeadStatusIn']) as string[] | undefined;
  if (stopIn && vars['lead'] && stopIn.includes(vars['lead'].status)) return `Lead is ${vars['lead'].status}`;
  return null;
}

async function sendWhatsApp(ctx: NodeContext, text: string) {
  const lead = ctx.vars['lead'];
  if (!lead?.phone) throw new Error('This step needs a lead with a phone number');
  return sendOutboundMessage({ tenantId: ctx.run.tenantId, profileId: ctx.ownerProfileId, to: lead.phone, message: text, source: 'WORKFLOW' });
}

function waitMinutes(params: Record<string, any>): number {
  return Number(params['days'] ?? 0) * 1440 + Number(params['hours'] ?? 0) * 60 + Number(params['minutes'] ?? 0);
}

const nodeHandlers: Record<string, (node: WorkflowNode, ctx: NodeContext) => Promise<NodeOutcome>> = {
  wait: async (node, ctx) => {
    const untilField = node.params['untilField'] as string | undefined;
    const fromField = untilField ? getPath(ctx.vars, untilField) : null;
    const until = typeof fromField === 'string' && !Number.isNaN(Date.parse(fromField))
      ? new Date(fromField)
      : new Date(Date.now() + Math.max(waitMinutes(node.params), 1) * 60_000);
    return { kind: 'wait', until, cancelOn: (node.params['cancelOn'] as string[]) ?? [] };
  },

  condition: async (node, ctx) => {
    const value = getPath(ctx.vars, String(node.params['field']));
    const list = (node.params['value'] as unknown[]) ?? [];
    const op = String(node.params['op']);
    const result = op === 'in' ? list.includes(value) : op === 'not_in' ? !list.includes(value) : op === 'eq' ? value === node.params['value'] : Boolean(value);
    return { kind: 'next', branch: result ? 'true' : 'false', output: { value, result } };
  },

  send_whatsapp: async (node, ctx) => {
    const stop = guardStop(node, ctx.vars);
    if (stop) return { kind: 'stop', status: 'CANCELLED', reason: stop };
    const out = await sendWhatsApp(ctx, fillText(String(node.params['text'] ?? ''), ctx.vars));
    return { kind: 'next', output: out.result };
  },

  ai_message: async (node, ctx) => {
    const stop = guardStop(node, ctx.vars);
    if (stop) return { kind: 'stop', status: 'CANCELLED', reason: stop };
    if (node.params['stopIfReplied'] && ctx.run.leadId && (await leadRepliedSince(ctx.run.leadId, ctx.run.startedAt))) {
      return { kind: 'stop', status: 'COMPLETED', reason: 'Lead replied' };
    }
    const fallback = fillText(String(node.params['fallbackText'] ?? ''), ctx.vars);
    const instruction = fillText(String(node.params['instruction'] ?? ''), ctx.vars);
    const generated = instruction
      ? await generateText(
          `You are ${ctx.vars['business']?.assistantName ?? 'the AI Assistant'}. You write one short WhatsApp message (max 2 sentences) for ${ctx.vars['business']?.name ?? 'a local business'} in India. If you introduce yourself, use that name. No emojis overload, no promises of discounts.`,
          instruction
        )
      : null;
    const out = await sendWhatsApp(ctx, generated ?? fallback);
    return { kind: 'next', output: { ...out.result, text: generated ?? fallback } };
  },

  update_lead: async (node, ctx) => {
    const lead = ctx.vars['lead'];
    const onlyFrom = node.params['onlyFrom'] as string[] | undefined;
    if (!lead || (onlyFrom && !onlyFrom.includes(lead.status))) return { kind: 'next', output: { skipped: true } };
    await updateLead(ctx.run.tenantId, lead.id, { status: node.params['status'] as LeadStatus }, 'WORKFLOW');
    return { kind: 'next', output: { status: node.params['status'] } };
  },

  create_task: async (node, ctx) => {
    const out = await runCapability('notify_owner', {
      tenantId: ctx.run.tenantId,
      profileId: ctx.ownerProfileId,
      inputs: {
        title: fillText(String(node.params['title'] ?? 'Task'), ctx.vars),
        ...(node.params['body'] ? { body: fillText(String(node.params['body']), ctx.vars) } : {}),
        ...(ctx.vars['lead'] ? { prompt: `Show lead ${ctx.vars['lead'].fullName} and help me call them` } : {})
      },
      source: 'WORKFLOW'
    });
    return { kind: 'next', output: out.result };
  },

  notify_owner: async (_node, ctx) => {
    const tenantId = ctx.run.tenantId;
    const since = istDayStart();
    const [stats] = await query<{ leads: number; hot: number; pending: number; followups: number; calls: number }>(
      `select
         (select count(*)::int from "Lead" where "tenantId" = $1 and "createdAt" >= $2) as leads,
         (select count(*)::int from "Lead" where "tenantId" = $1 and status in ('HOT', 'QUALIFIED')) as hot,
         (select count(*)::int from "PendingAgentAction" where "tenantId" = $1 and status = 'PENDING') as pending,
         (select count(*)::int from "LeadFollowUpJob" where "tenantId" = $1 and status = 'SCHEDULED' and "scheduledFor" < $2 + interval '1 day') as followups,
         (select count(*)::int from "AiVoiceCall" where "tenantId" = $1 and "createdAt" >= $2 - interval '1 day') as calls`,
      [tenantId, since]
    );
    await postAssistantCard(tenantId, ctx.ownerProfileId, {
      role: 'assistant',
      text: 'Good morning! Here is your business briefing.',
      intent: 'GENERATIVE_UI',
      uiWidget: {
        type: 'GENERATIVE_UI',
        data: {
          surfaceId: `briefing-${since.toISOString().slice(0, 10)}`,
          title: 'Morning briefing',
          blocks: [
            {
              kind: 'metrics',
              items: [
                { label: 'New leads today', value: String(stats?.leads ?? 0) },
                { label: 'Hot leads', value: String(stats?.hot ?? 0), tone: (stats?.hot ?? 0) > 0 ? 'success' : 'default' },
                { label: 'Approvals waiting', value: String(stats?.pending ?? 0), tone: (stats?.pending ?? 0) > 0 ? 'warning' : 'default' },
                { label: 'Follow-ups due', value: String(stats?.followups ?? 0) }
              ]
            },
            {
              kind: 'actions',
              buttons: [
                { label: 'Show hot leads', prompt: 'Show my hot leads', primary: true },
                { label: 'Pending approvals', prompt: 'Show my pending approvals' }
              ]
            }
          ]
        }
      }
    });
    return { kind: 'next', output: stats };
  },

  broadcast_whatsapp: async (node, ctx) => {
    const { createPendingAction } = await import('./pending');
    const target = capability('broadcast_whatsapp');
    const id = await createPendingAction({
      tenantId: ctx.run.tenantId,
      profileId: ctx.ownerProfileId,
      appKey: target.app.appKey,
      actionKey: target.action.key,
      inputs: { text: node.params['text'], audience: node.params['audience'] ?? 'recent_customers', limit: node.params['limit'] ?? 50, runId: ctx.run.id, nodeId: node.id },
      previewType: 'WORKFLOW_APPROVAL',
      summaryTitle: `${ctx.workflow.name}: approve WhatsApp broadcast`
    });
    return { kind: 'approval', output: { pendingActionId: id } };
  },

  ai_call: async (node, ctx) => {
    const stop = guardStop(node, ctx.vars);
    if (stop) return { kind: 'stop', status: 'CANCELLED', reason: stop };
    if (!ctx.run.leadId) throw new Error('AI call needs a lead');
    const out = await runCapability('record_ai_call', {
      tenantId: ctx.run.tenantId,
      profileId: ctx.ownerProfileId,
      inputs: {
        leadId: ctx.run.leadId,
        objective: fillText(String(node.params['objective'] ?? node.params['instructions'] ?? 'Follow up and qualify'), ctx.vars).slice(0, 400)
      },
      source: 'WORKFLOW'
    });
    return { kind: 'next', output: out.result };
  },

  app_action: async (node, ctx) => {
    const out = await executeAction({
      tenantId: ctx.run.tenantId,
      profileId: ctx.ownerProfileId,
      appKey: String(node.params['appKey']),
      actionKey: String(node.params['actionKey']),
      inputs: JSON.parse(fillText(JSON.stringify(node.params['inputs'] ?? {}), ctx.vars)),
      source: 'WORKFLOW'
    });
    return { kind: 'next', output: out.result };
  }
};
nodeHandlers['ai_agent'] = nodeHandlers['ai_call']!;

async function markFollowUpStep(run: RunRow, node: WorkflowNode, status: 'COMPLETED' | 'FAILED') {
  if (node.params['followUpStep'] === undefined || !run.leadId) return;
  await query(
    `update "LeadFollowUpJob" set status = $3, "resolvedAt" = now()
     where "tenantId" = $1 and "leadId" = $2 and "bossJobId" = $4 and "stepIndex" = $5 and status = 'SCHEDULED'`,
    [run.tenantId, run.leadId, status, run.id, Number(node.params['followUpStep'])]
  );
}

const MAX_NODES_PER_ADVANCE = 25;

export async function advanceRun(runId: string): Promise<void> {
  for (let i = 0; i < MAX_NODES_PER_ADVANCE; i += 1) {
    const run = await queryOne<RunRow>(`select * from "WorkflowRun" where id = $1 and status = 'RUNNING'`, [runId]);
    if (!run) return;
    const workflow = await queryOne<WorkflowRow & { ownerProfileId: string }>(
      `select w.*, t."ownerProfileId" from "Workflow" w join "Tenant" t on t.id = w."tenantId" where w.id = $1`,
      [run.workflowId]
    );
    const node = workflow?.nodesJson.find((n) => n.id === run.currentNodeId);
    if (!workflow || !node) {
      await finishRun(run.id, 'COMPLETED', null);
      return;
    }
    const handler = nodeHandlers[node.type];
    const ctx: NodeContext = { run, workflow, ownerProfileId: workflow.ownerProfileId, vars: await buildVars(run, run.tenantId) };

    let outcome: NodeOutcome;
    try {
      if (!handler) throw new Error(`Unsupported step type "${node.type}"`);
      outcome = await handler(node, ctx);
    } catch (error) {
      await recordStep(run, node, 'FAILED', null, errorMessage(error));
      await markFollowUpStep(run, node, 'FAILED');
      // A failed step (e.g. app disconnected) should not strand the lead mid-sequence.
      const next = nextNodeId(workflow, node.id);
      if (!next) return finishRun(run.id, 'FAILED', errorMessage(error));
      await query(`update "WorkflowRun" set "currentNodeId" = $2, error = $3, "updatedAt" = now() where id = $1`, [run.id, next, errorMessage(error)]);
      continue;
    }

    if (outcome.kind === 'wait') {
      await recordStep(run, node, 'WAITING', { until: outcome.until.toISOString() }, null);
      await query(
        `update "WorkflowRun" set status = 'WAITING', "waitUntil" = $2, "cancelOn" = $3, "currentNodeId" = $4, "updatedAt" = now() where id = $1`,
        [run.id, outcome.until, outcome.cancelOn, nextNodeId(workflow, node.id)]
      );
      return;
    }
    if (outcome.kind === 'stop') {
      await recordStep(run, node, 'SKIPPED', { reason: outcome.reason }, null);
      await query(
        `update "LeadFollowUpJob" set status = 'CANCELLED', "cancelReason" = $2, "resolvedAt" = now() where "bossJobId" = $1 and status = 'SCHEDULED'`,
        [run.id, outcome.reason]
      );
      return finishRun(run.id, outcome.status, outcome.status === 'CANCELLED' ? outcome.reason : null);
    }
    if (outcome.kind === 'approval') {
      await recordStep(run, node, 'WAITING_APPROVAL', outcome.output, null);
      await query(`update "WorkflowRun" set status = 'WAITING_APPROVAL', "currentNodeId" = $2, "updatedAt" = now() where id = $1`, [
        run.id,
        nextNodeId(workflow, node.id)
      ]);
      return;
    }

    await recordStep(run, node, 'COMPLETED', outcome.output ?? null, null);
    await markFollowUpStep(run, node, 'COMPLETED');
    const next = nextNodeId(workflow, node.id, outcome.branch);
    if (!next) return finishRun(run.id, 'COMPLETED', null);
    await query(`update "WorkflowRun" set "currentNodeId" = $2, "updatedAt" = now() where id = $1`, [run.id, next]);
  }
}

async function recordStep(run: RunRow, node: WorkflowNode, status: string, output: unknown, error: string | null) {
  await query(
    `insert into "WorkflowStepRun" ("tenantId", "runId", "nodeId", "nodeType", status, "outputJson", error) values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [run.tenantId, run.id, node.id, node.type, status, output === null || output === undefined ? null : json(output), error]
  );
}

async function finishRun(runId: string, status: 'COMPLETED' | 'CANCELLED' | 'FAILED', error: string | null) {
  await query(
    `update "WorkflowRun" set status = $2, error = $3, "finishedAt" = now(), "waitUntil" = null, "updatedAt" = now() where id = $1`,
    [runId, status, error]
  );
}

export async function startRun(
  workflow: WorkflowRow,
  subject: { type: 'lead' | 'tenant'; id: string; leadId?: string | null },
  context: Record<string, unknown>
): Promise<string | null> {
  const first = firstNodeId(workflow);
  if (!first) return null;
  const row = await queryOne<{ id: string }>(
    `insert into "WorkflowRun" ("tenantId", "workflowId", "subjectType", "subjectId", "leadId", status, "currentNodeId", "contextJson", "updatedAt")
     values ($1, $2, $3, $4, $5, 'RUNNING', $6, $7::jsonb, now()) returning id`,
    [workflow.tenantId, workflow.id, subject.type, subject.id, subject.leadId ?? null, first, json(context)]
  );
  await query(`update "Workflow" set "runCount" = "runCount" + 1, "lastRunAt" = now(), "updatedAt" = now() where id = $1`, [workflow.id]);
  return row!.id;
}

function matchesFilter(trigger: Record<string, any>, event: DomainEvent): boolean {
  const filter = trigger['filter'] ?? {};
  const data = event.data ?? {};
  if (filter['statusIn'] && !filter['statusIn'].includes(data['status'])) return false;
  if (filter['outcomeIn'] && !filter['outcomeIn'].includes(data['outcome'])) return false;
  if (filter['sourceNotIn'] && filter['sourceNotIn'].includes(data['source'])) return false;
  return true;
}

async function onEvent(event: DomainEvent): Promise<void> {
  if (event.leadId) {
    await query(
      `update "WorkflowRun" set status = 'CANCELLED', error = $3, "finishedAt" = now(), "updatedAt" = now()
       where "tenantId" = $1 and "leadId" = $2 and status = 'WAITING' and $4 = any("cancelOn")`,
      [event.tenantId, event.leadId, `Stopped: ${event.type}`, event.type]
    );
  }
  const [rows, usable] = await Promise.all([listWorkflowRows(event.tenantId), usableApps(event.tenantId)]);
  for (const workflow of rows) {
    const trigger = workflow.triggerJson;
    if (trigger['type'] !== 'event' || trigger['event'] !== event.type || !matchesFilter(trigger, event)) continue;
    if (workflowStatus(workflow, usable).status !== 'ON') continue;
    const subjectId = event.leadId ?? event.tenantId;
    if (!trigger['repeat']) {
      const existing = await queryOne(`select 1 from "WorkflowRun" where "workflowId" = $1 and "subjectId" = $2 limit 1`, [workflow.id, subjectId]);
      if (existing) continue;
    }
    const runId = await startRun(workflow, { type: event.leadId ? 'lead' : 'tenant', id: subjectId, leadId: event.leadId }, { event: event.type, data: event.data ?? {} });
    if (runId) await advanceRun(runId);
  }
}

async function runScheduleTriggers(now = new Date()): Promise<void> {
  const hour = istHour(now);
  const weekday = istWeekday(now);
  const rows = await query<WorkflowRow>(
    `select * from "Workflow" where "triggerJson"->>'type' = 'schedule' and ("triggerJson"->>'hourIst')::int = $1
       and "userDisabled" = false and ("lastRunAt" is null or "lastRunAt" < $2)`,
    [hour, istDayStart(now)]
  );
  for (const workflow of rows) {
    const weekdays = workflow.triggerJson['weekdays'] as number[] | undefined;
    if (weekdays && !weekdays.includes(weekday)) continue;
    if (workflowStatus(workflow, await usableApps(workflow.tenantId)).status !== 'ON') continue;
    const runId = await startRun(workflow, { type: 'tenant', id: workflow.tenantId }, { event: 'schedule', data: { hourIst: hour } });
    if (runId) await advanceRun(runId);
  }
}

/** Resumes due waits (and runs orphaned mid-step by a restart), then fires IST schedules. */
export async function tick(): Promise<number> {
  const due = await query<{ id: string }>(
    `update "WorkflowRun" set status = 'RUNNING', "waitUntil" = null, "updatedAt" = now()
     where id in (
       select id from "WorkflowRun"
       where (status = 'WAITING' and "waitUntil" <= now())
          or (status = 'RUNNING' and "updatedAt" < now() - interval '10 minutes')
       order by "waitUntil" nulls first limit 25
       for update skip locked)
     returning id`
  );
  for (const run of due) await advanceRun(run.id).catch((e) => console.error('[workflows] run failed', run.id, errorMessage(e)));
  await runScheduleTriggers().catch((e) => console.error('[workflows] schedule triggers failed', errorMessage(e)));
  return due.length;
}

export async function resumeAfterApproval(runId: string, approved: boolean): Promise<void> {
  if (!approved) {
    await query(
      `update "WorkflowRun" set status = 'CANCELLED', error = 'Owner rejected the step', "finishedAt" = now(), "updatedAt" = now()
       where id = $1::uuid and status = 'WAITING_APPROVAL'`,
      [runId]
    );
    return;
  }
  const resumed = await queryOne<{ id: string; currentNodeId: string | null }>(
    `update "WorkflowRun" set status = 'RUNNING', "updatedAt" = now() where id = $1::uuid and status = 'WAITING_APPROVAL' returning id, "currentNodeId"`,
    [runId]
  );
  if (!resumed) return;
  if (!resumed.currentNodeId) return finishRun(resumed.id, 'COMPLETED', null);
  await advanceRun(resumed.id);
}

let started = false;
export function startWorkflowEngine(intervalMs = 60_000): void {
  if (started) return;
  started = true;
  onDomainEvent(onEvent);
  const timer = setInterval(() => void tick().catch((e) => console.error('[workflows] tick failed', errorMessage(e))), intervalMs);
  timer.unref?.();
}

export function registerWorkflowEventListener(): void {
  if (started) return;
  started = true;
  onDomainEvent(onEvent);
}
