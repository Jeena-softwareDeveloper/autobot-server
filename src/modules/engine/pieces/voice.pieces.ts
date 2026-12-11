import { z } from 'zod';
import type { EnginePieceDefinition } from './types.js';

async function loadVoiceService() {
  const mod = await import('../../voice/voiceCall.service.js');
  return mod.voiceCallService;
}

export const aiVoiceCallPiece: EnginePieceDefinition = {
  appKey: 'ai_voice_call',
  displayName: 'AI Voice Call (Tamil / English)',
  description:
    'AI sales calls to your leads in Tamil, Tanglish or English — qualifies, answers FAQs and logs the outcome.',
  tagline: 'AI calls hot leads in Tamil & English',
  category: 'COMMUNICATION',
  authType: 'API_KEY',
  credentialFields: [
    { key: 'apiKey', label: 'Bolna API key', required: true, secret: true },
    { key: 'agentId', label: 'Bolna agent ID', required: true },
    { key: 'fromNumber', label: 'Caller ID number (optional)', required: false, placeholder: '+9180XXXXXXXX' }
  ],
  autoCreate: async () => (await loadVoiceService()).managedActivationMetadata(),
  isAutoCreateAvailable: async () => (await loadVoiceService()).isManagedCallingAvailable(),
  actions: [
    {
      key: 'call_lead',
      name: 'AI Call Lead',
      description: 'Place an AI sales call to a lead in their language using the business profile.',
      requiresApproval: true,
      inputSchema: z.object({
        leadId: z.string().uuid(),
        objective: z.string().trim().max(400).optional(),
        source: z.enum(['CHAT', 'AUTOMATION', 'WORKFLOW', 'SCHEDULE', 'DASHBOARD', 'MCP']).optional()
      }),
      execute: async (input, credentials) => {
        const service = await loadVoiceService();
        const result = await service.dispatchAiLeadCall({
          tenantId: credentials.tenantId,
          leadId: input.leadId,
          customObjective: input.objective ?? null,
          source: input.source ?? 'CHAT'
        });
        return result as unknown as Record<string, unknown>;
      }
    },
    {
      key: 'list_lead_calls',
      name: 'List AI Calls',
      description: 'Latest AI call status, summary and transcript for a lead.',
      inputSchema: z.object({
        leadId: z.string().uuid(),
        limit: z.number().int().min(1).max(20).optional()
      }),
      execute: async (input, credentials) => {
        const service = await loadVoiceService();
        const calls = await service.listCallsForLead(credentials.tenantId, input.leadId, input.limit ?? 5);
        return { calls };
      }
    }
  ]
};
