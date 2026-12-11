import {
  agentOrchestrator,
  type ComposerQuickActionDto,
  type OrchestratorRunResult
} from '../engine/agentOrchestrator.js';
import { getCompiledPieceMeta } from '../engine/compiledPieceLoader.js';
import { getEnginePiece } from '../engine/pieces/index.js';
import { extractKnowledgeContentFromFile } from '../../integrations/knowledgeExtractor.js';
import {
  describeFileWithGemini,
  GEMINI_INLINE_MAX_BYTES,
  isGeminiConfigured
} from '../../lib/gemini.js';
import { storageService } from '../storage/storage.service.js';
import { jeenuRepository } from './jeenu.repository.js';
import type {
  JeenuApproveInput,
  JeenuChatInput,
  JeenuRecordHistoryInput
} from './jeenu.validation.js';

const IMAGE_MESSAGE_PREFIX = '📷 Photo';
const ATTACHMENT_ONLY_PROMPT =
  'I shared a file. Tell me what it shows and how it helps my business.';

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

  /** Archives every open chat session for this user and returns the fresh (empty) chat state. */
  async clearChat(tenantId: string, profileId: string) {
    const archivedSessions = await jeenuRepository.clearChat(tenantId, profileId);
    const history = await jeenuRepository.getChatHistory({ tenantId, profileId, limit: 20 });
    return { archivedSessions, history };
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

    const attachment = await this.readChatAttachment(tenantId, input);

    const result = await agentOrchestrator.runChat({
      tenantId,
      profileId,
      message: input.message || (attachment ? ATTACHMENT_ONLY_PROMPT : ''),
      history: resolvedHistory,
      attachmentDescription: attachment?.description
    });

    const saved = await jeenuRepository.appendChatExchange({
      tenantId,
      profileId,
      sessionId: input.sessionId,
      userText: attachment
        ? `${attachment.label}${input.message ? `\n${input.message}` : ''}`
        : input.message,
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

  /** Photos are read and discarded; documents come from tenant storage (FTP). */
  private async readChatAttachment(
    tenantId: string,
    input: JeenuChatInput
  ): Promise<{ label: string; description: string } | null> {
    if (input.image) {
      const description = await describeFileWithGemini({
        tenantId,
        file: input.image,
        userQuestion: input.message
      });
      return { label: IMAGE_MESSAGE_PREFIX, description };
    }
    if (!input.documentFileId) {
      return null;
    }

    const { file, buffer } = await storageService.readFile(tenantId, input.documentFileId);
    const label = `📄 ${file.fileName}`;
    const mime = file.mimeType.toLowerCase();
    const geminiReadable = mime === 'application/pdf' || mime.startsWith('image/');
    if (geminiReadable && buffer.length <= GEMINI_INLINE_MAX_BYTES && (await isGeminiConfigured())) {
      const description = await describeFileWithGemini({
        tenantId,
        file: { base64: buffer.toString('base64'), mimeType: mime },
        userQuestion: input.message
      });
      return { label, description: `File name: ${file.fileName}\n${description}` };
    }

    const extracted = await extractKnowledgeContentFromFile({
      buffer,
      fileName: file.fileName,
      mimeType: file.mimeType
    });
    return {
      label,
      description: `File name: ${file.fileName}\nExtracted text:\n${extracted.rawContent.slice(0, 20_000)}`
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

  async getTasksHub(tenantId: string) {
    const { pendingRows, ruleRows, historyRows } = await jeenuRepository.getTasksHubData(tenantId);

    const resolveMeta = (appKey: string) => {
      const compiled = getCompiledPieceMeta(appKey);
      const curated = getEnginePiece(appKey) ?? getEnginePiece(appKey.replace(/-/g, '_'));
      return {
        displayName:
          compiled?.displayName ??
          curated?.displayName ??
          (appKey === 'jeenu_automation'
            ? '24/7 Automation'
            : appKey.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())),
        logoUrl: compiled?.logoUrl ?? null
      };
    };

    const formatActionName = (key: string) =>
      key.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

    const summarizeObj = (obj: unknown): string | undefined => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
      const rec = obj as Record<string, unknown>;
      if (typeof rec['inputsSummary'] === 'string' && rec['inputsSummary']) {
        return rec['inputsSummary'];
      }
      const entries = Object.entries(rec)
        .filter(([k, v]) => v !== null && v !== undefined && v !== '' && !/secret|token|password/i.test(k))
        .slice(0, 3)
        .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
      return entries.length > 0 ? entries.join(' · ').slice(0, 140) : undefined;
    };

    return {
      pendingApprovals: pendingRows.map((row) => {
        const meta = resolveMeta(row.appKey);
        const inputs =
          row.payloadJson && typeof row.payloadJson === 'object' && !Array.isArray(row.payloadJson)
            ? (row.payloadJson as Record<string, unknown>)
            : {};
        return {
          id: row.id,
          appKey: row.appKey,
          displayName: meta.displayName,
          logoUrl: meta.logoUrl,
          actionKey: row.actionKey,
          actionName: formatActionName(row.actionKey),
          summaryTitle:
            (typeof inputs['campaignName'] === 'string' && inputs['campaignName']) ||
            (typeof inputs['name'] === 'string' && inputs['name']) ||
            (typeof inputs['subject'] === 'string' && inputs['subject']) ||
            summarizeObj(inputs),
          inputs,
          createdAt: row.createdAt.toISOString()
        };
      }),
      scheduledMonitors: ruleRows.map((rule) => ({
        id: rule.id,
        name: rule.name,
        triggerAppKey: rule.triggerAppKey,
        triggerKey: rule.triggerKey,
        actionAppKey: rule.actionAppKey,
        actionKey: rule.actionKey,
        isActive: rule.isActive,
        runCount: rule.runCount,
        lastTriggeredAt: rule.lastTriggeredAt ? rule.lastTriggeredAt.toISOString() : null,
        lastError: rule.lastError ?? null,
        updatedAt: rule.updatedAt.toISOString()
      })),
      recentExecutions: historyRows.map((row) => {
        const meta = resolveMeta(row.appKey);
        const resObj =
          row.resultJson && typeof row.resultJson === 'object' && !Array.isArray(row.resultJson)
            ? (row.resultJson as Record<string, unknown>)
            : {};
        const resourceId =
          typeof resObj['resourceId'] === 'string'
            ? resObj['resourceId']
            : typeof resObj['campaignId'] === 'string'
              ? resObj['campaignId']
              : typeof resObj['id'] === 'string'
                ? resObj['id']
                : null;
        const externalUrl =
          typeof resObj['externalUrl'] === 'string'
            ? resObj['externalUrl']
            : typeof resObj['adsManagerUrl'] === 'string'
              ? resObj['adsManagerUrl']
              : typeof resObj['url'] === 'string'
                ? resObj['url']
                : null;
        return {
          id: row.id,
          appKey: row.appKey,
          displayName: meta.displayName,
          logoUrl: meta.logoUrl,
          actionKey: row.actionKey,
          actionName: formatActionName(row.actionKey),
          status: row.status,
          resourceId,
          externalUrl,
          summary: summarizeObj(resObj) ?? summarizeObj(row.payloadJson),
          timestamp: (row.resolvedAt ?? row.createdAt).toISOString()
        };
      })
    };
  }

  async listMemories(tenantId: string) {
    const rows = await jeenuRepository.listTenantMemories(tenantId);
    return {
      memories: rows.map((r) => ({
        id: r.id,
        fact: r.fact,
        category: r.category,
        supportingQuote: r.supportingQuote,
        createdAt: r.createdAt.toISOString()
      }))
    };
  }

  async deleteMemory(tenantId: string, memoryId: string) {
    const deleted = await jeenuRepository.deleteTenantMemory(tenantId, memoryId);
    return { deleted };
  }
}

export const jeenuService = new JeenuService();
