import { workflowEngine } from './workflowEngine.js';

const WON_STATUSES = new Set(['WON', 'CONVERTED']);

/** lead.status_changed plus deal.won / deal.lost when the stage actually moves. */
export async function emitLeadStatusEvents(
  tenantId: string,
  leadId: string,
  previousStatus: string | null,
  nextStatus: string | null | undefined,
  data: Record<string, unknown> = {}
): Promise<void> {
  if (!nextStatus || previousStatus === nextStatus) return;

  await workflowEngine.emit(tenantId, 'lead.status_changed', {
    leadId,
    data: { ...data, status: nextStatus, previousStatus }
  });

  if (WON_STATUSES.has(nextStatus) && !(previousStatus && WON_STATUSES.has(previousStatus))) {
    await workflowEngine.emit(tenantId, 'deal.won', { leadId, data: { ...data, status: nextStatus } });
  } else if (nextStatus === 'LOST') {
    await workflowEngine.emit(tenantId, 'deal.lost', { leadId, data: { ...data, status: nextStatus } });
  }
}
