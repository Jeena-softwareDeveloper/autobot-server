import type PgBoss from 'pg-boss';
import type { Prisma, Workflow } from '@prisma/client';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { boss } from '../../config/queue.js';
import { resolveConnectedApps } from './connectedApps.js';
import { istDateAsUtcDate, istParts } from './istTime.js';
import { ensureWorkflowTablesOnce } from './workflow.schema.js';
import {
  WORKFLOW_QUEUE_NAMES,
  asRecord,
  parseWorkflowDefinition,
  type WorkflowDefinition,
  type WorkflowEventFilter,
  type WorkflowEventName,
  type WorkflowEventPayload,
  type WorkflowRunStatus,
  type WorkflowStatus,
  type WorkflowStepJob
} from './workflow.types.js';
import { executeWorkflowNode, loadRunContext, type NodeOutcome } from './workflowNodes.js';

const MAX_NODES_PER_ADVANCE = 25;
const MAX_RUNS_PER_EMIT = 50;
const MAX_OVERDUE_PER_TENANT = 200;
const SCHEDULE_CATCH_UP_HOURS = 3;

function matchesFilter(filter: WorkflowEventFilter | undefined, data: Record<string, unknown>): boolean {
  if (!filter) return true;
  const source = typeof data['source'] === 'string' ? data['source'] : null;
  const status = typeof data['status'] === 'string' ? data['status'] : null;
  const outcome = typeof data['outcome'] === 'string' ? data['outcome'] : null;
  if (filter.sourceIn && (!source || !filter.sourceIn.includes(source))) return false;
  if (filter.sourceNotIn && source && filter.sourceNotIn.includes(source)) return false;
  if (filter.statusIn && (!status || !filter.statusIn.includes(status))) return false;
  if (filter.outcomeIn && (!outcome || !filter.outcomeIn.includes(outcome))) return false;
  return true;
}

function pickStartNodeId(def: WorkflowDefinition): string | null {
  const targets = new Set(def.edges.map((e) => e.to));
  const start = def.nodes.find((n) => !targets.has(n.id)) ?? def.nodes[0];
  return start?.id ?? null;
}

function pickNextNodeId(def: WorkflowDefinition, nodeId: string, branch?: 'true' | 'false'): string | null {
  const outgoing = def.edges.filter((e) => e.from === nodeId);
  if (branch) {
    return (outgoing.find((e) => e.when === branch) ?? outgoing.find((e) => !e.when))?.to ?? null;
  }
  return outgoing.find((e) => !e.when)?.to ?? outgoing[0]?.to ?? null;
}

function stepStatusFor(outcome: NodeOutcome): string {
  switch (outcome.kind) {
    case 'next':
      return outcome.skipped ? 'SKIPPED' : 'SUCCESS';
    case 'wait':
      return 'SUCCESS';
    case 'defer':
      return 'DEFERRED';
    case 'approval':
      return 'WAITING_APPROVAL';
    case 'stop':
      return outcome.status === 'FAILED' ? 'FAILED' : 'STOPPED';
  }
}

type TemplateValue = string | number | boolean;

/** Keeps the parts of a step output later steps can reference as {{steps.<nodeId>.<key>}}. */
function templateValuesFrom(output: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!output) return null;
  const isTemplateValue = (value: unknown): value is TemplateValue =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
  const clip = (value: TemplateValue): TemplateValue => (typeof value === 'string' ? value.slice(0, 2000) : value);
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(output)) {
    if (isTemplateValue(value)) {
      values[key] = clip(value);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      const nested: Record<string, TemplateValue> = {};
      for (const [subKey, subValue] of Object.entries(value as Record<string, unknown>).slice(0, 20)) {
        if (isTemplateValue(subValue)) nested[subKey] = clip(subValue);
      }
      if (Object.keys(nested).length > 0) values[key] = nested;
    }
  }
  return Object.keys(values).length > 0 ? values : null;
}

class WorkflowEngine {
  private async enqueueStep(runId: string, nodeId: string, startAfter?: Date): Promise<string | null> {
    return boss.send(
      WORKFLOW_QUEUE_NAMES.STEP,
      { runId, nodeId } satisfies WorkflowStepJob,
      {
        ...(startAfter ? { startAfter } : {}),
        retryLimit: 2,
        retryDelay: 60,
        expireInMinutes: 15
      }
    );
  }

