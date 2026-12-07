import crypto from 'node:crypto';
import { AppError } from '../utils/appError.js';
import { requestJson } from './httpClient.js';

export interface WhatsAppCredentials {
  phoneNumberId: string;
  accessToken: string;
}

interface WhatsAppSendResponse {
  messages?: Array<{
    id?: string;
  }>;
}

interface WhatsAppMediaUploadResponse {
  id?: string;
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  appSecret: string
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }

  const providedHex = signatureHeader.slice(7).trim();
  if (!/^[0-9a-fA-F]{64}$/.test(providedHex)) {
    return false;
  }

  const expectedHex = crypto
    .createHmac('sha256', appSecret)
    .update(rawBody)
    .digest('hex');

  const providedBuf = Buffer.from(providedHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export async function sendTextMessage(
  creds: WhatsAppCredentials,
  toPhone: string,
  bodyText: string
): Promise<{ externalMessageId: string }> {
  const recipientDigits = toPhone.replace(/^\+/, '');
  const endpoint = `https://graph.facebook.com/v21.0/${encodeURIComponent(creds.phoneNumberId)}/messages`;

  const response = await requestJson<WhatsAppSendResponse>(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${creds.accessToken}`
    },
    body: {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: recipientDigits,
      type: 'text',
      text: {
        preview_url: false,
        body: bodyText
      }
    },
    timeoutMs: 15000
  });

  const externalMessageId = response.messages?.[0]?.id;
  if (!externalMessageId) {
    throw AppError.badGateway(
      'WhatsApp Cloud API response missing message id',
      'WHATSAPP_SEND_FAILED'
    );
  }

  return { externalMessageId };
}

export async function uploadMedia(
  creds: WhatsAppCredentials,
  fileBuffer: Buffer,
  mimeType: string,
  filename: string
): Promise<{ mediaId: string }> {
  const endpoint = `https://graph.facebook.com/v21.0/${encodeURIComponent(creds.phoneNumberId)}/media`;
  const form = new FormData();
  const blob = new Blob([new Uint8Array(fileBuffer)], { type: mimeType });
  form.append('messaging_product', 'whatsapp');
  form.append('file', blob, filename);

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${creds.accessToken}`
    },
    body: form,
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw AppError.badGateway(
      `WhatsApp media upload failed with HTTP ${response.status}: ${errorText.slice(0, 200)}`,
      'WHATSAPP_MEDIA_UPLOAD_FAILED'
    );
  }

  const json = (await response.json()) as WhatsAppMediaUploadResponse;
  if (!json.id) {
    throw AppError.badGateway(
      'WhatsApp media upload response missing id',
      'WHATSAPP_MEDIA_UPLOAD_FAILED'
    );
  }

  return { mediaId: json.id };
}

export async function sendDocumentMessage(
  creds: WhatsAppCredentials,
  toPhone: string,
  mediaId: string,
  filename: string,
  caption: string
): Promise<{ externalMessageId: string }> {
  const recipientDigits = toPhone.replace(/^\+/, '');
  const endpoint = `https://graph.facebook.com/v21.0/${encodeURIComponent(creds.phoneNumberId)}/messages`;

  const response = await requestJson<WhatsAppSendResponse>(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${creds.accessToken}`
    },
    body: {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: recipientDigits,
      type: 'document',
      document: {
        id: mediaId,
        filename,
        caption
      }
    },
    timeoutMs: 15000
  });

  const externalMessageId = response.messages?.[0]?.id;
  if (!externalMessageId) {
    throw AppError.badGateway(
      'WhatsApp document message response missing message id',
      'WHATSAPP_SEND_FAILED'
    );
  }

  return { externalMessageId };
}
