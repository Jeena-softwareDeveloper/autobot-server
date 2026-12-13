import { createTool } from '@mastra/core/tools';
import { google } from 'googleapis';
import { z } from 'zod';
import { createPendingAction } from '../../domain/pending';
import { errorMessage } from '../../lib/errors';
import { getApp } from '../../registry/appRegistry';
import { actionPreviewWidget, connectAppWidget } from '../../registry/widgets';
import { getAuthenticatedGoogleClient, isGoogleConnected } from '../../services/googleOAuthService';
import { chatTurn, emit } from './context';

function encodeRawEmail(params: {
  to: string;
  subject: string;
  body: string;
  html?: boolean;
  from?: string | null;
}): string {
  const contentType = params.html ? 'text/html; charset=UTF-8' : 'text/plain; charset=UTF-8';
  const lines = [
    `To: ${params.to}`,
    params.from ? `From: ${params.from}` : null,
    `Subject: ${params.subject}`,
    'MIME-Version: 1.0',
    `Content-Type: ${contentType}`,
    '',
    params.body
  ].filter((line): line is string => line !== null);
  return Buffer.from(lines.join('\r\n'))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export const gmailSendMessage = createTool({
  id: 'gmailSendMessage',
  description:
    'Send a plain or HTML email via Gmail (gmail.send scope). ' +
    'ALWAYS call first with confirmed=false to show an approval card; only set confirmed=true after the owner explicitly confirms in chat. ' +
    'If Google is not connected, shows a 1-tap Connect Google card.',
  inputSchema: z.object({
    to: z.string().email(),
    subject: z.string().min(1),
    body: z.string().min(1),
    html: z.boolean().default(false),
    confirmed: z
      .boolean()
      .default(false)
      .describe('Must be true only after the owner explicitly confirms sending this email')
  }),
  execute: async (input, context) => {
    const turn = chatTurn(context);
    try {
      if (!(await isGoogleConnected(turn.tenantId))) {
        const app = (await getApp('google', turn.tenantId))!;
        emit(turn, connectAppWidget(app, { requestedGoal: `Send email to ${input.to}` }));
        return {
          status: 'NEEDS_CONNECTION',
          message: 'Google Workspace is not connected. A Connect Google card is shown.'
        };
      }

      const app = (await getApp('google', turn.tenantId))!;
      const action = app.actions.find((a) => a.key === 'send_gmail') ?? {
        key: 'send_gmail',
        name: 'Send Gmail message',
        description: '',
        requiresApproval: true,
        props: {}
      };

      if (!input.confirmed) {
        const pendingActionId = await createPendingAction({
          tenantId: turn.tenantId,
          profileId: turn.profileId,
          appKey: 'google',
          actionKey: 'send_gmail',
          inputs: {
            to: input.to,
            subject: input.subject,
            body: input.body,
            html: input.html
          },
          summaryTitle: `Send email to ${input.to}: ${input.subject}`
        });
        emit(
          turn,
          actionPreviewWidget({
            app,
            action,
            inputs: {
              to: input.to,
              subject: input.subject,
              body: input.body,
              html: input.html
            },
            pendingActionId,
            summaryTitle: `Send email to ${input.to}: ${input.subject}`
          }),
          ['TASKS_HUB']
        );
        return {
          status: 'NEEDS_CONFIRMATION',
          pendingActionId,
          message:
            'Email is ready for approval. Do not claim it was sent. Wait for the owner to confirm, then call again with confirmed=true.'
        };
      }

      const auth = await getAuthenticatedGoogleClient(turn.tenantId);
      const gmail = google.gmail({ version: 'v1', auth });
      const profile = await gmail.users.getProfile({ userId: 'me' }).catch(() => null);
      const from = profile?.data.emailAddress ?? null;
      const raw = encodeRawEmail({
        to: input.to,
        subject: input.subject,
        body: input.body,
        html: input.html,
        from
      });
      const sent = await gmail.users.messages.send({
        userId: 'me',
        requestBody: { raw }
      });

      emit(
        turn,
        actionPreviewWidget({
          app,
          action,
          inputs: {
            to: input.to,
            subject: input.subject,
            body: input.body,
            html: input.html
          },
          executed: true,
          result: { messageId: sent.data.id, threadId: sent.data.threadId },
          summaryTitle: `Sent to ${input.to}: ${input.subject}`
        })
      );

      return {
        status: 'SENT',
        messageId: sent.data.id,
        threadId: sent.data.threadId
      };
    } catch (error) {
      return { status: 'ERROR', message: errorMessage(error) };
    }
  }
});
