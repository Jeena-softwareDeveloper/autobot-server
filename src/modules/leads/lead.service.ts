import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { boss } from '../../config/queue.js';
import { searchPlaces } from '../../integrations/serperClient.js';
import { verifyWebhookSignature } from '../../integrations/whatsappClient.js';
import { AppError } from '../../utils/appError.js';
import {
  buildCursorPage,
  normalizeCursorPagination
} from '../../utils/cursorPagination.js';
import { consumeQuota } from '../admin/quota.service.js';
import {
  extractWhatsAppClientCredentials,
  universalIntegrations
} from '../engine/universalIntegrations.js';
import { invalidateDashboardSummaryCache } from '../tenants/tenant.service.js';
import { voiceCallService, type AiVoiceCallRecord } from '../voice/voiceCall.service.js';
import { workflowEngine } from '../workflows/workflowEngine.js';
import { emitLeadStatusEvents } from '../workflows/workflowEvents.js';
import { leadRepository } from './lead.repository.js';
import { leadFollowUpService } from './leadFollowUp.service.js';
import {
  metaWebhookPayloadSchema,
  type CaptureLeadInput,
  type CreateLeadInput,
  type DiscoverLeadsInput,
  type ListLeadsQuery,
  type LogLeadActivityInput,
  type MetaWebhookVerifyQuery,
  type OutreachInput,
  type UpdateLeadInput
} from './lead.validation.js';

export const LEAD_QUEUE_NAMES = {
  DISCOVER: 'leads.discover',
  OUTREACH: 'leads.outreach',
  META_INGEST: 'leads.meta_ingest'
} as const;

export type DiscoverLeadsJob = {
  tenantId: string;
  requestedByProfileId: string;
  category: string;
  city: string;
  limit: number;
};

export type OutreachLeadsJob = {
  tenantId: string;
  leadId?: string;
  leadIds?: string[];
  isManualTrigger?: boolean;
  isMetaInstantGreeting?: boolean;
};

const MIN_OUTREACH_DELAY_SEC = 20;
const MAX_OUTREACH_DELAY_SEC = 90;

function randomOutreachDelaySeconds(): number {
  return crypto.randomInt(MIN_OUTREACH_DELAY_SEC, MAX_OUTREACH_DELAY_SEC + 1);
}

export type MetaLeadIngestJob = {
  tenantId: string;
  oauthConnectionId: string;
  pageId: string;
  leadgenId: string;
  campaignId?: string;
  adId?: string;
  formId?: string;
};

export class LeadService {
  /**
   * Hands a brand-new lead to the tenant's lead.created workflow when one is ON;
   * otherwise keeps the v1 instant outreach + fixed follow-up cadence.
   */
  async startNewLeadAutomation(
    tenantId: string,
    leadId: string,
    sourceCode: string,
    legacy: { reason: string; isMetaInstantGreeting?: boolean }
  ): Promise<{
    viaWorkflow: boolean;
    queuedCount: number;
    delaySecondsList: number[];
    whatsappConnected: boolean;
    skillEnabled: boolean;
  }> {
    const data = { source: sourceCode };
    if (await workflowEngine.hasActiveTrigger(tenantId, 'lead.created', data)) {
      const [emitted, eligibility] = await Promise.all([
        workflowEngine.emit(tenantId, 'lead.created', { leadId, data }),
        leadRepository.resolveOutreachEligibility(tenantId)
      ]);
      return {
        viaWorkflow: true,
        queuedCount: emitted.started,
        delaySecondsList: emitted.started > 0 ? [0] : [],
        whatsappConnected: eligibility.whatsappConnected,
        skillEnabled: eligibility.skillEnabled
      };
    }

    const outreachResult = await this.enqueueAutoOutreachForLeads(
      tenantId,
      [leadId],
      legacy.isMetaInstantGreeting ? { isMetaInstantGreeting: true } : undefined
    );
    await leadFollowUpService
      .scheduleFollowUpCadence(tenantId, leadId, { reason: legacy.reason })
      .catch((err) => {
        logger.warn({ err, tenantId, leadId }, 'Failed to schedule follow-up cadence');
      });
    await workflowEngine.emit(tenantId, 'lead.created', { leadId, data });
    return { viaWorkflow: false, ...outreachResult };
  }

