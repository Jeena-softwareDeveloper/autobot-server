import type PgBoss from 'pg-boss';
import { logger } from '../config/logger.js';
import {
  boss,
  QUEUE_NAMES,
  type KnowledgeIngestJob,
  type OtpDispatchJob
} from '../config/queue.js';
import {
  BILLING_QUEUE_NAMES,
  type DispatchInvoiceJob
} from '../modules/billing/billing.service.js';
import { processDispatchInvoiceJobs } from '../modules/billing/billing.worker.js';
import { INBOX_QUEUE_NAMES, type AiReplyJob } from '../modules/inbox/inbox.service.js';
import { processInboxAiReplyJobs } from '../modules/inbox/inbox.worker.js';
import {
  LEAD_QUEUE_NAMES,
  type DiscoverLeadsJob,
  type MetaLeadIngestJob,
  type OutreachLeadsJob
} from '../modules/leads/lead.service.js';
import {
  LEAD_FOLLOW_UP_QUEUE,
  leadFollowUpService,
  type FollowUpLeadJob
} from '../modules/leads/leadFollowUp.service.js';
import {
  processDiscoverLeadsJobs,
  processMetaLeadIngestJobs,
  processOutreachLeadsJobs
} from '../modules/leads/lead.worker.js';
import {
  RECOVERY_QUEUE_NAMES,
  type SendPaymentLinkJob,
  type SendReceiptJob
} from '../modules/recovery/recovery.service.js';
import {
  processDailyRecoverySweepJobs,
  processSendPaymentLinkJobs,
  processSendReceiptJobs
} from '../modules/recovery/recovery.worker.js';
import { processKnowledgeIngestJobs } from './knowledge.worker.js';
import { processOtpDispatchJobs } from './otp.worker.js';
import {
  AUTOMATION_QUEUE_NAMES,
  processAutomationPollSweepJobs,
  scheduleAutomationPollingSweep
} from '../modules/engine/automationEngine.js';
import { jeenuRepository } from '../modules/jeenu/jeenu.repository.js';
import { AUTOPILOT_QUEUE_NAMES, autopilotService } from '../modules/autopilot/autopilot.service.js';
import { WORKFLOW_QUEUE_NAMES, type WorkflowStepJob } from '../modules/workflows/workflow.types.js';
import { workflowEngine } from '../modules/workflows/workflowEngine.js';

const CHAT_HISTORY_PRUNE_QUEUE = 'jeenu.chat.history.prune';
const CHAT_DAILY_RESET_QUEUE = 'jeenu.chat.daily.reset';

async function registerWorkerPool<T>(
  queueName: string,
  concurrency: number,
  options: PgBoss.WorkOptions,
  handler: PgBoss.WorkHandler<T>
): Promise<void> {
  for (let i = 0; i < concurrency; i += 1) {
    await boss.work<T>(queueName, options, handler);
  }
}

