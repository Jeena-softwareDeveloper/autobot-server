export const WORKFLOW_EVENTS = [
  'lead.created',
  'lead.status_changed',
  'whatsapp.inbound',
  'call.logged',
  'deal.won',
  'deal.lost',
  'invoice.created',
  'invoice.overdue',
  'invoice.paid'
] as const;

export type WorkflowEventName = (typeof WORKFLOW_EVENTS)[number];

export type WorkflowStatus = 'ON' | 'OFF' | 'WAITING_FOR_APP';

export type WorkflowRunStatus =
  | 'RUNNING'
  | 'WAITING'
  | 'WAITING_APPROVAL'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'FAILED';

export type WorkflowCategory = 'SALES' | 'COLLECTIONS' | 'RETENTION' | 'MARKETING' | 'INSIGHTS';

export interface WorkflowEventFilter {
  sourceIn?: string[];
  sourceNotIn?: string[];
  statusIn?: string[];
  outcomeIn?: string[];
}

export type WorkflowTrigger =
  | {
      type: 'event';
      event: WorkflowEventName;
      filter?: WorkflowEventFilter;
      /** Allow more than one run per subject (e.g. every call log). */
      repeat?: boolean;
    }
  | {
      type: 'schedule';
      hourIst: number;
      /** 0 = Sunday ... 6 = Saturday; omitted means every day. */
      weekdays?: number[];
    };

export type WorkflowNodeType =
  | 'send_whatsapp'
  | 'ai_message'
  | 'wait'
  | 'condition'
  | 'update_lead'
  | 'create_task'
  | 'notify_owner'
  | 'broadcast_whatsapp'
  | 'app_action'
  | 'ai_call'
  | 'ai_agent';

export interface WaitParams {
  minutes?: number;
  hours?: number;
  days?: number;
  /** Context path holding a date, e.g. invoice.dueDate or event.nextFollowUpAt. */
  untilField?: string;
  offsetDays?: number;
  /** IST hour of day used with untilField (default 10). */
  atHourIst?: number;
  cancelOn?: WorkflowEventName[];
}

export interface ConditionParams {
  field: string;
  op: 'in' | 'not_in' | 'eq' | 'neq';
  value: unknown;
}

export interface WorkflowNode {
  id: string;
  type: WorkflowNodeType;
  label?: string;
  params: Record<string, unknown>;
}

export interface WorkflowEdge {
  from: string;
  to: string;
  when?: 'true' | 'false';
}

export interface WorkflowDefinition {
  trigger: WorkflowTrigger;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

export interface WorkflowEventPayload {
  leadId?: string | null;
  invoiceId?: string | null;
  data?: Record<string, unknown>;
}

export type WorkflowStepJob = {
  runId: string;
  nodeId: string;
};

export const WORKFLOW_QUEUE_NAMES = {
  STEP: 'workflows.step',
  SCHEDULE_SWEEP: 'workflows.schedule_sweep'
} as const;

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function parseWorkflowDefinition(row: {
  triggerJson: unknown;
  nodesJson: unknown;
  edgesJson: unknown;
}): WorkflowDefinition {
  return {
    trigger: asRecord(row.triggerJson) as unknown as WorkflowTrigger,
    nodes: Array.isArray(row.nodesJson) ? (row.nodesJson as WorkflowNode[]) : [],
    edges: Array.isArray(row.edgesJson) ? (row.edgesJson as WorkflowEdge[]) : []
  };
}