  async enqueueAutoOutreachForLeads(
    tenantId: string,
    leadIds: string[],
    options?: { isMetaInstantGreeting?: boolean }
  ): Promise<{
    queuedCount: number;
    delaySecondsList: number[];
    whatsappConnected: boolean;
    skillEnabled: boolean;
  }> {
    const eligibility = await leadRepository.resolveOutreachEligibility(tenantId);
    const bypassColdOutreachGate = Boolean(options?.isMetaInstantGreeting);

    if (
      !eligibility.whatsappConnected ||
      (!bypassColdOutreachGate && !eligibility.skillEnabled) ||
      leadIds.length === 0
    ) {
      return {
        queuedCount: 0,
        delaySecondsList: [],
        whatsappConnected: eligibility.whatsappConnected,
        skillEnabled: eligibility.skillEnabled
      };
    }

    const remainingDaily = Math.max(
      0,
      eligibility.dailyOutreachLimit - eligibility.dailySentCount
    );
    const eligibleLeadIds = bypassColdOutreachGate
      ? Array.from(new Set(leadIds))
      : Array.from(new Set(leadIds)).slice(0, remainingDaily);

    const delaySecondsList: number[] = [];
    for (let index = 0; index < eligibleLeadIds.length; index += 1) {
      const leadId = eligibleLeadIds[index];
      if (!leadId) {
        continue;
      }

      const delaySeconds = bypassColdOutreachGate
        ? 2 + index * 2
        : randomOutreachDelaySeconds() + index * 12;
      const startAfter = new Date(Date.now() + delaySeconds * 1000);

      await boss.send(
        LEAD_QUEUE_NAMES.OUTREACH,
        {
          tenantId,
          leadId,
          ...(bypassColdOutreachGate ? { isMetaInstantGreeting: true } : {})
        } satisfies OutreachLeadsJob,
        {
          startAfter,
          retryLimit: 2,
          retryDelay: 20,
          expireInMinutes: 30
        }
      );

      delaySecondsList.push(delaySeconds);
    }

    logger.info(
      {
        tenantId,
        queuedCount: delaySecondsList.length,
        remainingDaily,
        isMetaInstantGreeting: bypassColdOutreachGate
      },
      'Enqueued automated WhatsApp outreach jobs'
    );

    return {
      queuedCount: delaySecondsList.length,
      delaySecondsList,
      whatsappConnected: eligibility.whatsappConnected,
      skillEnabled: eligibility.skillEnabled
    };
  }

  async discoverLeadsNow(
    tenantId: string,
    input: DiscoverLeadsInput
  ) {
    const sourceId = await leadRepository.resolveSourceIdByCode('DISCOVERY');
    if (sourceId === null) {
      throw AppError.internal('Discovery lead source is not seeded', 'LEAD_SOURCE_MISSING');
    }

    const quota = await consumeQuota(tenantId, 'leadScrapesUsed');
    if (!quota.allowed) {
      throw AppError.tooManyRequests(
        `Monthly lead discovery quota reached (${quota.used}/${quota.limit})`,
        'LEAD_SCRAPE_QUOTA_EXCEEDED'
      );
    }

    const places = await searchPlaces(input.category, input.city, input.limit);
    const insertedLeads = await leadRepository.createDiscoveredLeadsAndReturn(
      tenantId,
      sourceId,
      places
    );

    const outreachResult = await this.enqueueAutoOutreachForLeads(
      tenantId,
      insertedLeads.map((item) => item.id)
    );

    return {
      jobId: null as string | null,
      discoveredCount: places.length,
      savedCount: insertedLeads.length,
      duplicateCount: Math.max(0, places.length - insertedLeads.length),
      outreachQueuedCount: outreachResult.queuedCount,
      whatsappConnected: outreachResult.whatsappConnected,
      skillEnabled: outreachResult.skillEnabled,
      leads: insertedLeads
    };
  }

