import { env } from '../config/env.js';
import { AppError } from '../utils/appError.js';
import { requestJson } from './httpClient.js';

interface Fast2SmsResponse {
  return?: boolean;
  message?: string[] | string;
}

function extractIndianLocalNumber(phoneE164: string): string {
  const digits = phoneE164.replace(/\D/g, '');
  const localNumber = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;

  if (!/^[6-9]\d{9}$/.test(localNumber)) {
    throw AppError.badRequest('Invalid Indian mobile number for DLT SMS', 'INVALID_PHONE');
  }

  return localNumber;
}

async function sendDltTemplateSms(
  phoneE164: string,
  templateId: string,
  variablesValues: string
): Promise<void> {
  const localNumber = extractIndianLocalNumber(phoneE164);

  const response = await requestJson<Fast2SmsResponse>('https://www.fast2sms.com/dev/bulkV2', {
    method: 'POST',
    headers: {
      authorization: env.FAST2SMS_API_KEY
    },
    body: {
      route: 'dlt',
      sender_id: env.FAST2SMS_SENDER_ID,
      message: templateId,
      variables_values: variablesValues,
      flash: 0,
      numbers: localNumber
    },
    timeoutMs: 10000
  });

  if (response.return !== true) {
    throw AppError.badGateway('Fast2SMS DLT dispatch failed', 'FAST2SMS_FAILED');
  }
}

export async function sendOtpSms(phoneE164: string, otp: string): Promise<void> {
  await sendDltTemplateSms(phoneE164, env.FAST2SMS_OTP_TEMPLATE_ID, otp);
}

export async function sendRecoveryReminderSms(
  toPhone: string,
  variablesValues: string
): Promise<void> {
  await sendDltTemplateSms(toPhone, env.FAST2SMS_RECOVERY_TEMPLATE_ID, variablesValues);
}
