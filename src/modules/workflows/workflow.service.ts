import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import { resolveConnectedApps } from './connectedApps.js';
import { istStartOfDay } from './istTime.js';
import { ensureWorkflowTablesOnce } from './workflow.schema.js';
import {
  asRecord,
  parseWorkflowDefinition,
  type WorkflowEventName,
  type WorkflowNode,
  type WorkflowTrigger
} from './workflow.types.js';
import { workflowEngine } from './workflowEngine.js';
import type { UpdateWorkflowInput } from './workflow.validation.js';

const EVENT_LABELS: Record<WorkflowEventName, string> = {
  'lead.created': 'New lead arrives',
  'lead.status_changed': 'Lead becomes hot',
  'whatsapp.inbound': 'Customer messages on WhatsApp',
  'call.logged': 'You log a call',
  'deal.won': 'Sale closed',
  'deal.lost': 'Deal lost',
  'invoice.created': 'Invoice created',
  'invoice.overdue': 'Invoice overdue',
  'invoice.paid': 'Invoice paid'
};

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ACTIVE_RUN_STATUSES = ['RUNNING', 'WAITING', 'WAITING_APPROVAL'];
const EDITABLE_TEXT_NODES = new Set(['send_whatsapp', 'broadcast_whatsapp', 'ai_message']);

