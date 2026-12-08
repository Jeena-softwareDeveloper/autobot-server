import {
  agentOrchestrator,
  type ComposerQuickActionDto,
  type OrchestratorRunResult
} from '../engine/agentOrchestrator.js';
import type { JeenuApproveInput, JeenuChatInput } from './jeenu.validation.js';

export type JeenuChatResponse = OrchestratorRunResult;

export class JeenuService {
  async getQuickActions(
    tenantId: string
  ): Promise<{ businessName: string; actions: ComposerQuickActionDto[] }> {
    return agentOrchestrator.getQuickActions(tenantId);
  }

  async chat(
    tenantId: string,
    profileId: string,
    input: JeenuChatInput
  ): Promise<JeenuChatResponse> {
    return agentOrchestrator.runChat({
      tenantId,
      profileId,
      message: input.message,
      history: input.history ?? []
    });
  }

  async approveAction(
    tenantId: string,
    profileId: string,
    input: JeenuApproveInput
  ) {
    return agentOrchestrator.approvePendingAction({
      tenantId,
      profileId,
      pendingActionId: input.pendingActionId,
      decision: input.decision
    });
  }
}

export const jeenuService = new JeenuService();
