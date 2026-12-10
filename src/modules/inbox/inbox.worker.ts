import type PgBoss from 'pg-boss';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { generateCloserReply } from '../../integrations/deepseekClient.js';
import { createEmbeddings } from '../../integrations/embeddingClient.js';
import { sendTextMessage } from '../../integrations/whatsappClient.js';
import { consumeQuota } from '../admin/quota.service.js';
import { getSkillPlaybookInstructions } from '../engine/skillsRegistry.js';
import { loadTenantSalesInstructions } from '../tenants/salesPlaybook.repository.js';
import {
  extractWhatsAppClientCredentials,
  universalIntegrations
} from '../engine/universalIntegrations.js';
import { formatTenantSkill } from '../jeenu/skillGenerator.service.js';
import { leadFollowUpService } from '../leads/leadFollowUp.service.js';
import { knowledgeRepository } from '../tenants/knowledge.repository.js';
import { invalidateDashboardSummaryCache } from '../tenants/tenant.service.js';
import { emitLeadStatusEvents } from '../workflows/workflowEvents.js';
import { inboxRepository } from './inbox.repository.js';
import type { AiReplyJob } from './inbox.service.js';

export async function processInboxAiReplyJobs(
  jobs: PgBoss.Job<AiReplyJob>[]
): Promise<void> {
  for (const job of jobs) {
    const { tenantId, conversationId, inboundMessageText } = job.data;

    const [{ conversation, tenant, recentMessages }, rawWaCreds] = await Promise.all([
      inboxRepository.loadAiReplyContext(tenantId, conversationId),
      universalIntegrations.getTenantCredentials(tenantId, 'whatsapp')
    ]);
    const waCreds = extractWhatsAppClientCredentials(rawWaCreds);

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

    if (!waCreds) {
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

    const tenantSalesPlaybook = await loadTenantSalesInstructions(tenantId);
    const playbooks = [
      ...(tenantSalesPlaybook ? [tenantSalesPlaybook] : []),
      ...getSkillPlaybookInstructions({
        requiredKeys: ['automate-whatsapp', 'sales-automator'],
        industry: tenant.businessCategory,
        businessDetails: tenant.businessDetails,
        userMessage: inboundMessageText
      })
    ];

    const reply = await generateCloserReply({
      tenantId,
      businessName: tenant.businessName,
      businessCategory: tenant.businessCategory,
      businessDetails: tenant.businessDetails,
      aiSystemTone: tenant.botConfig.aiSystemTone,
      knowledgeContext: knowledgeSnippets,
      activeSkills: activeSkillsSummary,
      playbooks,
      leadName: conversation.lead.contactName,
      leadSource: conversation.lead.source?.label ?? null,
      leadMetadata: conversation.lead.metadataJson ?? null,
      conversationHistory: recentMessages.map((msg) => ({
        senderType: msg.senderType,
        content: msg.content
      })),
      latestCustomerMessage: inboundMessageText
    });

    const sent = await sendTextMessage(
      waCreds,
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

    if (reply.isHotLead) {
      await leadFollowUpService
        .cancelFollowUpsForLead(tenantId, conversation.lead.id, 'LEAD_QUALIFIED')
        .catch(() => 0);
      const previousStatus = conversation.lead.status;
      if (!['CONVERTED', 'WON', 'LOST', 'QUALIFIED'].includes(previousStatus)) {
        await emitLeadStatusEvents(tenantId, conversation.lead.id, previousStatus, 'QUALIFIED', {
          source: 'AI_CLOSER',
          confidenceScore: reply.confidenceScore
        });
      }
    }
    invalidateDashboardSummaryCache(tenantId);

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
