import { z } from 'zod';
import type { EnginePieceDefinition } from './types.js';

async function fetchGoogleJson<T>(
  url: string,
  accessToken: string,
  options?: { method?: 'GET' | 'POST'; body?: unknown }
): Promise<T> {
  const res = await fetch(url, {
    method: options?.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(options?.body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(12000)
  });

  const raw = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`Google API HTTP ${res.status}: ${raw.slice(0, 200)}`);
  }
  return raw ? (JSON.parse(raw) as T) : ({} as T);
}

async function resolveGoogleAccount(accessToken: string) {
  try {
    const info = await fetchGoogleJson<{ email?: string; name?: string; sub?: string }>(
      'https://www.googleapis.com/oauth2/v3/userinfo',
      accessToken
    );
    return {
      externalAccountId: info.sub ?? info.email ?? 'google_user',
      accountLabel: info.email ?? info.name ?? 'Google Account'
    };
  } catch {
    return {
      externalAccountId: 'google_user',
      accountLabel: 'Google Account'
    };
  }
}

export const gmailPiece: EnginePieceDefinition = {
  appKey: 'gmail',
  displayName: 'Gmail',
  description: 'Send emails, reply to inquiries, and search inbox threads via Gmail.',
  category: 'COMMUNICATION',
  authType: 'OAUTH2',
  authUrl: 'https://accounts.google.com/o/oauth2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  scopes: [
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.compose',
    'email'
  ],
  extraAuthParams: {
    access_type: 'offline',
    prompt: 'consent'
  },
  resolveAccountInfo: resolveGoogleAccount,
  actions: [
    {
      key: 'send_email',
      name: 'Send Email',
      description: 'Send an email through connected Gmail account.',
      requiresApproval: true,
      inputSchema: z.object({
        to: z.string().email(),
        subject: z.string().trim().min(1).max(200),
        body: z.string().trim().min(1).max(8000)
      }),
      execute: async (input, credentials) => {
        if (!credentials.accessToken) throw new Error('Missing Gmail access token');
        const mimeMessage = [
          `To: ${String(input['to'])}`,
          `Subject: ${String(input['subject'])}`,
          'Content-Type: text/plain; charset="UTF-8"',
          '',
          String(input['body'])
        ].join('\r\n');
        const raw = Buffer.from(mimeMessage, 'utf8').toString('base64url');
        return fetchGoogleJson<Record<string, unknown>>(
          'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
          credentials.accessToken,
          { method: 'POST', body: { raw } }
        );
      }
    },
    {
      key: 'search_emails',
      name: 'Search Emails',
      description: 'Search recent messages in connected Gmail inbox.',
      inputSchema: z.object({
        query: z.string().trim().min(1).max(200),
        maxResults: z.number().int().min(1).max(20).optional()
      }),
      execute: async (input, credentials) => {
        if (!credentials.accessToken) throw new Error('Missing Gmail access token');
        const maxResults = Number(input['maxResults'] ?? 5);
        const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(String(input['query']))}&maxResults=${maxResults}`;
        return fetchGoogleJson<Record<string, unknown>>(url, credentials.accessToken);
      }
    }
  ]
};

export const googleSheetsPiece: EnginePieceDefinition = {
  appKey: 'google_sheets',
  displayName: 'Google Sheets',
  description: 'Create spreadsheets, append leads or orders, and read sheet rows.',
  category: 'PRODUCTIVITY',
  authType: 'OAUTH2',
  authUrl: 'https://accounts.google.com/o/oauth2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  scopes: [
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/drive.readonly',
    'email'
  ],
  extraAuthParams: {
    access_type: 'offline',
    prompt: 'consent'
  },
  resolveAccountInfo: resolveGoogleAccount,
  actions: [
    {
      key: 'create_spreadsheet',
      name: 'Create Spreadsheet',
      description: 'Create a new Google Spreadsheet with a title.',
      inputSchema: z.object({
        title: z.string().trim().min(1).max(160)
      }),
      execute: async (input, credentials) => {
        if (!credentials.accessToken) throw new Error('Missing Google Sheets access token');
        return fetchGoogleJson<Record<string, unknown>>(
          'https://sheets.googleapis.com/v4/spreadsheets',
          credentials.accessToken,
          {
            method: 'POST',
            body: { properties: { title: String(input['title']) } }
          }
        );
      }
    },
    {
      key: 'append_row',
      name: 'Append Sheet Row',
      description: 'Append values as a new row to a Google Sheet.',
      inputSchema: z.object({
        spreadsheetId: z.string().trim().min(5),
        range: z.string().trim().min(1).default('Sheet1!A:Z'),
        values: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1)
      }),
      execute: async (input, credentials) => {
        if (!credentials.accessToken) throw new Error('Missing Google Sheets access token');
        const spreadsheetId = encodeURIComponent(String(input['spreadsheetId']));
        const range = encodeURIComponent(String(input['range'] ?? 'Sheet1!A:Z'));
        return fetchGoogleJson<Record<string, unknown>>(
          `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}:append?valueInputOption=USER_ENTERED`,
          credentials.accessToken,
          {
            method: 'POST',
            body: { values: [input['values']] }
          }
        );
      }
    }
  ]
};

export const googleDrivePiece: EnginePieceDefinition = {
  appKey: 'google_drive',
  displayName: 'Google Drive',
  description: 'List files, create folders, and organize business documents on Google Drive.',
  category: 'PRODUCTIVITY',
  authType: 'OAUTH2',
  authUrl: 'https://accounts.google.com/o/oauth2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  scopes: ['https://www.googleapis.com/auth/drive', 'email'],
  extraAuthParams: {
    access_type: 'offline',
    prompt: 'consent'
  },
  resolveAccountInfo: resolveGoogleAccount,
  actions: [
    {
      key: 'list_files',
      name: 'List Drive Files',
      description: 'Search or list recent files stored in Google Drive.',
      inputSchema: z.object({
        query: z.string().trim().optional(),
        pageSize: z.number().int().min(1).max(25).optional()
      }),
      execute: async (input, credentials) => {
        if (!credentials.accessToken) throw new Error('Missing Google Drive access token');
        const params = new URLSearchParams({
          pageSize: String(input['pageSize'] ?? 10),
          fields: 'files(id,name,mimeType,webViewLink,modifiedTime)'
        });
        if (typeof input['query'] === 'string' && input['query'].trim()) {
          params.set('q', `name contains '${input['query'].trim().replace(/'/g, "\\'")}' and trashed = false`);
        }
        return fetchGoogleJson<Record<string, unknown>>(
          `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
          credentials.accessToken
        );
      }
    }
  ]
};
