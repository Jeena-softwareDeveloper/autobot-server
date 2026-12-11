import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { appStatus, getApp, searchApps } from '../../registry/appRegistry';
import { listConnections } from '../../registry/connections';
import { isExecutable } from '../../registry/executor';
import { connectAppWidget } from '../../registry/widgets';
import { chatTurn, emit } from './context';

export const lookupAppSchema = createTool({
  id: 'lookup_app_schema',
  description:
    'Find apps in the registry (777+ apps and the tenant\'s MCP servers) and read their connection status and action schemas. ' +
    'Pass `query` to search by need (e.g. "send invoice", "google sheets"), or `appKey` to get one app\'s actions with their input props. ' +
    'Set `showConnectCard` when the owner wants to use an app that is not connected yet.',
  inputSchema: z.object({
    query: z.string().optional().describe('What the owner wants to do or the app name'),
    appKey: z.string().optional().describe('Exact app key, e.g. "whatsapp" or "meta_ads"'),
    showConnectCard: z.boolean().optional().describe('Show a connect card if the app is not connected'),
    goal: z.string().optional().describe('Short description of what the owner wants to achieve, shown on the connect card')
  }),
  execute: async (input, context) => {
    const turn = chatTurn(context);
    const connections = await listConnections(turn.tenantId);
    const connectedKeys = new Set([...connections.values()].filter((c) => c.status === 'CONNECTED').map((c) => c.appKey));

    if (input.appKey) {
      const app = await getApp(input.appKey, turn.tenantId);
      if (!app || app.hidden) return { found: false, message: `No app "${input.appKey}". Try a search query.` };
      const status = app.source === 'mcp' ? 'CONNECTED' : appStatus(app, connections.get(app.appKey));
      if (input.showConnectCard && status !== 'CONNECTED' && app.auth.authType !== 'NONE') {
        emit(turn, connectAppWidget(app, { requestedGoal: input.goal ?? null, searchQuery: input.query ?? null, connected: connectedKeys }));
      }
      return {
        found: true,
        appKey: app.appKey,
        displayName: app.displayName,
        status,
        authType: app.auth.authType,
        actions: app.actions.slice(0, 40).map((a) => ({
          key: a.key,
          name: a.name,
          description: a.description.slice(0, 200),
          requiresApproval: a.requiresApproval,
          executable: isExecutable(a),
          props: Object.fromEntries(
            Object.entries(a.props).map(([k, p]) => [
              k,
              { type: p.type, label: p.displayName, required: p.required, ...(p.options ? { options: p.options.slice(0, 10).map((o) => o.value) } : {}) }
            ])
          )
        }))
      };
    }

    const apps = await searchApps(turn.tenantId, input.query ?? '', 6);
    const best = apps[0];
    if (best && input.showConnectCard) {
      const status = best.source === 'mcp' ? 'CONNECTED' : appStatus(best, connections.get(best.appKey));
      if (status !== 'CONNECTED' && best.auth.authType !== 'NONE') {
        emit(turn, connectAppWidget(best, { requestedGoal: input.goal ?? null, searchQuery: input.query ?? null, alternatives: apps.slice(1), connected: connectedKeys }));
      }
    }
    return {
      results: apps.map((a) => ({
        appKey: a.appKey,
        displayName: a.displayName,
        description: (a.tagline ?? a.description).slice(0, 160),
        status: a.source === 'mcp' ? 'CONNECTED' : appStatus(a, connections.get(a.appKey)),
        executableActions: a.actions.filter(isExecutable).length,
        totalActions: a.actions.length
      }))
    };
  }
});