  /** Entry point for every domain event. Never throws; automation must not break the caller. */
  async emit(
    tenantId: string,
    event: WorkflowEventName,
    payload: WorkflowEventPayload = {}
  ): Promise<{ started: number; cancelled: number }> {
    try {
      await ensureWorkflowTablesOnce();
      const cancelled = await this.cancelWaitingRunsForEvent(tenantId, event, payload);
      const data = payload.data ?? {};

      const workflows = await prisma.workflow.findMany({
        where: { tenantId, status: 'ON' },
        orderBy: { createdAt: 'asc' }
      });

      let started = 0;
      for (const workflow of workflows) {
        if (started >= MAX_RUNS_PER_EMIT) break;
        const def = parseWorkflowDefinition(workflow);
        if (def.trigger.type !== 'event' || def.trigger.event !== event) continue;
        if (!matchesFilter(def.trigger.filter, data)) continue;

        const runId = await this.startRun(workflow, def, event, payload, def.trigger.repeat === true);
        if (runId) started += 1;
      }

      if (started > 0 || cancelled > 0) {
        logger.info({ tenantId, event, started, cancelled }, 'Workflow event routed');
      }
      return { started, cancelled };
    } catch (err) {
      logger.error({ err, tenantId, event }, 'Workflow event routing failed');
      return { started: 0, cancelled: 0 };
    }
  }

  /** True when an ON workflow handles this event, so legacy single-purpose jobs can stand down. */
  async hasActiveTrigger(
    tenantId: string,
    event: WorkflowEventName,
    data: Record<string, unknown> = {}
  ): Promise<boolean> {
    try {
      await ensureWorkflowTablesOnce();
      const workflows = await prisma.workflow.findMany({
        where: { tenantId, status: 'ON' },
        select: { triggerJson: true, nodesJson: true, edgesJson: true }
      });
      return workflows.some((w) => {
        const def = parseWorkflowDefinition(w);
        return def.trigger.type === 'event' && def.trigger.event === event && matchesFilter(def.trigger.filter, data);
      });
    } catch (err) {
      logger.warn({ err, tenantId, event }, 'Workflow trigger lookup failed; keeping legacy automation');
      return false;
    }
  }

  private async startRun(
    workflow: Workflow,
    def: WorkflowDefinition,
    eventName: string,
    payload: WorkflowEventPayload,
    allowRepeat: boolean,
    subjectOverride?: { type: string; id: string }
  ): Promise<string | null> {
    const startNodeId = pickStartNodeId(def);
    if (!startNodeId) return null;

    let leadId = payload.leadId ?? null;
    const invoiceId = payload.invoiceId ?? null;
    if (invoiceId && !leadId) {
      const invoice = await prisma.invoice.findFirst({
        where: { id: invoiceId, tenantId: workflow.tenantId },
        select: { leadId: true }
      });
      leadId = invoice?.leadId ?? null;
    }

    const subject =
      subjectOverride ??
      (invoiceId
        ? { type: 'invoice', id: invoiceId }
        : leadId
          ? { type: 'lead', id: leadId }
          : { type: 'tenant', id: workflow.tenantId });

    if (!allowRepeat) {
      const existing = await prisma.workflowRun.findFirst({
        where: { tenantId: workflow.tenantId, workflowId: workflow.id, subjectId: subject.id },
        select: { id: true }
      });
      if (existing) return null;
    }

    const run = await prisma.workflowRun.create({
      data: {
        tenantId: workflow.tenantId,
        workflowId: workflow.id,
        subjectType: subject.type,
        subjectId: subject.id,
        leadId,
        invoiceId,
        status: 'RUNNING',
        currentNodeId: startNodeId,
        contextJson: { event: eventName, data: payload.data ?? {} } as Prisma.InputJsonValue
      },
      select: { id: true }
    });

    await prisma.workflow.update({
      where: { id: workflow.id },
      data: { runCount: { increment: 1 }, lastRunAt: new Date() }
    });

    await this.enqueueStep(run.id, startNodeId);
    return run.id;
  }

