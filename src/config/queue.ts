import PgBoss from 'pg-boss';
import { env } from './env.js';
import { logger } from './logger.js';

export const QUEUE_NAMES = {
  OTP_DISPATCH: 'otp.dispatch',
  KNOWLEDGE_INGEST: 'knowledge.ingest'
} as const;

export type OtpDispatchJob = {
  sessionId: string;
  profileId: string;
  phone: string;
  otp: string;
};

export type KnowledgeIngestJob = {
  tenantId: string;
  documentId: string;
};

const queueConnectionString = env.DIRECT_URL ?? env.DATABASE_URL;

export const boss = new PgBoss({
  connectionString: queueConnectionString,
  ...(queueConnectionString.includes('sslmode=require')
    ? { ssl: { rejectUnauthorized: false } }
    : {})
});

let queueReady = false;

boss.on('error', (err) => {
  logger.error({ err }, 'pg-boss error');
});

export async function initQueue(): Promise<void> {
  await boss.start();
  await boss.createQueue(QUEUE_NAMES.OTP_DISPATCH);
  await boss.createQueue(QUEUE_NAMES.KNOWLEDGE_INGEST);
  queueReady = true;
}

export async function stopQueue(): Promise<void> {
  if (!queueReady) {
    return;
  }
  queueReady = false;
  await boss.stop({ graceful: true, timeout: 10000 });
}

export function isQueueReady(): boolean {
  return queueReady;
}

export async function enqueueOtpDispatch(payload: OtpDispatchJob): Promise<string | null> {
  return boss.send(QUEUE_NAMES.OTP_DISPATCH, payload, {
    retryLimit: 3,
    retryDelay: 5,
    expireInMinutes: 5
  });
}

export async function enqueueKnowledgeIngest(payload: KnowledgeIngestJob): Promise<string | null> {
  return boss.send(QUEUE_NAMES.KNOWLEDGE_INGEST, payload, {
    retryLimit: 3,
    retryDelay: 15,
    expireInMinutes: 30
  });
}
