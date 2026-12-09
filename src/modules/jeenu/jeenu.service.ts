import {
  agentOrchestrator,
  type ComposerQuickActionDto,
  type OrchestratorRunResult
} from '../engine/agentOrchestrator.js';
import { jeenuRepository } from './jeenu.repository.js';
import type {
  JeenuApproveInput,
  JeenuChatInput,
  JeenuRecordHistoryInput
} from './jeenu.validation.js';

export type JeenuChatResponse = OrchestratorRunResult & {
  sessionId: string;
  userMessageId: string;
  assistantMessageId: string;
};

export class JeenuService {
  async getQuickActions(
    tenantId: string
  ): Promise<{ businessName: string; actions: ComposerQuickActionDto[] }> {
    return agentOrchestrator.getQuickActions(tenantId);
  }

  async getHistory(
    tenantId: string,
    profileId: string,
    options?: {
      sessionId?: string;
      beforeId?: string;
      limit?: number;
      sessionsLimit?: number;
    }
  ) {
    return jeenuRepository.getChatHistory({
      tenantId,
      profileId,
      sessionId: options?.sessionId,
      beforeId: options?.beforeId,
      limit: options?.limit,
      sessionsLimit: options?.sessionsLimit
    });
  }

  async recordHistory(
    tenantId: string,
    profileId: string,
    input: JeenuRecordHistoryInput
  ) {
    return jeenuRepository.recordChatMessages({
      tenantId,
      profileId,
      sessionId: input.sessionId,
      messages: input.messages
    });
  }

  async deleteSession(tenantId: string, profileId: string, sessionId: string) {
    const deleted = await jeenuRepository.deleteChatSession(tenantId, profileId, sessionId);
    return { deleted };
  }

  async chat(
    tenantId: string,
    profileId: string,
    input: JeenuChatInput
  ): Promise<JeenuChatResponse> {
    let resolvedHistory = input.history ?? [];
    if (resolvedHistory.length === 0 && input.sessionId) {
      resolvedHistory = await jeenuRepository.listRecentMessagesForPrompt(
        tenantId,
        profileId,
        input.sessionId
      );
    }

    const result = await agentOrchestrator.runChat({
      tenantId,
      profileId,
      message: input.message,
      history: resolvedHistory
    });

    const saved = await jeenuRepository.appendChatExchange({
      tenantId,
      profileId,
      sessionId: input.sessionId,
      userText: input.message,
      replyText: result.replyText,
      intent: result.intent,
      uiWidget: result.uiWidget
        ? (result.uiWidget as unknown as Record<string, unknown>)
        : null
    });

    return {
      ...result,
      sessionId: saved.sessionId,
      userMessageId: saved.userMessageId,
      assistantMessageId: saved.assistantMessageId
    };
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