  private async cancelWaitingRunsForEvent(
    tenantId: string,
    event: WorkflowEventName,
    payload: WorkflowEventPayload
  ): Promise<number> {
    const subjectFilter: Prisma.WorkflowRunWhereInput | null = payload.invoiceId
      ? { invoiceId: payload.invoiceId }
      : payload.leadId
        ? { leadId: payload.leadId }
        : null;
    if (!subjectFilter) return 0;

    const runs = await prisma.workflowRun.findMany({
      where: { tenantId, status: 'WAITING', cancelOn: { has: event }, ...subjectFilter },
      select: { id: true }
    });
    let cancelled = 0;
    for (const run of runs) {
      if (await this.finishRun(run.id, 'CANCELLED', `Stopped: ${event}`, ['WAITING'])) {
        cancelled += 1;
      }
    }
    return cancelled;
  }

  private async finishRun(
    runId: string,
    status: Extract<WorkflowRunStatus, 'COMPLETED' | 'CANCELLED' | 'FAILED'>,
    reason: string | null,
    fromStatuses: WorkflowRunStatus[] = ['RUNNING', 'WAITING', 'WAITING_APPROVAL']
  ): Promise<boolean> {
    const run = await prisma.workflowRun.findUnique({ where: { id: runId }, select: { waitJobId: true } });
    const updated = await prisma.workflowRun.updateMany({
      where: { id: runId, status: { in: fromStatuses } },
      data: {
        status,
        error: reason,
        finishedAt: new Date(),
        waitJobId: null,
        waitUntil: null
      }
    });
    if (updated.count === 1 && run?.waitJobId) {
      await boss.cancel(WORKFLOW_QUEUE_NAMES.STEP, run.waitJobId).catch(() => {});
    }
    return updated.count === 1;
  }

  async cancelRun(tenantId: string, runId: string, reason: string): Promise<boolean> {
    const run = await prisma.workflowRun.findFirst({ where: { id: runId, tenantId }, select: { id: true } });
    if (!run) return false;
    return this.finishRun(run.id, 'CANCELLED', reason);
  }

  async processStepJobs(jobs: PgBoss.Job<WorkflowStepJob>[]): Promise<void> {
    await ensureWorkflowTablesOnce();
    for (const job of jobs) {
      await this.advance(job.data.runId, job.data.nodeId);
    }
  }

