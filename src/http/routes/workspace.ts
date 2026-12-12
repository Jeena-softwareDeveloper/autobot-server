import { Hono } from 'hono';
import { AppError } from '../../lib/errors';
import { appendMessages, clearChat, deleteSession, ensureActiveSession, getHistory } from '../../domain/chat';
import { listFollowUps, scheduleFollowUp } from '../../domain/followups';
import {
  deleteMemory,
  getAutopilotEnabled,
  getBotConfig,
  getDashboardSummary,
  getLiveActivities,
  getQuickActions,
  getTasksHub,
  getUpiConfig,
  listMemories,
  toggleAutomationRule,
  updateBotConfig,
  updateUpiConfig
} from '../../domain/insights';
import { getLead, LEAD_STATUSES, listAiCalls, listLeads, logLeadActivity, updateLead, upsertLead, type LeadStatus } from '../../domain/leads';
import { acknowledgeBlueprint, autoSetupTenant, getBlueprint, getPlaybook } from '../../domain/onboarding';
import { resolvePendingAction } from '../../domain/pending';
import { getWorkflow, listRuns, listWorkflows, updateWorkflow } from '../../domain/workflows';
import { handleChat, handleChatStreamResponse } from '../../mastra/chatEngine';
import { appStatus, managedMode } from '../../registry/appRegistry';
import { capability } from '../../registry/channels';
import { getConnection } from '../../registry/connections';
import { executeAction } from '../../registry/executor';
import { autoCreateApp } from '../../registry/integrationService';
import { body, ok, type AppEnv } from '../core';

function languageStyle(code: string): 'TAMIL' | 'TANGLISH' | 'ENGLISH' {
  if (/^ta-en/i.test(code)) return 'TANGLISH';
  return /^ta/i.test(code) ? 'TAMIL' : 'ENGLISH';
}

