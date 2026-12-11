import { json, query, queryOne } from '../db/pool';
import { AppError, errorMessage } from '../lib/errors';
import { getApp } from '../registry/appRegistry';
import { executeAction } from '../registry/executor';

interface PendingRow {
  id: string;
  appKey: string;
  actionKey: string;
  previewType: string;
  payloadJson: Record<string, unknown>;
  status: string;
  createdAt: Date;
}

const SUMMARY_KEY = '_summaryTitle';

function splitPayload(payload: Record<string, unknown>) {
  const { [SUMMARY_KEY]: summaryTitle, ...inputs } = payload ?? {};
  return { inputs, summaryTitle: typeof summaryTitle === 'string' ? summaryTitle : undefined };
}

async function names(appKey: string, actionKey: string) {
  const app = await getApp(appKey);
  const action = app?.actions.find((a) => a.key === actionKey);
  return {
    displayName: app?.displayName ?? appKey,
    logoUrl: app?.logoUrl ?? null,
    actionName: action?.name ?? actionKey.replace(/[_-]+/g, ' ')
  };
}

export async function createPendingAction(params: {
  tenantId: string;
  profileId: string;
  appKey: string;
  actionKey: string;
  inputs: Record<string, unknown>;
  previewType?: string;
  summaryTitle?: string;
}): Promise<string> {
  const row = await queryOne<{ id: string }>(
    `insert into "PendingAgentAction" ("tenantId", "profileId", "appKey", "actionKey", "previewType", "payloadJson")
     values ($1, $2, $3, $4, $5, $6::jsonb) returning id`,
    [
      params.tenantId,
      params.profileId,
      params.appKey,
      params.actionKey,
      params.previewType ?? 'ACTION_PREVIEW',
      json({ ...params.inputs, ...(params.summaryTitle ? { [SUMMARY_KEY]: params.summaryTitle } : {}) })
    ]
  );
  return row!.id;
}

async function pendingRows(tenantId: string): Promise<PendingRow[]> {
  return query<PendingRow>(
    `select id, "appKey", "actionKey", "previewType", "payloadJson", status, "createdAt" from "PendingAgentAction"
     where "tenantId" = $1 and status = 'PENDING' order by "createdAt" desc limit 50`,
    [tenantId]
  );
}

export async function listPendingActions(tenantId: string) {
  const rows = await pendingRows(tenantId);
  return Promise.all(
    rows.map(async (r) => {
      const n = await names(r.appKey, r.actionKey);
      return {
        id: r.id,
        appKey: r.appKey,
        actionKey: r.actionKey,
        previewType: r.previewType,
        title: splitPayload(r.payloadJson).summaryTitle ?? `${n.displayName} · ${n.actionName}`,
        createdAt: r.createdAt.toISOString()
      };
    })
  );
}

export async function listPendingApprovals(tenantId: string) {
  const rows = await pendingRows(tenantId);
  return Promise.all(
    rows.map(async (r) => {
      const n = await names(r.appKey, r.actionKey);
      const { inputs, summaryTitle } = splitPayload(r.payloadJson);
      return {
        id: r.id,
        appKey: r.appKey,
        displayName: n.displayName,
        logoUrl: n.logoUrl,
        actionKey: r.actionKey,
        actionName: n.actionName,
        ...(summaryTitle ? { summaryTitle } : {}),
        inputs,
        createdAt: r.createdAt.toISOString()
      };
    })
  );
}

async function resumeWorkflowRun(inputs: Record<string, unknown>, approved: boolean) {
  if (typeof inputs['runId'] !== 'string') return;
  const { resumeAfterApproval } = await import('./workflowEngine');
  await resumeAfterApproval(inputs['runId'], approved);
}

export async function resolvePendingAction(tenantId: string, profileId: string, pendingActionId: string, decision: 'APPROVE' | 'REJECT') {
  const claimed = await queryOne<PendingRow>(
    `update "PendingAgentAction" set status = $3
     where id = $1::uuid and "tenantId" = $2 and status = 'PENDING'
     returning id, "appKey", "actionKey", "previewType", "payloadJson", status, "createdAt"`,
    [pendingActionId, tenantId, decision === 'REJECT' ? 'REJECTED' : 'EXECUTING']
  ).catch(() => null);

  if (!claimed) {
    const existing = await queryOne<{ status: string; resultJson: Record<string, unknown> | null }>(
      `select status, "resultJson" from "PendingAgentAction" where id = $1::uuid and "tenantId" = $2`,
      [pendingActionId, tenantId]
    ).catch(() => null);
    if (!existing) throw AppError.notFound('Approval not found', 'PENDING_ACTION_NOT_FOUND');
    if (existing.status === 'EXECUTED') {
      return { executed: true, status: 'EXECUTED' as const, result: existing.resultJson ?? {}, invalidateScreens: [] };
    }
    throw AppError.conflict(`This action is already ${existing.status.toLowerCase()}`, 'PENDING_ACTION_RESOLVED');
  }

  const { inputs } = splitPayload(claimed.payloadJson);
  if (decision === 'REJECT') {
    await query(`update "PendingAgentAction" set "resolvedAt" = now() where id = $1`, [claimed.id]);
    await resumeWorkflowRun(inputs, false);
    return { executed: false, status: 'REJECTED' as const, invalidateScreens: ['TASKS_HUB'] };
  }

  try {
    const outcome = await executeAction({
      tenantId,
      profileId,
      appKey: claimed.appKey,
      actionKey: claimed.actionKey,
      inputs,
      source: 'APPROVAL'
    });
    await query(
      `update "PendingAgentAction" set status = 'EXECUTED', "resultJson" = $2::jsonb, "resolvedAt" = now() where id = $1`,
      [claimed.id, json(outcome.result)]
    );
    await resumeWorkflowRun(inputs, true).catch((e) => console.error('[pending] workflow resume failed', errorMessage(e)));
    return {
      executed: true,
      status: 'EXECUTED' as const,
      result: outcome.result,
      invalidateScreens: [...new Set(['TASKS_HUB', ...outcome.invalidateScreens])]
    };
  } catch (error) {
    // Back to PENDING so the owner can fix the cause (e.g. connect the app) and approve again.
    await query(`update "PendingAgentAction" set status = 'PENDING', "resultJson" = $2::jsonb where id = $1`, [
      claimed.id,
      json({ error: errorMessage(error) })
    ]);
    throw error;
  }
}
