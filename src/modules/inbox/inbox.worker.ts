import type PgBoss from 'pg-boss';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { generateCloserReply } from '../../integrations/deepseekClient.js';
import { createEmbeddings } from '../../integrations/embeddingClient.js';
import { sendTextMessage } from '../../integrations/whatsappClient.js';
import { decryptSecret } from '../../utils/crypto.js';
import { consumeQuota } from '../admin/quota.service.js';
import { formatTenantSkill } from '../jeenu/skillGenerator.service.js';
import { knowledgeRepository } from '../tenants/knowledge.repository.js';
import { inboxRepository } from './inbox.repository.js';
import type { AiReplyJob } from './inbox.service.js';

function extractPhoneNumberId(
  externalAccountId: string,
  metadataJson: unknown
): string {
  if (
    metadataJson &&
    typeof metadataJson === 'object' &&
    'phoneNumberId' in metadataJson &&
    typeof (metadataJson as Record<string, unknown>)['phoneNumberId'] === 'string'
  ) {
    return (metadataJson as Record<string, string>)['phoneNumberId'] ?? externalAccountId;
  }
  return externalAccountId;
}

export async function processInboxAiReplyJobs(
  jobs: PgBoss.Job<AiReplyJob>[]
): Promise<void> {
  for (const job of jobs) {
    const { tenantId, conversationId, inboundMessageText } = job.data;

    const [{ conversation, tenant, recentMessages }, waConnection] = await Promise.all([
      inboxRepository.loadAiReplyContext(tenantId, conversationId),
      inboxRepository.findConnectedWhatsAppOAuth(tenantId)
    ]);

    if (!conversation || !tenant || !tenant.botConfig) {
      continue;
    }

    if (!tenant.botConfig.aiCloserEnabled || !conversation.lead.aiAutoReply) {
      logger.info(
        { jobId: job.id, tenantId, conversationId },
        'Skipped AI closer reply due to manual mode'
      );
      continue;
    }

    if (!waConnection || waConnection.status !== 'CONNECTED' || !waConnection.accessTokenEncrypted) {
      logger.warn({ jobId: job.id, tenantId }, 'WhatsApp Cloud connection missing for AI reply');
      continue;
    }

    const quota = await consumeQuota(tenantId, 'aiRepliesUsed');
    if (!quota.allowed) {
      logger.warn(
        { jobId: job.id, tenantId, used: quota.used, limit: quota.limit },
        'AI reply quota exceeded, skipping DeepSeek closer reply'
      );
      continue;
    }

    let knowledgeSnippets: string[] = [];
    if (env.EMBEDDING_API_KEY && !env.EMBEDDING_API_KEY.startsWith('test_')) {
      try {
        const [queryVector] = await createEmbeddings([inboundMessageText]);
        const chunks = queryVector
          ? await knowledgeRepository.searchSimilarChunks(tenantId, queryVector, 5)
          : [];
        knowledgeSnippets = chunks.map((chunk) => chunk.content);
      } catch (err) {
        logger.warn({ err, tenantId }, 'Embedding lookup skipped during AI reply');
      }
    }

    if (knowledgeSnippets.length === 0) {
      const recentDocs = await prisma.knowledgeDocument.findMany({
        where: { tenantId, status: 'READY' },
        orderBy: { updatedAt: 'desc' },
        take: 3,
        select: { title: true, rawContent: true }
      });
      knowledgeSnippets = recentDocs.map(
        (doc) => `${doc.title}:\n${doc.rawContent.slice(0, 1500)}`
      );
    }

    const activeSkillsSummary = (tenant.skills ?? [])
      .map((skill) => {
        const f = formatTenantSkill(skill);
        return f.customPrompt ? `[${f.category}] ${f.title}: ${f.customPrompt}` : f.title;
      });

    const reply = await generateCloserReply({
      tenantId,
      businessName: tenant.businessName,
      aiSystemTone: tenant.botConfig.aiSystemTone,
      knowledgeContext: knowledgeSnippets,
      activeSkills: activeSkillsSummary,
      conversationHistory: recentMessages.map((msg) => ({
        senderType: msg.senderType,
        content: msg.content
      })),
      latestCustomerMessage: inboundMessageText
    });

    const accessToken = decryptSecret(waConnection.accessTokenEncrypted);
    const phoneNumberId = extractPhoneNumberId(
      waConnection.externalAccountId,
      waConnection.metadataJson
    );

    const sent = await sendTextMessage(
      { phoneNumberId, accessToken },
      conversation.lead.contactPhone,
      reply.replyText
    );

    await inboxRepository.recordOutboundMessage({
      tenantId,
      conversationId,
      senderType: 'AI_BOT',
      senderProfileId: null,
      content: reply.replyText,
      externalMessageId: sent.externalMessageId,
      leadUpdate: {
        leadId: conversation.lead.id,
        aiSummary: reply.leadSummary,
        promoteToHot: reply.isHotLead,
        currentStatus: conversation.lead.status
      }
    });

    logger.info(
      {
        jobId: job.id,
        tenantId,
        conversationId,
        isHotLead: reply.isHotLead,
        confidenceScore: reply.confidenceScore
      },
      'AI closer reply sent'
    );
  }
}