function formatHour(hour: number): string {
  const suffix = hour >= 12 ? 'PM' : 'AM';
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${h}:00 ${suffix}`;
}

export function describeTrigger(trigger: WorkflowTrigger): string {
  if (trigger.type === 'schedule') {
    const when = formatHour(trigger.hourIst);
    if (trigger.weekdays?.length) {
      return `Every ${trigger.weekdays.map((d) => WEEKDAYS[d] ?? '').join(', ')} at ${when}`;
    }
    return `Every day at ${when}`;
  }
  return EVENT_LABELS[trigger.event] ?? trigger.event;
}

function describeWait(params: Record<string, unknown>): string {
  if (typeof params['untilField'] === 'string') {
    const offset = Number(params['offsetDays']) || 0;
    if (params['untilField'] === 'invoice.dueDate') {
      return offset === 0 ? 'On the due date' : `${Math.abs(offset)} days ${offset < 0 ? 'before' : 'after'} due date`;
    }
    return 'Until the time you picked';
  }
  const minutes =
    (Number(params['minutes']) || 0) + (Number(params['hours']) || 0) * 60 + (Number(params['days']) || 0) * 1440;
  if (minutes >= 1440 && minutes % 1440 === 0) return `Wait ${minutes / 1440} day${minutes === 1440 ? '' : 's'}`;
  if (minutes >= 60) {
    const hours = Math.round(minutes / 60);
    return hours % 24 === 0 ? `Wait ${hours / 24} days` : `Wait ${hours} hour${hours === 1 ? '' : 's'}`;
  }
  return `Wait ${minutes} min`;
}

function describeNode(node: WorkflowNode): { id: string; type: string; label: string; detail: string; editableText: string | null } {
  const params = asRecord(node.params);
  const text =
    typeof params['text'] === 'string'
      ? params['text']
      : typeof params['fallbackText'] === 'string'
        ? params['fallbackText']
        : null;
  let detail = '';
  switch (node.type) {
    case 'wait':
      detail = describeWait(params);
      break;
    case 'ai_message':
      detail = 'AI writes a personal WhatsApp message';
      break;
    case 'send_whatsapp':
      detail = 'WhatsApp message';
      break;
    case 'broadcast_whatsapp':
      detail = 'Bulk WhatsApp — waits for your approval';
      break;
    case 'condition':
      detail = 'Checks before continuing';
      break;
    case 'update_lead':
      detail = `Moves lead to ${String(params['status'] ?? '')}`;
      break;
    case 'create_task':
      detail = 'Adds a task to your feed';
      break;
    case 'notify_owner':
      detail = params['briefing'] === true ? 'Morning summary in Jeenu chat' : 'Alert in Jeenu chat';
      break;
    case 'app_action':
      detail = `${String(params['appKey'] ?? '')} action`;
      break;
    case 'ai_call':
      detail = params['objective']
        ? `AI voice call · ${String(params['objective']).slice(0, 60)}`
        : 'AI voice call in Tamil / English (9 AM – 8 PM)';
      break;
    case 'ai_agent':
      detail = `AI agent · ${String(params['instructions'] ?? '').slice(0, 70)}`;
      break;
  }
  return {
    id: node.id,
    type: node.type,
    label: node.label ?? node.type,
    detail,
    editableText: EDITABLE_TEXT_NODES.has(node.type) ? text : null
  };
}

class WorkflowService {
  private async findScoped(tenantId: string, workflowId: string) {
    await ensureWorkflowTablesOnce();
    const workflow = await prisma.workflow.findFirst({ where: { id: workflowId, tenantId } });
    if (!workflow) {
      throw AppError.notFound('Workflow not found', 'WORKFLOW_NOT_FOUND');
    }
    return workflow;
  }

  async listWorkflows(tenantId: string) {
    await ensureWorkflowTablesOnce();
    const todayStart = istStartOfDay();
    const [workflows, connected, activeCounts, todayCounts] = await Promise.all([
      prisma.workflow.findMany({ where: { tenantId }, orderBy: [{ category: 'asc' }, { createdAt: 'asc' }] }),
      resolveConnectedApps(tenantId),
      prisma.workflowRun.groupBy({
        by: ['workflowId'],
        where: { tenantId, status: { in: ACTIVE_RUN_STATUSES } },
        _count: { _all: true }
      }),
      prisma.workflowRun.groupBy({
        by: ['workflowId'],
        where: { tenantId, startedAt: { gte: todayStart } },
        _count: { _all: true }
      })
    ]);
    const activeBy = new Map(activeCounts.map((r) => [r.workflowId, r._count._all]));
    const todayBy = new Map(todayCounts.map((r) => [r.workflowId, r._count._all]));

    return {
      items: workflows.map((workflow) => {
        const def = parseWorkflowDefinition(workflow);
        return {
          id: workflow.id,
          templateKey: workflow.templateKey,
          name: workflow.name,
          description: workflow.description,
          category: workflow.category,
          status: workflow.status,
          requiredApps: workflow.requiredApps,
          missingApps: workflow.requiredApps.filter((app) => !connected.has(app)),
          triggerLabel: describeTrigger(def.trigger),
          steps: def.nodes.map((n) => {
            const d = describeNode(n);
            return { id: d.id, type: d.type, label: d.label, detail: d.detail };
          }),
          runCount: workflow.runCount,
          activeRuns: activeBy.get(workflow.id) ?? 0,
          runsToday: todayBy.get(workflow.id) ?? 0,
          lastRunAt: workflow.lastRunAt?.toISOString() ?? null,
          userEdited: workflow.userEdited
        };
      })
    };
  }

  async getWorkflow(tenantId: string, workflowId: string) {
    const workflow = await this.findScoped(tenantId, workflowId);
    const def = parseWorkflowDefinition(workflow);
    const connected = await resolveConnectedApps(tenantId);
    return {
      id: workflow.id,
      templateKey: workflow.templateKey,
      name: workflow.name,
      description: workflow.description,
      category: workflow.category,
      status: workflow.status,
      requiredApps: workflow.requiredApps,
      missingApps: workflow.requiredApps.filter((app) => !connected.has(app)),
      triggerLabel: describeTrigger(def.trigger),
      nodes: def.nodes.map(describeNode),
      edges: def.edges,
      runCount: workflow.runCount,
      lastRunAt: workflow.lastRunAt?.toISOString() ?? null,
      userEdited: workflow.userEdited
    };
  }

  async updateWorkflow(tenantId: string, workflowId: string, input: UpdateWorkflowInput) {
    const workflow = await this.findScoped(tenantId, workflowId);
    const data: Prisma.WorkflowUpdateInput = {};

    if (input.enabled !== undefined) {
      data.userDisabled = !input.enabled;
      if (!input.enabled) data.status = 'OFF';
    }

    if (input.messages && Object.keys(input.messages).length > 0) {
      const def = parseWorkflowDefinition(workflow);
      const nodes = def.nodes.map((node) => {
        const nextText = input.messages?.[node.id];
        if (nextText === undefined || !EDITABLE_TEXT_NODES.has(node.type)) return node;
        const key = node.type === 'ai_message' ? 'fallbackText' : 'text';
        return { ...node, params: { ...asRecord(node.params), [key]: nextText } };
      });
      data.nodesJson = nodes as unknown as Prisma.InputJsonValue;
      data.userEdited = true;
    }

    await prisma.workflow.update({ where: { id: workflow.id }, data });

    if (input.enabled === false) {
      const active = await prisma.workflowRun.findMany({
        where: { tenantId, workflowId: workflow.id, status: { in: ['WAITING', 'WAITING_APPROVAL'] } },
        select: { id: true }
      });
      for (const run of active) {
        await workflowEngine.cancelRun(tenantId, run.id, 'TURNED_OFF_BY_OWNER');
      }
    }
    await workflowEngine.refreshGating(tenantId);
    return this.getWorkflow(tenantId, workflow.id);
  }

  async listRuns(tenantId: string, workflowId: string, limit: number) {
    const workflow = await this.findScoped(tenantId, workflowId);
    const def = parseWorkflowDefinition(workflow);
    const labels = new Map(def.nodes.map((n) => [n.id, n.label ?? n.type]));

    const runs = await prisma.workflowRun.findMany({
      where: { tenantId, workflowId: workflow.id },
      orderBy: { startedAt: 'desc' },
      take: limit,
      include: { steps: { orderBy: { createdAt: 'asc' }, take: 30 } }
    });

    const leadIds = Array.from(new Set(runs.map((r) => r.leadId).filter((id): id is string => Boolean(id))));
    const leads = leadIds.length
      ? await prisma.lead.findMany({
          where: { tenantId, id: { in: leadIds } },
          select: { id: true, contactName: true, contactPhone: true }
        })
      : [];
    const leadById = new Map(leads.map((l) => [l.id, l]));

    return {
      items: runs.map((run) => {
        const lead = run.leadId ? leadById.get(run.leadId) : undefined;
        return {
          id: run.id,
          status: run.status,
          subjectType: run.subjectType,
          lead: lead ? { id: lead.id, name: lead.contactName, phone: lead.contactPhone } : null,
          currentStep: run.currentNodeId ? labels.get(run.currentNodeId) ?? run.currentNodeId : null,
          waitUntil: run.waitUntil?.toISOString() ?? null,
          error: run.error,
          startedAt: run.startedAt.toISOString(),
          finishedAt: run.finishedAt?.toISOString() ?? null,
          steps: run.steps.map((step) => ({
            id: step.id,
            nodeId: step.nodeId,
            label: labels.get(step.nodeId) ?? step.nodeId,
            type: step.nodeType,
            status: step.status,
            output: step.outputJson,
            error: step.error,
            at: step.createdAt.toISOString()
          }))
        };
      })
    };
  }
}

export const workflowService = new WorkflowService();
