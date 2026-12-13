import { createTool } from '@mastra/core/tools';
import { google } from 'googleapis';
import { z } from 'zod';
import { errorMessage } from '../../lib/errors';
import { formatIst } from '../../lib/ist';
import { connectAppWidget } from '../../registry/widgets';
import { getApp } from '../../registry/appRegistry';
import {
  getAuthenticatedGoogleClient,
  getGoogleSpreadsheetId,
  isGoogleConnected,
  setGoogleSpreadsheetId
} from '../../services/googleOAuthService';
import { chatTurn, emit } from './context';

const HEADERS = ['Name', 'Phone', 'Source', 'Notes', 'Timestamp'] as const;

export const googleSheetsLeadSync = createTool({
  id: 'googleSheetsLeadSync',
  description:
    'Create a Google Spreadsheet for leads (or reuse the tenant sheet) and append rows with columns ' +
    'Name, Phone, Source, Notes, Timestamp. Uses drive.file scope only. ' +
    'If Google is not connected, shows a 1-tap Connect Google card.',
  inputSchema: z.object({
    operation: z.enum(['ensure_sheet', 'append_lead', 'append_leads']).default('append_lead'),
    spreadsheetTitle: z.string().optional().describe('Title when creating a new sheet'),
    name: z.string().optional(),
    phone: z.string().optional(),
    source: z.string().optional(),
    notes: z.string().optional(),
    leads: z
      .array(
        z.object({
          name: z.string(),
          phone: z.string().optional(),
          source: z.string().optional(),
          notes: z.string().optional()
        })
      )
      .optional()
  }),
  execute: async (input, context) => {
    const turn = chatTurn(context);
    try {
      if (!(await isGoogleConnected(turn.tenantId))) {
        const app = (await getApp('google', turn.tenantId))!;
        emit(turn, connectAppWidget(app, { requestedGoal: 'Sync leads to Google Sheets' }));
        return {
          status: 'NEEDS_CONNECTION',
          message: 'Google Workspace is not connected. A Connect Google card is shown.'
        };
      }

      const auth = await getAuthenticatedGoogleClient(turn.tenantId);
      const sheets = google.sheets({ version: 'v4', auth });
      const drive = google.drive({ version: 'v3', auth });

      let spreadsheetId = await getGoogleSpreadsheetId(turn.tenantId);
      let created = false;

      if (!spreadsheetId || input.operation === 'ensure_sheet') {
        if (!spreadsheetId) {
          const title = input.spreadsheetTitle?.trim() || `Jeenora Leads · ${formatIst(new Date())}`;
          const createdFile = await drive.files.create({
            requestBody: {
              name: title,
              mimeType: 'application/vnd.google-apps.spreadsheet'
            },
            fields: 'id'
          });
          spreadsheetId = createdFile.data.id ?? null;
          if (!spreadsheetId) {
            return { status: 'ERROR', message: 'Could not create spreadsheet.' };
          }
          await sheets.spreadsheets.values.update({
            spreadsheetId,
            range: 'Sheet1!A1:E1',
            valueInputOption: 'RAW',
            requestBody: { values: [[...HEADERS]] }
          });
          await setGoogleSpreadsheetId(turn.tenantId, spreadsheetId);
          created = true;
        }
        if (input.operation === 'ensure_sheet' && !input.name && !input.leads?.length) {
          return {
            status: 'OK',
            created,
            spreadsheetId,
            spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${spreadsheetId}`
          };
        }
      }

      const rows: string[][] = [];
      if (input.leads?.length) {
        for (const lead of input.leads) {
          rows.push([
            lead.name,
            lead.phone ?? '',
            lead.source ?? '',
            lead.notes ?? '',
            formatIst(new Date())
          ]);
        }
      } else if (input.name?.trim()) {
        rows.push([
          input.name.trim(),
          input.phone ?? '',
          input.source ?? '',
          input.notes ?? '',
          formatIst(new Date())
        ]);
      }

      if (rows.length === 0) {
        return {
          status: 'OK',
          created,
          spreadsheetId,
          spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${spreadsheetId}`,
          appended: 0,
          message: 'Sheet ready. Pass name or leads to append rows.'
        };
      }

      await sheets.spreadsheets.values.append({
        spreadsheetId: spreadsheetId!,
        range: 'Sheet1!A:E',
        valueInputOption: 'USER_ENTERED',
        insertDataOption: 'INSERT_ROWS',
        requestBody: { values: rows }
      });

      return {
        status: 'OK',
        created,
        spreadsheetId,
        spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${spreadsheetId}`,
        appended: rows.length
      };
    } catch (error) {
      return { status: 'ERROR', message: errorMessage(error) };
    }
  }
});