export async function registerWorkers(): Promise<void> {
  const stageQueues = [
    LEAD_QUEUE_NAMES.DISCOVER,
    LEAD_QUEUE_NAMES.OUTREACH,
    LEAD_QUEUE_NAMES.META_INGEST,
    LEAD_FOLLOW_UP_QUEUE,
    INBOX_QUEUE_NAMES.AI_REPLY,
    BILLING_QUEUE_NAMES.DISPATCH_INVOICE,
    RECOVERY_QUEUE_NAMES.DAILY_SWEEP,
    RECOVERY_QUEUE_NAMES.SEND_PAYMENT_LINK,
    RECOVERY_QUEUE_NAMES.SEND_RECEIPT,
    AUTOMATION_QUEUE_NAMES.POLL_SWEEP,
    CHAT_HISTORY_PRUNE_QUEUE,
    CHAT_DAILY_RESET_QUEUE,
    WORKFLOW_QUEUE_NAMES.STEP,
    WORKFLOW_QUEUE_NAMES.SCHEDULE_SWEEP,
    AUTOPILOT_QUEUE_NAMES.SWEEP
  ];

  for (const queueName of stageQueues) {
    await boss.createQueue(queueName);
  }

  await Promise.all([
    registerWorkerPool<OtpDispatchJob>(
      QUEUE_NAMES.OTP_DISPATCH,
      2,
      { batchSize: 1, pollingIntervalSeconds: 1 },
      processOtpDispatchJobs
    ),
    registerWorkerPool<KnowledgeIngestJob>(
      QUEUE_NAMES.KNOWLEDGE_INGEST,
      1,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      processKnowledgeIngestJobs
    ),
    registerWorkerPool<DiscoverLeadsJob>(
      LEAD_QUEUE_NAMES.DISCOVER,
      1,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      processDiscoverLeadsJobs
    ),
    registerWorkerPool<MetaLeadIngestJob>(
      LEAD_QUEUE_NAMES.META_INGEST,
      1,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      processMetaLeadIngestJobs
    ),
    registerWorkerPool<OutreachLeadsJob>(
      LEAD_QUEUE_NAMES.OUTREACH,
      1,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      processOutreachLeadsJobs
    ),
    registerWorkerPool<FollowUpLeadJob>(
      LEAD_FOLLOW_UP_QUEUE,
      1,
      { batchSize: 2, pollingIntervalSeconds: 5 },
      (jobs) => leadFollowUpService.processFollowUpJobs(jobs)
    ),
    registerWorkerPool<AiReplyJob>(
      INBOX_QUEUE_NAMES.AI_REPLY,
      2,
      { batchSize: 1, pollingIntervalSeconds: 1 },
      processInboxAiReplyJobs
    ),
    registerWorkerPool<DispatchInvoiceJob>(
      BILLING_QUEUE_NAMES.DISPATCH_INVOICE,
      1,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      processDispatchInvoiceJobs
    ),
    registerWorkerPool<Record<string, unknown>>(
      RECOVERY_QUEUE_NAMES.DAILY_SWEEP,
      1,
      { batchSize: 1, pollingIntervalSeconds: 5 },
      processDailyRecoverySweepJobs
    ),
    registerWorkerPool<SendPaymentLinkJob>(
      RECOVERY_QUEUE_NAMES.SEND_PAYMENT_LINK,
      1,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      processSendPaymentLinkJobs
    ),
    registerWorkerPool<SendReceiptJob>(
      RECOVERY_QUEUE_NAMES.SEND_RECEIPT,
      1,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      processSendReceiptJobs
    ),
    registerWorkerPool<Record<string, unknown>>(
      AUTOMATION_QUEUE_NAMES.POLL_SWEEP,
      1,
      { batchSize: 1, pollingIntervalSeconds: 5 },
      processAutomationPollSweepJobs
    ),
    registerWorkerPool<Record<string, unknown>>(
      CHAT_HISTORY_PRUNE_QUEUE,
      1,
      { batchSize: 1, pollingIntervalSeconds: 15 },
      async () => {
        const res = await jeenuRepository.pruneExpiredChatHistory(undefined, true);
        if (res.deletedMessages > 0 || res.deletedSessions > 0) {
          logger.info(res, 'Pruned expired (>2 days) Jeenu chat history');
        }
      }
    ),
    registerWorkerPool<Record<string, unknown>>(
      CHAT_DAILY_RESET_QUEUE,
      1,
      { batchSize: 1, pollingIntervalSeconds: 15 },
      async () => {
        const archivedSessions = await jeenuRepository.rolloverAllChatDays();
        logger.info({ archivedSessions }, 'Jeenu daily chat reset (00:00 IST)');
      }
    ),
    registerWorkerPool<WorkflowStepJob>(
      WORKFLOW_QUEUE_NAMES.STEP,
      2,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      (jobs) => workflowEngine.processStepJobs(jobs)
    ),
    registerWorkerPool<Record<string, unknown>>(
      WORKFLOW_QUEUE_NAMES.SCHEDULE_SWEEP,
      1,
      { batchSize: 1, pollingIntervalSeconds: 10 },
      (jobs) => workflowEngine.processScheduleSweepJobs(jobs)
    ),
    registerWorkerPool<Record<string, unknown>>(
      AUTOPILOT_QUEUE_NAMES.SWEEP,
      1,
      { batchSize: 1, pollingIntervalSeconds: 10 },
      (jobs) => autopilotService.processSweepJobs(jobs)
    )
  ]);

  await boss.schedule(RECOVERY_QUEUE_NAMES.DAILY_SWEEP, '30 4 * * *', {}, { tz: 'UTC' });
  await boss.schedule(CHAT_HISTORY_PRUNE_QUEUE, '15 * * * *', {}, { tz: 'UTC' });
  await boss.schedule(CHAT_DAILY_RESET_QUEUE, '0 0 * * *', {}, { tz: 'Asia/Kolkata' });
  await boss.schedule(WORKFLOW_QUEUE_NAMES.SCHEDULE_SWEEP, '*/15 * * * *', {}, { tz: 'Asia/Kolkata' });
  await boss.schedule(AUTOPILOT_QUEUE_NAMES.SWEEP, '7,22,37,52 * * * *', {}, { tz: 'Asia/Kolkata' });
  await scheduleAutomationPollingSweep();

  logger.info('Registered pg-boss background workers and daily recovery schedule');
}