  async captureLead(tenantId: string, input: CaptureLeadInput) {
    const sourceId = await leadRepository.resolveSourceIdByCode(input.source);
    if (sourceId === null) {
      throw AppError.internal(`Lead source ${input.source} is missing`, 'LEAD_SOURCE_MISSING');
    }

    const contactName = input.name?.trim() || input.phone;
    const { lead, isNew } = await leadRepository.captureLeadWithDedup(
      tenantId,
      sourceId,
      {
        contactName,
        contactPhone: input.phone,
        notes: input.notes?.trim() || undefined,
        companyName: input.companyName?.trim() || undefined,
        city: input.city?.trim() || undefined
      }
    );

    if (!isNew) {
      const eligibility = await leadRepository.resolveOutreachEligibility(tenantId);
      return {
        lead,
        isNew: false,
        outreachQueued: false,
        outreachDelaySeconds: null as number | null,
        whatsappConnected: eligibility.whatsappConnected,
        skillEnabled: eligibility.skillEnabled
      };
    }

    const outreachResult = await this.startNewLeadAutomation(tenantId, lead.id, input.source, {
      reason: 'CAPTURED_NEW_LEAD'
    });
    invalidateDashboardSummaryCache(tenantId);

    return {
      lead,
      isNew: true,
      outreachQueued: outreachResult.queuedCount > 0,
      outreachDelaySeconds: outreachResult.delaySecondsList[0] ?? null,
      whatsappConnected: outreachResult.whatsappConnected,
      skillEnabled: outreachResult.skillEnabled
    };
  }

  async enqueueDiscover(
    tenantId: string,
    requestedByProfileId: string,
    input: DiscoverLeadsInput
  ): Promise<{ jobId: string | null }> {
    const jobId = await boss.send(
      LEAD_QUEUE_NAMES.DISCOVER,
      {
        tenantId,
        requestedByProfileId,
        category: input.category,
        city: input.city,
        limit: input.limit
      } satisfies DiscoverLeadsJob,
      {
        retryLimit: 2,
        retryDelay: 10,
        expireInMinutes: 15
      }
    );

    return { jobId };
  }

  async createManualLead(tenantId: string, input: CreateLeadInput) {
    const sourceId = await leadRepository.resolveSourceIdByCode('MANUAL');
    if (sourceId === null) {
      throw AppError.internal('Manual lead source is not seeded', 'LEAD_SOURCE_MISSING');
    }

    if (input.assignedProfileId) {
      const isMember = await leadRepository.verifyTenantMember(tenantId, input.assignedProfileId);
      if (!isMember) {
        throw AppError.badRequest(
          'Assigned profile is not a member of this tenant',
          'INVALID_ASSIGNED_PROFILE'
        );
      }
    }

    const { lead, isNew } = await leadRepository.captureLeadWithDedup(tenantId, sourceId, {
      contactName: input.contactName,
      contactPhone: input.contactPhone,
      companyName: input.companyName,
      city: input.city,
      assignedProfileId: input.assignedProfileId
    });

    if (isNew) {
      await this.startNewLeadAutomation(tenantId, lead.id, 'MANUAL', { reason: 'MANUAL_NEW_LEAD' });
      invalidateDashboardSummaryCache(tenantId);
    }

    return lead;
  }

  async listLeads(tenantId: string, query: ListLeadsQuery) {
    const pagination = normalizeCursorPagination(query.cursor, query.limit);
    const rows = await leadRepository.listLeadsCursor(tenantId, {
      cursor: pagination.cursor,
      limit: pagination.limit,
      status: query.status,
      hasPendingFollowUp: query.hasPendingFollowUp,
      closedToday: query.closedToday,
      sourceCode: query.sourceCode,
      search: query.search
    });
    const latestCalls = await this.latestAiCallsSafe(tenantId, rows.map((row) => row.id));
    const withCalls = rows.map((row) => ({ ...row, latestAiCall: latestCalls.get(row.id) ?? null }));
    return buildCursorPage(withCalls, pagination.limit);
  }

