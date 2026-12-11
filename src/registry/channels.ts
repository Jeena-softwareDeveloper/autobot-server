import { AppError } from '../lib/errors';
import { actionWithEffect } from './appRegistry';
import { executeAction, type ExecutionSource } from './executor';

/** Resolves the registry action behind a domain capability (send message, AI call, owner task, broadcast). */
export function capability(effect: 'record_outbound_message' | 'record_ai_call' | 'notify_owner' | 'broadcast_whatsapp') {
  const target = actionWithEffect(effect);
  if (!target) throw AppError.unavailable(`No app in the registry provides "${effect}"`, 'CAPABILITY_NOT_CONFIGURED');
  return target;
}

export async function runCapability(
  effect: Parameters<typeof capability>[0],
  params: { tenantId: string; profileId: string; inputs: Record<string, unknown>; source: ExecutionSource }
) {
  const { app, action } = capability(effect);
  return executeAction({ ...params, appKey: app.appKey, actionKey: action.key });
}

export function sendOutboundMessage(params: { tenantId: string; profileId: string; to: string; message: string; source: ExecutionSource }) {
  return runCapability('record_outbound_message', {
    tenantId: params.tenantId,
    profileId: params.profileId,
    inputs: { to: params.to, message: params.message },
    source: params.source
  });
}
