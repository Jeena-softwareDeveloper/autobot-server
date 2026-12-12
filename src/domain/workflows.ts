import { json, query, queryOne } from '../db/pool';
import { AppError } from '../lib/errors';
import { istDayStart } from '../lib/ist';
import { listConnections } from '../registry/connections';
import { readRegistryJson } from '../registry/registryData';

export interface WorkflowNode {
  id: string;
  type: string;
  label: string;
  params: Record<string, any>;
}
export interface WorkflowEdge {
  from: string;
  to: string;
  when?: 'true' | 'false';
}
export interface WorkflowTemplate {
  templateKey: string;
  industries: string[];
  name: string;
  description: string;
  category: string;
  trigger: Record<string, any>;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  requiredApps: string[];
}

export interface WorkflowRow {
  id: string;
  tenantId: string;
  templateKey: string;
  name: string;
  description: string;
  category: string;
  status: string;
  triggerJson: Record<string, any>;
  nodesJson: WorkflowNode[];
  edgesJson: WorkflowEdge[];
  requiredApps: string[];
  userDisabled: boolean;
  userEdited: boolean;
  runCount: number;
  lastRunAt: Date | null;
}

let templates: WorkflowTemplate[] | null = null;
export function workflowTemplates(): WorkflowTemplate[] {
  templates ??= readRegistryJson<{ templates: WorkflowTemplate[] }>('templates', 'workflows.json').templates;
  return templates;
}

export async function installWorkflowTemplates(tenantId: string, templatePrefixes: string[]): Promise<number> {
  let created = 0;
  for (const t of workflowTemplates().filter((t) => t.industries.some((i) => templatePrefixes.includes(i)))) {
    created += (await insertWorkflow(tenantId, t)) ? 1 : 0;
  }
  return created;
}

export async function insertWorkflow(tenantId: string, t: Omit<WorkflowTemplate, 'industries'>): Promise<string | null> {
  const row = await queryOne<{ id: string }>(
    `insert into "Workflow" ("tenantId", "templateKey", name, description, category, status, "triggerJson", "nodesJson",
       "edgesJson", "requiredApps", "updatedAt")
     values ($1, $2, $3, $4, $5, 'ON', $6::jsonb, $7::jsonb, $8::jsonb, $9, now())
     on conflict ("tenantId", "templateKey") do nothing returning id`,
    [tenantId, t.templateKey, t.name, t.description, t.category, json(t.trigger), json(t.nodes), json(t.edges), t.requiredApps]
  );
  return row?.id ?? null;
}

/** Apps the tenant can use right now: connected, or managed apps that are ready to auto-activate. */
export async function usableApps(tenantId: string): Promise<Set<string>> {
  const connections = await listConnections(tenantId);
  const usable = new Set([...connections.values()].filter((c) => c.status === 'CONNECTED').map((c) => c.appKey));
  return usable;
}

export function workflowStatus(row: WorkflowRow, usable: Set<string>) {
  const missingApps = row.requiredApps.filter((a) => !usable.has(a));
  const status = row.userDisabled ? 'OFF' : missingApps.length > 0 ? 'WAITING_FOR_APP' : 'ON';
  return { status, missingApps };
}

const EVENT_LABELS: Record<string, string> = {
  'lead.created': 'When a new lead comes in',
  'lead.status_changed': 'When a lead becomes',
  'call.logged': 'After you log a call',
  'deal.won': 'When a deal is won',
  'deal.lost': 'When a deal is lost',
  'invoice.created': 'When an invoice is created',
  'invoice.overdue': 'When an invoice goes overdue',
  'whatsapp.inbound': 'When a customer messages on WhatsApp'
};
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function triggerLabel(trigger: Record<string, any>): string {
  if (trigger['type'] === 'schedule') {
    const hour = Number(trigger['hourIst'] ?? 9);
    const at = `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'} IST`;
    const days = Array.isArray(trigger['weekdays']) ? (trigger['weekdays'] as number[]).map((d) => WEEKDAYS[d]).join(', ') : 'Every day';
    return `${days} at ${at}`;
  }
  if (trigger['type'] === 'manual') return 'When your AI Assistant schedules it for a lead';
  const base = EVENT_LABELS[String(trigger['event'])] ?? String(trigger['event'] ?? 'On event');
  const statuses = trigger['filter']?.['statusIn'] as string[] | undefined;
  const outcomes = trigger['filter']?.['outcomeIn'] as string[] | undefined;
  if (statuses?.length) return `${base} ${statuses.join(' / ')}`;
  if (outcomes?.length) return `${base} (${outcomes.join(', ').toLowerCase().replace(/_/g, ' ')})`;
  return base;
}