  async getLeadById(tenantId: string, leadId: string) {
    const lead = await leadRepository.findLeadByIdScoped(tenantId, leadId);
    if (!lead) {
      throw AppError.notFound('Lead not found', 'LEAD_NOT_FOUND');
    }
    const latestCalls = await this.latestAiCallsSafe(tenantId, [leadId]);
    return { ...lead, latestAiCall: latestCalls.get(leadId) ?? null };
  }

  private async latestAiCallsSafe(tenantId: string, leadIds: string[]) {
    try {
      return await voiceCallService.latestCallsForLeads(tenantId, leadIds);
    } catch (err) {
      logger.warn({ err, tenantId }, 'Latest AI call lookup failed');
      return new Map<string, AiVoiceCallRecord>();
    }
  }

  async updateLead(tenantId: string, leadId: string, input: UpdateLeadInput) {
    if (input.assignedProfileId) {
      const isMember = await leadRepository.verifyTenantMember(tenantId, input.assignedProfileId);
      if (!isMember) {
        throw AppError.badRequest(
          'Assigned profile is not a member of this tenant',
          'INVALID_ASSIGNED_PROFILE'
        );
      }
    }

    const previousStatus = input.status
      ? (await leadRepository.findLeadByIdScoped(tenantId, leadId))?.status ?? null
      : null;

    const updated = await leadRepository.updateLeadScoped(tenantId, leadId, input);
    if (!updated) {
      throw AppError.notFound('Lead not found', 'LEAD_NOT_FOUND');
    }

    if (
      input.status === 'WON' ||
      input.status === 'CONVERTED' ||
      input.status === 'LOST' ||
      input.status === 'QUALIFIED' ||
      input.status === 'HOT'
    ) {
      await leadFollowUpService.cancelFollowUpsForLead(
        tenantId,
        leadId,
        `STAGE_${input.status}`
      );
    } else if (
      input.status === 'FOLLOW_UP' &&
      !(await workflowEngine.hasActiveTrigger(tenantId, 'lead.created'))
    ) {
      await leadFollowUpService.scheduleFollowUpCadence(tenantId, leadId, {
        reason: 'OWNER_FOLLOW_UP_STAGE'
      });
    }

    if (input.status) {
      await emitLeadStatusEvents(tenantId, leadId, previousStatus, input.status, {
        source: 'OWNER_UPDATE'
      });
    }

    invalidateDashboardSummaryCache(tenantId);
    return updated;
  }

  async logLeadActivity(
    tenantId: string,
    profileId: string,
    leadId: string,
    input: LogLeadActivityInput
  ) {
    const nextStatus =
      input.outcome === 'ANSWERED_INTERESTED'
        ? 'QUALIFIED'
        : input.outcome === 'CLOSED_WON'
          ? 'WON'
          : input.outcome === 'CLOSED_LOST'
            ? 'LOST'
            : 'FOLLOW_UP';

    const parsedNextFollowUp = input.nextFollowUpAt
      ? new Date(input.nextFollowUpAt)
      : nextStatus === 'FOLLOW_UP'
        ? new Date(Date.now() + 2 * 60 * 60 * 1000)
        : null;

    const dealAmountPaise =
      typeof input.dealAmount === 'number'
        ? BigInt(Math.round(input.dealAmount * 100))
        : undefined;

    const previousStatus = (await leadRepository.findLeadByIdScoped(tenantId, leadId))?.status ?? null;

    const updated = await leadRepository.logCallActivityScoped({
      tenantId,
      leadId,
      profileId,
      outcome: input.outcome,
      nextStatus,
      notes: input.notes,
      nextFollowUpAt: parsedNextFollowUp,
      dealAmountPaise
    });

    if (!updated) {
      throw AppError.notFound('Lead not found', 'LEAD_NOT_FOUND');
    }

    const callData = {
      outcome: input.outcome,
      nextFollowUpAt: parsedNextFollowUp?.toISOString() ?? null,
      dealAmountPaise: dealAmountPaise?.toString() ?? null
    };
    const followUpViaWorkflow =
      nextStatus === 'FOLLOW_UP' && (await workflowEngine.hasActiveTrigger(tenantId, 'call.logged', callData));

    if (nextStatus === 'FOLLOW_UP' && !followUpViaWorkflow) {
      await leadFollowUpService.scheduleFollowUpCadence(tenantId, leadId, {
        startAt: parsedNextFollowUp ?? undefined,
        reason: input.outcome
      });
    } else {
      await leadFollowUpService.cancelFollowUpsForLead(
        tenantId,
        leadId,
        input.outcome
      );
    }

    await workflowEngine.emit(tenantId, 'call.logged', { leadId, data: callData });
    await emitLeadStatusEvents(tenantId, leadId, previousStatus, nextStatus, callData);

    invalidateDashboardSummaryCache(tenantId);
    return this.getLeadById(tenantId, leadId);
  }