  /**
   * Runs nodes from `nodeId` until the run waits, needs approval or ends.
   * The claim on (status, currentNodeId) makes stale or duplicate jobs no-ops.
   */
  async advance(runId: string, nodeId: string, options: { approved?: boolean } = {}): Promise<WorkflowRunStatus | null> {
    const claimed = await prisma.workflowRun.updateMany({
      where: {
        id: runId,
        currentNodeId: nodeId,
        status: { in: options.approved ? ['WAITING_APPROVAL'] : ['RUNNING', 'WAITING'] }
      },
      data: { status: 'RUNNING', waitJobId: null, waitUntil: null }
    });
    if (claimed.count !== 1) return null;

    const run = await prisma.workflowRun.findUnique({
      where: { id: runId },
      include: { workflow: true }
    });
    if (!run) return null;

    if (run.workflow.status !== 'ON' && !options.approved) {
      await this.finishRun(run.id, 'CANCELLED', 'WORKFLOW_TURNED_OFF');
      return 'CANCELLED';
    }

    const def = parseWorkflowDefinition(run.workflow);
    let currentId: string | null = nodeId;
    let approved = options.approved === true;

    for (let hops = 0; currentId && hops < MAX_NODES_PER_ADVANCE; hops += 1) {
      const node = def.nodes.find((n) => n.id === currentId);
      if (!node) break;

      const ctx = await loadRunContext(run);
      if (!ctx) {
        await this.finishRun(run.id, 'CANCELLED', 'TENANT_MISSING');
        return 'CANCELLED';
      }

      let outcome: NodeOutcome;
      try {
        outcome = await executeWorkflowNode(node, ctx, { approved });
      } catch (err) {
        outcome = {
          kind: 'stop',
          status: 'FAILED',
          reason: (err instanceof Error ? err.message : 'Step failed').slice(0, 300)
        };
      }
      approved = false;

      await prisma.workflowStepRun.create({
        data: {
          tenantId: run.tenantId,
          runId: run.id,
          nodeId: node.id,
          nodeType: node.type,
          status: stepStatusFor(outcome),
          outputJson: ('output' in outcome && outcome.output
            ? outcome.output
            : outcome.kind === 'defer'
              ? { until: outcome.until.toISOString(), reason: outcome.reason }
              : outcome.kind === 'stop'
                ? { reason: outcome.reason }
                : {}) as Prisma.InputJsonValue,
          error: outcome.kind === 'stop' && outcome.status === 'FAILED' ? outcome.reason : null
        }
      });

      switch (outcome.kind) {
        case 'next': {
          currentId = pickNextNodeId(def, node.id, outcome.branch);
          const stepValues = outcome.skipped ? null : templateValuesFrom(outcome.output);
          if (stepValues) {
            const context = asRecord(run.contextJson);
            run.contextJson = {
              ...context,
              steps: { ...asRecord(context['steps']), [node.id]: stepValues }
            } as Prisma.JsonValue;
          }
          if (currentId || stepValues) {
            await prisma.workflowRun.update({
              where: { id: run.id },
              data: {
                ...(currentId ? { currentNodeId: currentId } : {}),
                ...(stepValues ? { contextJson: run.contextJson as Prisma.InputJsonValue } : {})
              }
            });
          }
          continue;
        }
        case 'wait': {
          const nextId = pickNextNodeId(def, node.id);
          if (!nextId) {
            currentId = null;
            break;
          }
          await prisma.workflowRun.update({
            where: { id: run.id },
            data: {
              status: 'WAITING',
              currentNodeId: nextId,
              waitUntil: outcome.until,
              cancelOn: outcome.cancelOn
            }
          });
          const jobId = await this.enqueueStep(run.id, nextId, outcome.until);
          await prisma.workflowRun.update({ where: { id: run.id }, data: { waitJobId: jobId } });
          return 'WAITING';
        }
        case 'defer': {
          await prisma.workflowRun.update({
            where: { id: run.id },
            data: { status: 'WAITING', currentNodeId: node.id, waitUntil: outcome.until }
          });
          const jobId = await this.enqueueStep(run.id, node.id, outcome.until);
          await prisma.workflowRun.update({ where: { id: run.id }, data: { waitJobId: jobId } });
          return 'WAITING';
        }
        case 'approval': {
          await prisma.workflowRun.update({
            where: { id: run.id },
            data: { status: 'WAITING_APPROVAL', currentNodeId: node.id }
          });
          return 'WAITING_APPROVAL';
        }
        case 'stop': {
          await this.finishRun(run.id, outcome.status, outcome.reason);
          return outcome.status;
        }
      }
      break;
    }

    await this.finishRun(run.id, 'COMPLETED', null);
    return 'COMPLETED';
  }

  /** Called from /jeenu/approve for appKey "jeenu_workflow". */
  async resolveApproval(
    tenantId: string,
    payload: Record<string, unknown>,
    decision: 'APPROVE' | 'REJECT'
  ): Promise<Record<string, unknown>> {
    await ensureWorkflowTablesOnce();
    const runId = String(payload['runId'] ?? '');
    const nodeId = String(payload['nodeId'] ?? '');
    const run = await prisma.workflowRun.findFirst({
      where: { id: runId, tenantId },
      select: { id: true, status: true, currentNodeId: true }
    });
    if (!run || run.status !== 'WAITING_APPROVAL' || run.currentNodeId !== nodeId) {
      throw new Error('This automation step is no longer waiting for approval');
    }

    if (decision === 'REJECT') {
      await prisma.workflowStepRun.create({
        data: { tenantId, runId, nodeId, nodeType: 'approval', status: 'REJECTED', outputJson: {} }
      });
      await this.finishRun(runId, 'CANCELLED', 'OWNER_REJECTED', ['WAITING_APPROVAL']);
      return { summary: 'Automation step skipped', runId, status: 'CANCELLED' };
    }

    const status = await this.advance(runId, nodeId, { approved: true });
    const step = await prisma.workflowStepRun.findFirst({
      where: { runId, nodeId, status: { in: ['SUCCESS', 'SKIPPED', 'FAILED'] } },
      orderBy: { createdAt: 'desc' },
      select: { status: true, outputJson: true, error: true }
    });
    if (step?.status === 'FAILED') {
      throw new Error(step.error ?? 'Automation step failed');
    }
    return {
      summary: `Done: ${String(payload['summary'] ?? 'automation step executed').slice(0, 160)}`,
      runId,
      runStatus: status,
      output: step?.outputJson ?? null
    };
  }

