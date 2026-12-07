import { z } from 'zod';
import type { EnginePieceDefinition } from './types.js';

export const slackPiece: EnginePieceDefinition = {
  appKey: 'slack',
  displayName: 'Slack',
  description: 'Post team alerts, daily summaries, and deal updates to Slack channels.',
  category: 'COMMUNICATION',
  authType: 'OAUTH2',
  authUrl: 'https://slack.com/oauth/v2/authorize',
  tokenUrl: 'https://slack.com/api/oauth.v2.access',
  scopes: ['channels:read', 'chat:write', 'groups:read', 'users:read'],
  resolveAccountInfo: async (accessToken) => {
    try {
      const res = await fetch('https://slack.com/api/auth.test', {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(8000)
      });
      if (res.ok) {
        const data = (await res.json()) as { team_id?: string; team?: string; user?: string };
        return {
          externalAccountId: data.team_id ?? 'slack_team',
          accountLabel: data.team ?? data.user ?? 'Slack Workspace'
        };
      }
    } catch {
      return { externalAccountId: 'slack_team', accountLabel: 'Slack Workspace' };
    }
    return { externalAccountId: 'slack_team', accountLabel: 'Slack Workspace' };
  },
  actions: [
    {
      key: 'post_message',
      name: 'Post Channel Message',
      description: 'Send a message to a Slack channel.',
      inputSchema: z.object({
        channel: z.string().trim().min(1),
        text: z.string().trim().min(1).max(3000)
      }),
      execute: async (input, credentials) => {
        if (!credentials.accessToken) throw new Error('Missing Slack access token');
        const res = await fetch('https://slack.com/api/chat.postMessage', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${credentials.accessToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            channel: input['channel'],
            text: input['text']
          }),
          signal: AbortSignal.timeout(10000)
        });
        const data = (await res.json()) as { ok?: boolean; error?: string };
        if (!data.ok) throw new Error(`Slack error: ${data.error ?? 'Unknown error'}`);
        return data as Record<string, unknown>;
      }
    }
  ]
};

export const telegramBotPiece: EnginePieceDefinition = {
  appKey: 'telegram_bot',
  displayName: 'Telegram Bot',
  description: 'Send instant notifications and customer updates via Telegram Bot.',
  category: 'COMMUNICATION',
  authType: 'SECRET_TEXT',
  credentialFields: [
    {
      key: 'apiKey',
      label: 'Bot Token',
      required: true,
      secret: true,
      placeholder: '123456:ABC-DEF...'
    },
    {
      key: 'defaultChatId',
      label: 'Default Chat ID (Optional)',
      required: false,
      placeholder: '-100123456789'
    }
  ],
  actions: [
    {
      key: 'send_message',
      name: 'Send Telegram Message',
      description: 'Send a text message to a Telegram chat or channel via Bot Token.',
      inputSchema: z.object({
        chatId: z.string().trim().min(1).optional(),
        text: z.string().trim().min(1).max(4000)
      }),
      execute: async (input, credentials) => {
        const token = credentials.apiKey ?? credentials.accessToken;
        const chatId =
          (typeof input['chatId'] === 'string' && input['chatId']) ||
          (typeof credentials.metadata['defaultChatId'] === 'string'
            ? credentials.metadata['defaultChatId']
            : '');
        if (!token || !chatId) {
          throw new Error('Telegram Bot Token and chatId are required');
        }
        const res = await fetch(
          `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: chatId,
              text: String(input['text'])
            }),
            signal: AbortSignal.timeout(10000)
          }
        );
        const data = (await res.json()) as { ok?: boolean; description?: string };
        if (!data.ok) throw new Error(`Telegram error: ${data.description ?? 'Unknown error'}`);
        return data as Record<string, unknown>;
      }
    }
  ]
};
