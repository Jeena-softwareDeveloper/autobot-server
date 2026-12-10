import { Prisma } from '@prisma/client';
import type PgBoss from 'pg-boss';
import { logger } from '../../config/logger.js';
import { generateOutreachMessage } from '../../integrations/deepseekClient.js';
import { createEmbeddings } from '../../integrations/embeddingClient.js';
import { requestJson } from '../../integrations/httpClient.js';
import { normalizeIndianPhoneE164, searchPlaces } from '../../integrations/serperClient.js';
import { sendTextMessage } from '../../integrations/whatsappClient.js';
import { consumeQuota } from '../admin/quota.service.js';
import { getSkillPlaybookInstructions } from '../engine/skillsRegistry.js';
import {
  extractWhatsAppClientCredentials,
  universalIntegrations
} from '../engine/universalIntegrations.js';
import { knowledgeRepository } from '../tenants/knowledge.repository.js';
import { invalidateDashboardSummaryCache } from '../tenants/tenant.service.js';
import { leadRepository } from './lead.repository.js';
import { leadFollowUpService } from './leadFollowUp.service.js';
import {
  leadService,
  type DiscoverLeadsJob,
  type MetaLeadIngestJob,
  type OutreachLeadsJob
} from './lead.service.js';

interface MetaLeadgenResponse {
  id?: string;
  created_time?: string;
  ad_id?: string;
  ad_name?: string;
  adset_id?: string;
  campaign_id?: string;
  campaign_name?: string;
  form_id?: string;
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
    const { tenantId, leadgenId, pageId } = job.data;

    const metaCreds = await universalIntegrations.getTenantCredentials(tenantId, 'meta_ads');

    if (!metaCreds?.accessToken) {
      logger.warn({ jobId: job.id, tenantId }, 'Missing active META_ADS connection for leadgen');
      continue;
    }