  /** ON when every required app is connected, WAITING_FOR_APP otherwise, OFF when the owner disabled it. */
  async refreshGating(tenantId: string): Promise<{ changed: number; connectedApps: string[] }> {
    await ensureWorkflowTablesOnce();
    const [connected, workflows] = await Promise.all([
      resolveConnectedApps(tenantId),
      prisma.workflow.findMany({
        where: { tenantId },
        select: { id: true, status: true, requiredApps: true, userDisabled: true }
      })
    ]);

    let changed = 0;
    for (const workflow of workflows) {
      const desired: WorkflowStatus = workflow.userDisabled
        ? 'OFF'
        : workflow.requiredApps.every((app) => connected.has(app))
          ? 'ON'
          : 'WAITING_FOR_APP';
      if (desired !== workflow.status) {
        await prisma.workflow.update({ where: { id: workflow.id }, data: { status: desired } });
        changed += 1;
      }
    }
    return { changed, connectedApps: Array.from(connected) };
  }

  /** Every 15 minutes: refresh app gating, fire schedule triggers and detect overdue invoices. */
  async runScheduleSweep(now: Date = new Date(), onlyTenantIds?: string[]): Promise<{
    scheduledRuns: number;
    overdueEvents: number;
  }> {
    await ensureWorkflowTablesOnce();
    const tenantFilter = onlyTenantIds ? { tenantId: { in: onlyTenantIds } } : {};

    const tenantRows = await prisma.workflow.findMany({
      where: tenantFilter,
      distinct: ['tenantId'],
      select: { tenantId: true },
      take: 2000
    });
    for (const row of tenantRows) {
      await this.refreshGating(row.tenantId).catch((err) =>
        logger.warn({ err, tenantId: row.tenantId }, 'Workflow gating refresh failed')
      );
    }

    const ist = istParts(now);
    let scheduledRuns = 0;
    const scheduled = await prisma.workflow.findMany({
      where: { ...tenantFilter, status: 'ON', triggerJson: { path: ['type'], equals: 'schedule' } }
    });
    for (const workflow of scheduled) {
      const def = parseWorkflowDefinition(workflow);
      if (def.trigger.type !== 'schedule') continue;
      const { hourIst, weekdays } = def.trigger;
      if (weekdays?.length && !weekdays.includes(ist.weekday)) continue;
      if (ist.hour < hourIst || ist.hour >= hourIst + SCHEDULE_CATCH_UP_HOURS) continue;
      if (workflow.lastRunAt && istParts(workflow.lastRunAt).dateKey === ist.dateKey) continue;

      const runId = await this.startRun(workflow, def, 'schedule', { data: { date: ist.dateKey } }, false, {
        type: 'schedule',
        id: `${workflow.tenantId}:${ist.dateKey}`
      });
      if (runId) scheduledRuns += 1;
    }

    let overdueEvents = 0;
    const overdueWorkflows = await prisma.workflow.findMany({
      where: { ...tenantFilter, status: 'ON', triggerJson: { path: ['event'], equals: 'invoice.overdue' } },
      distinct: ['tenantId'],
      select: { tenantId: true }
    });
    const today = istDateAsUtcDate(now);
    for (const { tenantId } of overdueWorkflows) {
      const invoices = await prisma.invoice.findMany({
        where: {
          tenantId,
          status: { in: ['SENT', 'OVERDUE', 'PARTIALLY_PAID'] },
          dueDate: { lt: today }
        },
        orderBy: { dueDate: 'asc' },
        take: MAX_OVERDUE_PER_TENANT,
        select: { id: true, leadId: true, dueDate: true }
      });
      for (const invoice of invoices) {
        const daysOverdue = Math.round((today.getTime() - invoice.dueDate.getTime()) / (24 * 60 * 60 * 1000));
        const result = await this.emit(tenantId, 'invoice.overdue', {
          invoiceId: invoice.id,
          leadId: invoice.leadId,
          data: { daysOverdue }
        });
        overdueEvents += result.started;
      }
    }

    return { scheduledRuns, overdueEvents };
  }

  async processScheduleSweepJobs(jobs: PgBoss.Job<Record<string, unknown>>[]): Promise<void> {
    for (const job of jobs) {
      const result = await this.runScheduleSweep();
      logger.info({ jobId: job.id, ...result }, 'Workflow schedule sweep completed');
    }
  }
}

export const workflowEngine = new WorkflowEngine();
