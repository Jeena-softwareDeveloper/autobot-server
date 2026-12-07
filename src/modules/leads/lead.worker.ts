import type PgBoss from 'pg-boss';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { generateOutreachMessage } from '../../integrations/deepseekClient.js';
import { createEmbeddings } from '../../integrations/embeddingClient.js';
import { requestJson } from '../../integrations/httpClient.js';
import { normalizeIndianPhoneE164, searchPlaces } from '../../integrations/serperClient.js';
import { sendTextMessage } from '../../integrations/whatsappClient.js';
import { decryptSecret } from '../../utils/crypto.js';
import { consumeQuota } from '../admin/quota.service.js';
import { knowledgeRepository } from '../tenants/knowledge.repository.js';
import { whatsappService } from '../whatsapp/whatsapp.service.js';
import { leadRepository } from './lead.repository.js';
import {
  leadService,
  type DiscoverLeadsJob,
  type MetaLeadIngestJob,
  type OutreachLeadsJob
} from './lead.service.js';

interface MetaLeadgenResponse {
  id?: string;
  field_data?: Array<{
    name?: string;
    values?: string[];
  }>;
}

const OUTREACH_THROTTLE_MS = 300;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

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

export async function processDiscoverLeadsJobs(
  jobs: PgBoss.Job<DiscoverLeadsJob>[]
): Promise<void> {
  for (const job of jobs) {
    const { tenantId, category, city, limit } = job.data;

    const sourceId = await leadRepository.resolveSourceIdByCode('DISCOVERY');
    if (sourceId === null) {
      throw new Error('LeadSource DISCOVERY is not seeded');
    }

    const quota = await consumeQuota(tenantId, 'leadScrapesUsed');
    if (!quota.allowed) {
      logger.warn(
        { jobId: job.id, tenantId, used: quota.used, limit: quota.limit },
        'Lead scrape quota exceeded, skipping Serper discovery'
      );
      continue;
    }

    const places = await searchPlaces(category, city, limit);
    const insertedLeads = await leadRepository.createDiscoveredLeadsAndReturn(
      tenantId,
      sourceId,
      places
    );

    await leadService.enqueueAutoOutreachForLeads(
      tenantId,
      insertedLeads.map((item) => item.id)
    );

    logger.info(
      { jobId: job.id, tenantId, found: places.length, insertedCount: insertedLeads.length },
      'Lead discovery completed'
    );
  }
}

export async function processMetaLeadIngestJobs(
  jobs: PgBoss.Job<MetaLeadIngestJob>[]
): Promise<void> {
  for (const job of jobs) {
    const { tenantId, oauthConnectionId, leadgenId } = job.data;

    const oauth = await prisma.oAuthConnection.findFirst({
      where: {
        id: oauthConnectionId,
        tenantId,
        provider: 'META_ADS',
        status: 'CONNECTED'
      }
    });

    if (!oauth || !oauth.accessTokenEncrypted) {
      logger.warn({ jobId: job.id, tenantId }, 'Missing active META_ADS connection for leadgen');
      continue;
    }

    const accessToken = decryptSecret(oauth.accessTokenEncrypted);
    const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(leadgenId)}?fields=field_data,created_time`;
    const metaLead = await requestJson<MetaLeadgenResponse>(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`
      }
    });

    const fields = new Map<string, string>();
    for (const item of metaLead.field_data ?? []) {
      const key = item.name?.toLowerCase();
      const value = item.values?.[0]?.trim();
      if (key && value) {
        fields.set(key, value);
      }
    }

    const rawPhone =
      fields.get('phone_number') ?? fields.get('phone') ?? fields.get('mobile_number');
    const normalizedPhone = normalizeIndianPhoneE164(rawPhone);
    if (!normalizedPhone) {
      logger.warn({ jobId: job.id, tenantId, leadgenId }, 'Meta lead missing valid Indian phone');
      continue;
    }

    const contactName =
      fields.get('full_name') ?? fields.get('name') ?? fields.get('first_name') ?? normalizedPhone;
    const companyName = fields.get('company_name') ?? null;
    const city = fields.get('city') ?? null;

    const sourceId = await leadRepository.resolveSourceIdByCode('meta_ad');
    if (sourceId === null) {
      throw new Error('LeadSource meta_ad is not seeded');
    }

    const lead = await leadRepository.upsertMetaLead(tenantId, sourceId, {
      contactName,
      contactPhone: normalizedPhone,
      companyName,
      city
    });

    await leadService.enqueueAutoOutreachForLeads(tenantId, [lead.id]);

    logger.info({ jobId: job.id, tenantId, leadId: lead.id }, 'Meta lead ingested');
  }
}