    const accessToken = metaCreds.accessToken;
    const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(leadgenId)}?fields=field_data,created_time,ad_id,ad_name,adset_id,campaign_id,campaign_name,form_id`;
    const metaLead = await requestJson<MetaLeadgenResponse>(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`
      }
    });

    const fields = new Map<string, string>();
    const rawFieldsObj: Record<string, string> = {};
    for (const item of metaLead.field_data ?? []) {
      const key = item.name?.toLowerCase();
      const value = item.values?.[0]?.trim();
      if (key && value) {
        fields.set(key, value);
        rawFieldsObj[key] = value;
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
    const campaignId = metaLead.campaign_id ?? job.data.campaignId ?? null;
    const extraAnswers = Object.entries(rawFieldsObj)
      .filter(
        ([k]) =>
          ![
            'phone_number',
            'phone',
            'mobile_number',
            'full_name',
            'name',
            'first_name'
          ].includes(k)
      )
      .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`)
      .slice(0, 6);

    const sourceId = await leadRepository.resolveSourceIdByCode('meta_ad');
    if (sourceId === null) {
      throw new Error('LeadSource meta_ad is not seeded');
    }

    const { lead } = await leadRepository.upsertMetaLead(tenantId, sourceId, {
      contactName,
      contactPhone: normalizedPhone,
      companyName,
      city,
      campaignId,
      aiSummary:
        extraAnswers.length > 0
          ? `Meta Ad Lead (${metaLead.campaign_name ?? campaignId ?? 'Form'}): ${extraAnswers.join(' · ')}`
          : null,
      metadataJson: {
        source: 'META_ADS',
        leadgenId,
        pageId,
        campaignId,
        campaignName: metaLead.campaign_name ?? null,
        adId: metaLead.ad_id ?? job.data.adId ?? null,
        adName: metaLead.ad_name ?? null,
        adsetId: metaLead.adset_id ?? null,
        formId: metaLead.form_id ?? job.data.formId ?? null,
        createdTime: metaLead.created_time ?? null,
        fields: rawFieldsObj
      } as Prisma.InputJsonValue
    });

    await leadService.enqueueAutoOutreachForLeads(tenantId, [lead.id], {
      isMetaInstantGreeting: true
    });
    await leadFollowUpService
      .scheduleFollowUpCadence(tenantId, lead.id, { reason: 'META_AD_NEW_LEAD' })
      .catch((err) => {
        logger.warn({ err, tenantId, leadId: lead.id }, 'Failed to schedule Meta lead follow-up');
      });
    invalidateDashboardSummaryCache(tenantId);

    logger.info({ jobId: job.id, tenantId, leadId: lead.id, campaignId }, 'Meta lead ingested');
  }
}

export async function processOutreachLeadsJobs(
  jobs: PgBoss.Job<OutreachLeadsJob>[]
): Promise<void> {
  for (const job of jobs) {
    const { tenantId, leadId, leadIds, isManualTrigger, isMetaInstantGreeting } = job.data;
    const bypassGate = Boolean(isManualTrigger || isMetaInstantGreeting);
    const targetLeadIds = Array.from(
      new Set([...(leadId ? [leadId] : []), ...(leadIds ?? [])])
    );
    if (targetLeadIds.length === 0) {
      continue;
    }

    const [eligibility, rawWaCreds, tenantContext, leads] = await Promise.all([
      leadRepository.resolveOutreachEligibility(tenantId),
      universalIntegrations.getTenantCredentials(tenantId, 'whatsapp'),
      leadRepository.findTenantOutreachContext(tenantId),
      leadRepository.findLeadsForOutreach(tenantId, targetLeadIds)
    ]);

    const waCreds = extractWhatsAppClientCredentials(rawWaCreds);

    if (!waCreds) {
      logger.warn({ jobId: job.id, tenantId }, 'WhatsApp Business is not connected; skipping outreach');
      continue;
    }

    if (!bypassGate && !eligibility.skillEnabled) {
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
    if (!bypassGate && remainingDaily <= 0) {
      logger.warn(
        { jobId: job.id, tenantId, limit: eligibility.dailyOutreachLimit },
        'Daily outreach quota reached'
      );
      continue;
    }

    const summaryPrompt = `${tenantContext.businessName} ${tenantContext.businessCategory}`;
    let knowledgeContext: string[] = [];
    try {
      const [summaryVector] = await createEmbeddings([summaryPrompt]);
      const chunks = summaryVector
        ? await knowledgeRepository.searchSimilarChunks(tenantId, summaryVector, 3)
        : [];
      knowledgeContext = chunks.map((chunk) => chunk.content);
    } catch (err) {
      logger.debug({ err, tenantId }, 'Embedding lookup skipped during outreach');
    }

    const outreachSkill =
      tenantContext.skills.find((item) => item.skillKey === 'leadOutreach') ??
      tenantContext.skills.find((item) => item.skillKey === 'hotLeads');
    const aiSystemTone =
      tenantContext.botConfig?.aiSystemTone ?? 'auto_match';
    const preferredLanguage = tenantContext.owner.preferredLanguage ?? 'auto';

    for (let i = 0; i < leads.length; i += 1) {
      const lead = leads[i];
      if (!lead) {
        continue;
      }

      if (!bypassGate && !lead.aiAutoReply) {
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

      if (!bypassGate && remainingDaily <= 0) {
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

      const playbooks = getSkillPlaybookInstructions({
        requiredKeys: ['sales-automator', 'automate-whatsapp'],
        industry: tenantContext.businessCategory,
        businessDetails: tenantContext.businessDetails,
        userMessage: `${lead.aiSummary ?? ''} ${lead.source.label}`
      });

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
        knowledgeContext,
        playbooks
      });

      const sent = await sendTextMessage(
        waCreds,
        lead.contactPhone,
        generated.messageText
      );
      const externalMessageId = sent.externalMessageId;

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