  async enqueueOutreach(
    tenantId: string,
    input: OutreachInput
  ): Promise<{ jobId: string | null; queuedCount: number }> {
    const waCreds = extractWhatsAppClientCredentials(
      await universalIntegrations.getTenantCredentials(tenantId, 'whatsapp')
    );

    if (!waCreds) {
      throw AppError.badRequest(
        'Connected WhatsApp Business integration is required for outreach',
        'WHATSAPP_NOT_CONNECTED'
      );
    }

    const uniqueLeadIds = Array.from(new Set(input.leadIds));
    const jobId = await boss.send(
      LEAD_QUEUE_NAMES.OUTREACH,
      {
        tenantId,
        leadIds: uniqueLeadIds,
        isManualTrigger: true
      } satisfies OutreachLeadsJob,
      {
        retryLimit: 2,
        retryDelay: 15,
        expireInMinutes: 30
      }
    );

    return { jobId, queuedCount: uniqueLeadIds.length };
  }

  verifyMetaWebhook(query: MetaWebhookVerifyQuery): string {
    if (
      query['hub.mode'] === 'subscribe' &&
      query['hub.verify_token'] === env.META_WEBHOOK_VERIFY_TOKEN &&
      query['hub.challenge']
    ) {
      return query['hub.challenge'];
    }
    throw AppError.forbidden('Meta webhook verification failed', 'WEBHOOK_VERIFICATION_FAILED');
  }

  async handleMetaWebhookEvent(
    rawBody: Buffer | undefined,
    signatureHeader: string | undefined,
    payload: unknown
  ): Promise<{ accepted: true; enqueued: number }> {
    if (!rawBody || !verifyWebhookSignature(rawBody, signatureHeader, env.META_APP_SECRET)) {
      throw AppError.unauthorized('Invalid Meta webhook signature', 'INVALID_WEBHOOK_SIGNATURE');
    }

    const parsed = metaWebhookPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      return { accepted: true, enqueued: 0 };
    }

    let enqueued = 0;
    for (const entry of parsed.data.entry ?? []) {
      for (const change of entry.changes ?? []) {
        if (change.field !== 'leadgen' || !change.value?.leadgen_id) {
          continue;
        }
        const pageId = change.value.page_id ?? entry.id;
        if (!pageId) {
          continue;
        }

        const connection = await leadRepository.findMetaOAuthByExternalAccountId(pageId);
        if (!connection) {
          continue;
        }

        await boss.send(
          LEAD_QUEUE_NAMES.META_INGEST,
          {
            tenantId: connection.tenantId,
            oauthConnectionId: connection.id,
            pageId,
            leadgenId: change.value.leadgen_id,
            campaignId: change.value.campaign_id,
            adId: change.value.ad_id,
            formId: change.value.form_id
          } satisfies MetaLeadIngestJob,
          {
            retryLimit: 3,
            retryDelay: 10,
            expireInMinutes: 15
          }
        );
        enqueued += 1;
      }
    }

    return { accepted: true, enqueued };
  }
}

export const leadService = new LeadService();
