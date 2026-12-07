import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';

export interface AppEmailPayload {
  to: string;
  subject: string;
  text: string;
  html: string;
}

function createSmtpTransporter() {
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) {
    return null;
  }

  const secure = env.SMTP_SECURE
    ? env.SMTP_SECURE === 'true'
    : env.SMTP_PORT === 465;

  return nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure,
    auth: {
      user: env.SMTP_USER,
      pass: env.SMTP_PASS
    }
  });
}

export async function sendAppEmail(payload: AppEmailPayload): Promise<boolean> {
  const transporter = createSmtpTransporter();
  if (!transporter || !env.SMTP_USER) {
    logger.info(
      { to: payload.to, subject: payload.subject },
      'SMTP not configured; skipping outbound email'
    );
    return false;
  }

  const from = env.MAIL_FROM || `Jeenora AI <${env.SMTP_USER}>`;
  await transporter.sendMail({
    from,
    to: payload.to,
    subject: payload.subject,
    text: payload.text,
    html: payload.html
  });

  return true;
}

export async function verifySmtpConnection(): Promise<boolean> {
  const transporter = createSmtpTransporter();
  if (!transporter) {
    return false;
  }
  await transporter.verify();
  return true;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export async function sendVerificationCodeEmail(params: {
  to: string;
  name: string;
  code: string;
}): Promise<void> {
  const safeName = params.name.trim() || 'there';
  const htmlName = escapeHtml(safeName);
  const htmlTo = escapeHtml(params.to);
  const spacedCode = params.code.split('').join(' ');
  const year = new Date().getFullYear();

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Jeenora AI Verification Code</title>
</head>
<body style="margin:0;padding:0;background-color:#F1F5F9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F1F5F9;padding:36px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:520px;background-color:#FFFFFF;border-radius:16px;border:1px solid #E2E8F0;overflow:hidden;box-shadow:0 4px 20px rgba(15,23,42,0.05);">
          <!-- Top Accent Bar -->
          <tr>
            <td style="height:4px;background-color:#0052CC;background:linear-gradient(90deg,#0052CC 0%,#16A34A 50%,#EA580C 100%);font-size:0;line-height:0;">&nbsp;</td>
          </tr>

          <!-- Brand Header -->
          <tr>
            <td style="padding:28px 32px 20px;border-bottom:1px solid #F1F5F9;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td align="left" style="vertical-align:middle;">
                    <span style="font-size:20px;font-weight:800;letter-spacing:0.6px;color:#0052CC;">JEEN</span><span style="font-size:20px;font-weight:800;letter-spacing:0.6px;color:#16A34A;">O</span><span style="font-size:20px;font-weight:800;letter-spacing:0.6px;color:#EA580C;">RA</span>
                    <span style="font-size:15px;font-weight:700;color:#0F172A;margin-left:4px;">AI</span>
                  </td>
                  <td align="right" style="vertical-align:middle;">
                    <span style="display:inline-block;background-color:#EFF6FF;color:#0052CC;font-size:11px;font-weight:700;padding:5px 10px;border-radius:999px;letter-spacing:0.3px;">SECURITY CODE</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main Body -->
          <tr>
            <td style="padding:30px 32px 24px;">
              <h1 style="margin:0 0 10px;font-size:21px;font-weight:700;line-height:28px;color:#0F172A;">
                Verify your sign-in request
              </h1>
              <p style="margin:0 0 22px;font-size:14.5px;line-height:22px;color:#475569;">
                Hi <strong style="color:#0F172A;">${htmlName}</strong>, use the 6-digit one-time passcode below to securely sign in to your <strong style="color:#0F172A;">Jeenora AI</strong> workspace.
              </p>

              <!-- OTP Box -->
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F8FAFC;border:1.5px solid #CBD5E1;border-radius:14px;">
                <tr>
                  <td align="center" style="padding:22px 16px;">
                    <div style="font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:#64748B;margin-bottom:8px;">
                      One-Time Verification Code
                    </div>
                    <div style="font-family:'SF Mono',SFMono-Regular,Consolas,'Liberation Mono',Menlo,monospace;font-size:34px;font-weight:800;letter-spacing:8px;color:#0052CC;line-height:42px;">
                      ${params.code}
                    </div>
                    <div style="margin-top:12px;">
                      <span style="display:inline-block;background-color:#DCFCE7;color:#15803D;font-size:11.5px;font-weight:600;padding:4px 10px;border-radius:999px;">
                        Valid for 10 minutes
                      </span>
                    </div>
                  </td>
                </tr>
              </table>

              <!-- Account & Security Note -->
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:20px;background-color:#FFFBEB;border:1px solid #FDE68A;border-radius:10px;">
                <tr>
                  <td style="padding:12px 14px;font-size:12.5px;line-height:18px;color:#92400E;">
                    <strong>Security Notice:</strong> Never share this code with anyone. Jeenora AI staff will never ask you for your OTP over phone, WhatsApp, or email. If you didn&apos;t request this code, you can safely ignore this message.
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:18px 32px 24px;background-color:#F8FAFC;border-top:1px solid #E2E8F0;">
              <p style="margin:0 0 4px;font-size:12px;font-weight:600;color:#475569;">
                Jeenora AI — Intelligent Business OS
              </p>
              <p style="margin:0;font-size:11.5px;line-height:17px;color:#94A3B8;">
                Sent to ${htmlTo} &middot; &copy; ${year} Jeenora AI. Automated security email, replies are not monitored.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  await sendAppEmail({
    to: params.to,
    subject: `${params.code} is your Jeenora AI verification code`,
    text: `Hi ${safeName},\n\nYour Jeenora AI 6-digit verification code is: ${spacedCode}\n\nValid for 10 minutes.\n\nSecurity Notice: Never share this code with anyone. If you did not request this, you can safely ignore this email.\n\n— Jeenora AI`,
    html
  });
}
