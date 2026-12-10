import type PgBoss from 'pg-boss';
import { devFixedOtp, env } from '../config/env.js';
import { logger } from '../config/logger.js';
import type { OtpDispatchJob } from '../config/queue.js';
import { sendOtpSms } from '../integrations/fast2smsClient.js';

export async function processOtpDispatchJobs(
  jobs: PgBoss.Job<OtpDispatchJob>[]
): Promise<void> {
  for (const job of jobs) {
    const { sessionId, profileId, phone, otp } = job.data;
    if (env.NODE_ENV !== 'production' && devFixedOtp) {
      logger.info({ jobId: job.id, sessionId, profileId }, 'OTP dispatch skipped in dev fixed-OTP mode');
      continue;
    }
    await sendOtpSms(phone, otp);
    logger.info({ jobId: job.id, sessionId, profileId }, 'OTP SMS dispatched');
  }
}