function duration(params: Record<string, any>): string {
  const parts: string[] = [];
  if (params['days']) parts.push(`${params['days']} day${params['days'] > 1 ? 's' : ''}`);
  if (params['hours']) parts.push(`${params['hours']} hour${params['hours'] > 1 ? 's' : ''}`);
  if (params['minutes']) parts.push(`${params['minutes']} min`);
  return parts.join(' ') || 'a while';
}

function nodeDetail(node: WorkflowNode): { detail: string; editableText: string | null } {
  const p = node.params ?? {};
  switch (node.type) {
    case 'wait':
      return { detail: `Wait ${duration(p)}`, editableText: null };
    case 'send_whatsapp':
    case 'broadcast_whatsapp':
      return { detail: String(p['text'] ?? ''), editableText: p['text'] ?? null };
    case 'ai_message':
      return { detail: String(p['fallbackText'] ?? p['instruction'] ?? ''), editableText: p['fallbackText'] ?? null };
    case 'create_task':
      return { detail: String(p['title'] ?? 'Task'), editableText: p['title'] ?? null };
    case 'condition':
      return { detail: `If ${p['field']} ${String(p['op']).replace('_', ' ')} ${(p['value'] as string[] | undefined)?.join(', ') ?? ''}`, editableText: null };
    case 'update_lead':
      return { detail: `Mark lead as ${p['status']}`, editableText: null };
    case 'notify_owner':
      return { detail: 'Send you a summary in chat', editableText: null };
    case 'ai_call':
    case 'ai_agent':
      return { detail: String(p['objective'] ?? 'AI follows up by call or WhatsApp'), editableText: null };
    default:
      return { detail: node.label, editableText: null };
  }
}

async function runStats(tenantId: string) {
  const rows = await query<{ workflowId: string; active: number; today: number }>(
    `select "workflowId",
       count(*) filter (where status in ('RUNNING', 'WAITING', 'WAITING_APPROVAL'))::int as active,
       count(*) filter (where "startedAt" >= $2)::int as today
     from "WorkflowRun" where "tenantId" = $1 group by "workflowId"`,
    [tenantId, istDayStart()]
  );
  return new Map(rows.map((r) => [r.workflowId, r]));
}

export async function listWorkflowRows(tenantId: string): Promise<WorkflowRow[]> {
  return query<WorkflowRow>(`select * from "Workflow" where "tenantId" = $1 order by category, name`, [tenantId]);
}

export async function listWorkflows(tenantId: string) {
  const [rows, usable, stats] = await Promise.all([listWorkflowRows(tenantId), usableApps(tenantId), runStats(tenantId)]);
  return rows.map((row) => {
    const { status, missingApps } = workflowStatus(row, usable);
    const s = stats.get(row.id);
    return {
      id: row.id,
      templateKey: row.templateKey,
      name: row.name,
      description: row.description,
      category: row.category,
      status,
      requiredApps: row.requiredApps,
      missingApps,
      triggerLabel: triggerLabel(row.triggerJson),
      steps: row.nodesJson.map((n) => ({ id: n.id, type: n.type, label: n.label, detail: nodeDetail(n).detail })),
      runCount: row.runCount,
      activeRuns: s?.active ?? 0,
      runsToday: s?.today ?? 0,
      lastRunAt: row.lastRunAt?.toISOString() ?? null,
      userEdited: row.userEdited
    };
  });
}

