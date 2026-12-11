import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { prepareAppAction } from '../../registry/chatActions';
import { chatTurn, emit } from './context';

export const runDynamicAppAction = createTool({
  id: 'run_dynamic_app_action',
  description:
    'Run any app action by appKey + actionKey with inputs that match its props schema (see lookup_app_schema). ' +
    'The registry decides what happens: a connect card if the app is not connected, a form for missing inputs, ' +
    'an approval preview for actions that change things (ads, messages, calls), or the result for read-only actions. ' +
    'Never claim an action ran unless the status is EXECUTED.',
  inputSchema: z.object({
    appKey: z.string(),
    actionKey: z.string(),
    inputs: z.record(z.string(), z.unknown()).default({}),
    summaryTitle: z.string().optional().describe('One-line title for the approval card, e.g. "Run ₹500/day lead ad in Coimbatore"')
  }),
  execute: async (input, context) => {
    const turn = chatTurn(context);
    const outcome = await prepareAppAction({
      tenantId: turn.tenantId,
      profileId: turn.profileId,
      appKey: input.appKey,
      actionKey: input.actionKey,
      inputs: input.inputs ?? {},
      ...(input.summaryTitle ? { summaryTitle: input.summaryTitle } : {})
    });
    if ('widget' in outcome) emit(turn, outcome.widget, outcome.status === 'EXECUTED' ? outcome.invalidateScreens : outcome.status === 'PENDING_APPROVAL' ? ['TASKS_HUB'] : []);
    return { status: outcome.status, message: outcome.message };
  }
});