export async function processOutreachLeadsJobs(
  jobs: PgBoss.Job<OutreachLeadsJob>[]
): Promise<void> {
  for (const job of jobs) {
    const { tenantId, leadId, leadIds, isManualTrigger } = job.data;
    const targetLeadIds = Array.from(
      new Set([...(leadId ? [leadId] : []), ...(leadIds ?? [])])
    );
    if (targetLeadIds.length === 0) {
      continue;
    }

    const [eligibility, oauthFallback, tenantContext, leads] = await Promise.all([
      leadRepository.resolveOutreachEligibility(tenantId),
      leadRepository.findConnectedOAuth(tenantId, 'WHATSAPP_CLOUD'),
      leadRepository.findTenantOutreachContext(tenantId),
      leadRepository.findLeadsForOutreach(tenantId, targetLeadIds)
    ]);

    const hasLegacyOAuth = Boolean(
      oauthFallback && oauthFallback.status === 'CONNECTED' && oauthFallback.accessTokenEncrypted
    );

    if (!eligibility.whatsappConnected && !hasLegacyOAuth) {
      logger.warn({ jobId: job.id, tenantId }, 'WhatsApp Business is not connected; skipping outreach');
      continue;
    }

    if (!isManualTrigger && !eligibility.skillEnabled) {
      logger.info({ jobId: job.id, tenantId }, 'Lead outreach skill disabled; skipping outreach');
      continue;
    }

    if (!tenantContext || leads.length === 0) {
      continue;
    }

    let remainingDaily = Math.max(
      0,
      eligibility.dailyOutreachLimit - eligibility.dailySentCount
    );
    if (!isManualTrigger && remainingDaily <= 0) {
      logger.warn(
        { jobId: job.id, tenantId, limit: eligibility.dailyOutreachLimit },
        'Daily outreach quota reached'
      );
      continue;
    }

    const summaryPrompt = `${tenantContext.businessName} ${tenantContext.businessCategory}`;
    const [summaryVector] = await createEmbeddings([summaryPrompt]);
    const chunks = summaryVector
      ? await knowledgeRepository.searchSimilarChunks(tenantId, summaryVector, 3)
      : [];
    const knowledgeContext = chunks.map((chunk) => chunk.content);

    const outreachSkill =
      tenantContext.skills.find((item) => item.skillKey === 'leadOutreach') ??
      tenantContext.skills.find((item) => item.skillKey === 'hotLeads');
    const aiSystemTone =
      tenantContext.botConfig?.aiSystemTone ?? 'professional_tamil_english';
    const preferredLanguage = tenantContext.owner.preferredLanguage ?? 'en';

    for (let i = 0; i < leads.length; i += 1) {
      const lead = leads[i];
      if (!lead) {
        continue;
      }

      if (
        !isManualTrigger &&
        (lead.lastContactedAt !== null ||
          lead.status !== 'NEW' ||
          (lead.conversation?._count.messages ?? 0) > 0)
      ) {
        logger.info(
          { jobId: job.id, tenantId, leadId: lead.id },
          'Skipping duplicate cold outreach for previously contacted lead'
        );
        continue;
      }

      if (!isManualTrigger && remainingDaily <= 0) {
        break;
      }

      const monthlyQuota = await consumeQuota(tenantId, 'aiRepliesUsed');
      if (!monthlyQuota.allowed) {
        logger.warn(
          { jobId: job.id, tenantId, used: monthlyQuota.used, limit: monthlyQuota.limit },
          'Monthly AI reply quota exceeded during outreach'
        );
        break;
      }

      const generated = await generateOutreachMessage({
        tenantId,
        businessName: tenantContext.businessName,
        businessCategory: tenantContext.businessCategory,
        businessDetails: tenantContext.businessDetails,
        preferredLanguage,
        aiSystemTone,
        skillCustomPrompt: outreachSkill?.customPrompt,
        leadName: lead.contactName,
        leadNotes: lead.aiSummary,
        leadSource: lead.source.label,
        companyName: lead.companyName,
        city: lead.city,
        knowledgeContext
      });

      let externalMessageId: string;
      if (eligibility.whatsappConnected) {
        const sent = await whatsappService.sendWhatsAppMessage(
          tenantId,
          lead.contactPhone,
          {
            type: 'text',
            text: { body: generated.messageText }
          }
        );
        externalMessageId = sent.externalMessageId;
      } else if (oauthFallback?.accessTokenEncrypted) {
        const accessToken = decryptSecret(oauthFallback.accessTokenEncrypted);
        const phoneNumberId = extractPhoneNumberId(
          oauthFallback.externalAccountId,
          oauthFallback.metadataJson
        );
        const sent = await sendTextMessage(
          { phoneNumberId, accessToken },
          lead.contactPhone,
          generated.messageText
        );
        externalMessageId = sent.externalMessageId;
      } else {
        continue;
      }

      await leadRepository.recordOutreachMessageAndUpdateLead({
        tenantId,
        leadId: lead.id,
        messageText: generated.messageText,
        externalMessageId,
        deliveryStatus: 'OUTREACH_SENT'
      });

      remainingDaily = Math.max(0, remainingDaily - 1);

      if (i < leads.length - 1) {
        await sleep(OUTREACH_THROTTLE_MS);
      }
    }

    logger.info({ jobId: job.id, tenantId, count: leads.length }, 'Outreach batch completed');
  }
}