export const workspaceRoutes = new Hono<AppEnv>()
  // ---- dashboard & settings ----
  .get('/tenants/dashboard-summary', async (c) => ok(c, await getDashboardSummary(c.get('tenantId'))))
  .get('/tenants/bot-config', async (c) => ok(c, await getBotConfig(c.get('tenantId'))))
  .patch('/tenants/bot-config', async (c) => ok(c, await updateBotConfig(c.get('tenantId'), c.get('profileId'), await body(c))))
  .get('/tenants/upi-config', async (c) => ok(c, await getUpiConfig(c.get('tenantId'))))
  .patch('/tenants/upi-config', async (c) => ok(c, await updateUpiConfig(c.get('tenantId'), await body(c))))
  .get('/activities/live', async (c) => {
    const type = c.req.query('type');
    return ok(c, await getLiveActivities(c.get('tenantId'), type === 'leads' || type === 'dues' ? type : 'all'));
  })
  .get('/autopilot/settings', async (c) => ok(c, await getAutopilotEnabled(c.get('tenantId'))))
  .patch('/autopilot/settings', async (c) => {
    const b = await body<{ autopilotEnabled?: boolean }>(c);
    await updateBotConfig(c.get('tenantId'), c.get('profileId'), { autopilotEnabled: b.autopilotEnabled !== false });
    return ok(c, await getAutopilotEnabled(c.get('tenantId')));
  })
  .get('/autopilot/feed', (c) => ok(c, { items: [] }))
  .patch('/automations/:ruleId/toggle', async (c) => {
    const b = await body<{ isActive?: boolean }>(c);
    return ok(c, await toggleAutomationRule(c.get('tenantId'), c.req.param('ruleId'), b.isActive !== false));
  })

  // ---- leads ----
  .get('/leads', async (c) => {
    const q = c.req.query();
    return ok(
      c,
      await listLeads(c.get('tenantId'), {
        ...(q['cursor'] ? { cursor: q['cursor'] } : {}),
        ...(q['limit'] ? { limit: Number(q['limit']) } : {}),
        ...(q['status'] && LEAD_STATUSES.includes(q['status'] as LeadStatus) ? { status: q['status'] } : {}),
        ...(q['sourceCode'] ? { sourceCode: q['sourceCode'] } : {}),
        ...(q['search'] ? { search: q['search'] } : {})
      })
    );
  })
  .post('/leads', async (c) => {
    const b = await body<{ contactName?: string; contactPhone?: string; companyName?: string; city?: string; assignedProfileId?: string }>(c);
    if (!b.contactPhone) throw AppError.badRequest('Phone number is required', 'PHONE_REQUIRED');
    const { lead } = await upsertLead(c.get('tenantId'), c.get('profileId'), {
      contactName: b.contactName ?? 'Unknown',
      contactPhone: b.contactPhone,
      companyName: b.companyName ?? null,
      city: b.city ?? null,
      assignedProfileId: b.assignedProfileId ?? null,
      sourceCode: 'manual'
    });
    return ok(c, lead, 201);
  })
  .post('/leads/capture', async (c) => {
    const b = await body<{ phone?: string; name?: string; notes?: string; companyName?: string; city?: string; source?: string }>(c);
    if (!b.phone) throw AppError.badRequest('Phone number is required', 'PHONE_REQUIRED');
    const { lead, isNew } = await upsertLead(c.get('tenantId'), c.get('profileId'), {
      contactName: b.name ?? 'Unknown',
      contactPhone: b.phone,
      companyName: b.companyName ?? null,
      city: b.city ?? null,
      notes: b.notes ?? null,
      sourceCode: b.source || 'manual'
    });
    const wa = await getConnection(c.get('tenantId'), 'whatsapp');
    const whatsappConnected = wa?.status === 'CONNECTED';
    return ok(c, {
      lead,
      isNew,
      outreachQueued: isNew && whatsappConnected,
      outreachDelaySeconds: isNew && whatsappConnected ? 0 : null,
      whatsappConnected,
      skillEnabled: whatsappConnected && wa?.metadata['skillEnabled'] !== false
    });
  })
  .post('/leads/outreach', async (c) => {
    const b = await body<{ leadIds?: string[] }>(c);
    let queuedCount = 0;
    for (const leadId of (b.leadIds ?? []).slice(0, 50)) {
      await scheduleFollowUp({ tenantId: c.get('tenantId'), leadId }).then(() => (queuedCount += 1)).catch(() => undefined);
    }
    return ok(c, { jobId: null, queuedCount });
  })
  .post('/leads/discover', () => {
    throw new AppError(501, 'DISCOVERY_UNAVAILABLE', 'Lead discovery is not available yet. Ask your AI Assistant to run a Meta lead ad instead.');
  })
  .get('/leads/followups', async (c) => ok(c, { items: await listFollowUps(c.get('tenantId'), c.req.query('leadId') || undefined) }))
  .get('/leads/:leadId', async (c) => ok(c, await getLead(c.get('tenantId'), c.req.param('leadId'))))
  .patch('/leads/:leadId', async (c) => {
    const b = await body<Record<string, unknown>>(c);
    if (b['status'] !== undefined && !LEAD_STATUSES.includes(b['status'] as LeadStatus)) throw AppError.badRequest('Invalid status', 'INVALID_STATUS');
    return ok(c, await updateLead(c.get('tenantId'), c.req.param('leadId'), b));
  })
  .post('/leads/:leadId/activity', async (c) => {
    const b = await body<{ outcome?: string; notes?: string; nextFollowUpAt?: string; dealAmount?: number }>(c);
    if (!b.outcome) throw AppError.badRequest('Call outcome is required', 'OUTCOME_REQUIRED');
    return ok(c, await logLeadActivity(c.get('tenantId'), c.req.param('leadId'), c.get('profileId'), { ...b, outcome: b.outcome }));
  })
  .get('/leads/:leadId/ai-calls', async (c) => ok(c, { calls: await listAiCalls(c.get('tenantId'), c.req.param('leadId'), 20) }))
  .post('/leads/:leadId/ai-call', async (c) => {
    const tenantId = c.get('tenantId');
    const b = await body<{ objective?: string; languageCode?: string }>(c);
    const lead = await getLead(tenantId, c.req.param('leadId'));
    const { app, action } = capability('record_ai_call');
    const conn = await getConnection(tenantId, app.appKey);
    if (appStatus(app, conn ?? undefined) === 'MANAGED_READY' && managedMode(app)) await autoCreateApp(tenantId, c.get('profileId'), app.appKey);
    const out = await executeAction({
      tenantId,
      profileId: c.get('profileId'),
      appKey: app.appKey,
      actionKey: action.key,
      inputs: { leadId: lead.id, ...(b.objective ? { objective: b.objective } : {}), ...(b.languageCode ? { languageCode: b.languageCode } : {}) },
      source: 'DASHBOARD'
    });
    const languageCode = String(out.result['languageCode'] ?? 'ta-IN');
    const { playbook } = await getPlaybook(tenantId);
    return ok(c, {
      callId: String(out.result['callId'] ?? ''),
      providerCallId: String(out.result['providerCallId'] ?? ''),
      status: 'INITIATED' as const,
      provider: app.appKey,
      languageCode,
      languageStyle: languageStyle(languageCode),
      openingLine: playbook?.persona.intro ?? `Hello ${lead.contactName}!`,
      objective: String(out.result['objective'] ?? b.objective ?? ''),
      invalidateScreens: out.invalidateScreens
    });
  })

  // ---- Assistant chat ----
  .post('/jeenu/chat', async (c) => ok(c, await handleChat(c.get('tenantId'), c.get('profileId'), await body(c))))
  .post('/jeenu/chat/stream', async (c) =>
    handleChatStreamResponse(c, c.get('tenantId'), c.get('profileId'), await body(c))
  )
  .get('/jeenu/history', async (c) => {
    const q = c.req.query();
    return ok(
      c,
      await getHistory(c.get('tenantId'), c.get('profileId'), {
        ...(q['sessionId'] ? { sessionId: q['sessionId'] } : {}),
        ...(q['beforeId'] ? { beforeId: q['beforeId'] } : {}),
        ...(q['limit'] ? { limit: Number(q['limit']) } : {}),
        ...(q['sessionsLimit'] ? { sessionsLimit: Number(q['sessionsLimit']) } : {})
      })
    );
  })
  .post('/jeenu/history/record', async (c) => {
    const b = await body<{ sessionId?: string; messages?: Array<{ role: 'user' | 'assistant'; text: string; intent?: string; uiWidget?: Record<string, unknown> | null }> }>(c);
    const messages = (b.messages ?? []).filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string').slice(0, 20);
    const sessionId = await ensureActiveSession(c.get('tenantId'), c.get('profileId'), b.sessionId);
    const messageIds = messages.length ? await appendMessages(c.get('tenantId'), c.get('profileId'), sessionId, messages) : [];
    return ok(c, { sessionId, messageIds });
  })
  .post('/jeenu/chat/clear', async (c) => ok(c, await clearChat(c.get('tenantId'), c.get('profileId'))))
  .delete('/jeenu/sessions/:sessionId', async (c) => ok(c, await deleteSession(c.get('tenantId'), c.get('profileId'), c.req.param('sessionId'))))
  .post('/jeenu/approve', async (c) => {
    const b = await body<{ pendingActionId?: string; decision?: 'APPROVE' | 'REJECT' }>(c);
    if (!b.pendingActionId) throw AppError.badRequest('pendingActionId is required', 'PENDING_ACTION_REQUIRED');
    return ok(c, await resolvePendingAction(c.get('tenantId'), c.get('profileId'), b.pendingActionId, b.decision === 'REJECT' ? 'REJECT' : 'APPROVE'));
  })
  .get('/jeenu/tasks-hub', async (c) => ok(c, await getTasksHub(c.get('tenantId'))))
  .get('/jeenu/quick-actions', async (c) => ok(c, await getQuickActions(c.get('tenantId'))))
  .get('/jeenu/memories', async (c) => ok(c, await listMemories(c.get('tenantId'))))
  .delete('/jeenu/memories/:memoryId', async (c) => ok(c, await deleteMemory(c.get('tenantId'), c.req.param('memoryId'))))

  // ---- workflows & blueprint ----
  .get('/workflows', async (c) => ok(c, { items: await listWorkflows(c.get('tenantId')) }))
  .get('/workflows/:workflowId', async (c) => ok(c, await getWorkflow(c.get('tenantId'), c.req.param('workflowId'))))
  .patch('/workflows/:workflowId', async (c) => ok(c, await updateWorkflow(c.get('tenantId'), c.req.param('workflowId'), await body(c))))
  .get('/workflows/:workflowId/runs', async (c) =>
    ok(c, { items: await listRuns(c.get('tenantId'), c.req.param('workflowId'), Number(c.req.query('limit')) || 20) })
  )
  .get('/blueprint', async (c) => {
    const bp = await getBlueprint(c.get('tenantId'));
    if (!bp) throw AppError.notFound('Business not found', 'TENANT_NOT_FOUND');
    return ok(c, bp);
  })
  .post('/blueprint/regenerate', async (c) => {
    await autoSetupTenant(c.get('tenantId'), c.get('profileId'));
    return ok(c, await getBlueprint(c.get('tenantId')));
  })
  .post('/blueprint/ack', async (c) => {
    await acknowledgeBlueprint(c.get('tenantId'));
    return ok(c, { acknowledged: true });
  });