async function findWorkflow(tenantId: string, workflowId: string): Promise<WorkflowRow> {
  const row = await queryOne<WorkflowRow>(`select * from "Workflow" where "tenantId" = $1 and id = $2::uuid`, [tenantId, workflowId]).catch(() => null);
  if (!row) throw AppError.notFound('Workflow not found', 'WORKFLOW_NOT_FOUND');
  return row;
}

export async function getWorkflow(tenantId: string, workflowId: string) {
  const [row, usable] = await Promise.all([findWorkflow(tenantId, workflowId), usableApps(tenantId)]);
  const { status, missingApps } = workflowStatus(row, usable);
  return {
    id: row.id,
    templateKey: row.templateKey,
    name: row.name,
    description: row.description,
    category: row.category,
    status,
    requiredApps: row.requiredApps,
    missingApps,
    triggerLabel: triggerLabel(row.triggerJson),
    nodes: row.nodesJson.map((n) => ({ id: n.id, type: n.type, label: n.label, ...nodeDetail(n) })),
    edges: row.edgesJson,
    runCount: row.runCount,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    userEdited: row.userEdited
  };
}

export async function updateWorkflow(tenantId: string, workflowId: string, payload: { enabled?: boolean; messages?: Record<string, string> }) {
  const row = await findWorkflow(tenantId, workflowId);
  let nodes = row.nodesJson;
  let edited = false;
  if (payload.messages) {
    nodes = nodes.map((n) => {
      const text = payload.messages?.[n.id];
      if (typeof text !== 'string' || !text.trim()) return n;
      edited = true;
      const key = n.type === 'ai_message' ? 'fallbackText' : n.type === 'create_task' ? 'title' : 'text';
      return { ...n, params: { ...n.params, [key]: text.trim() } };
    });
  }
  await query(
    `update "Workflow" set "nodesJson" = $3::jsonb, "userEdited" = "userEdited" or $4,
       "userDisabled" = coalesce($5, "userDisabled"), "updatedAt" = now()
     where "tenantId" = $1 and id = $2`,
    [tenantId, workflowId, json(nodes), edited, payload.enabled === undefined ? null : !payload.enabled]
  );
  if (payload.enabled === false) {
    await query(
      `update "WorkflowRun" set status = 'CANCELLED', error = 'Workflow turned off', "finishedAt" = now(), "updatedAt" = now()
       where "tenantId" = $1 and "workflowId" = $2 and status in ('RUNNING', 'WAITING')`,
      [tenantId, workflowId]
    );
  }
  return getWorkflow(tenantId, workflowId);
}

export async function listRuns(tenantId: string, workflowId: string, limit = 20) {
  const workflow = await findWorkflow(tenantId, workflowId);
  const runs = await query(
    `select r.*, l."contactName", l."contactPhone" from "WorkflowRun" r left join "Lead" l on l.id = r."leadId"
     where r."tenantId" = $1 and r."workflowId" = $2 order by r."startedAt" desc limit $3`,
    [tenantId, workflowId, Math.min(Math.max(limit, 1), 50)]
  );
  const steps = runs.length
    ? await query(
        `select * from "WorkflowStepRun" where "runId" = any($1::uuid[]) order by "createdAt" asc`,
        [runs.map((r) => r.id)]
      )
    : [];
  const labelOf = new Map(workflow.nodesJson.map((n) => [n.id, n.label]));
  return runs.map((r) => ({
    id: r.id,
    status: r.status,
    subjectType: r.subjectType,
    lead: r.leadId ? { id: r.leadId, name: r.contactName, phone: r.contactPhone } : null,
    currentStep: r.currentNodeId ? (labelOf.get(r.currentNodeId) ?? r.currentNodeId) : null,
    waitUntil: r.waitUntil?.toISOString() ?? null,
    error: r.error,
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt?.toISOString() ?? null,
    steps: steps
      .filter((s) => s.runId === r.id)
      .map((s) => ({
        id: s.id,
        nodeId: s.nodeId,
        label: labelOf.get(s.nodeId) ?? s.nodeId,
        type: s.nodeType,
        status: s.status,
        output: s.outputJson,
        error: s.error,
        at: s.createdAt.toISOString()
      }))
  }));
}