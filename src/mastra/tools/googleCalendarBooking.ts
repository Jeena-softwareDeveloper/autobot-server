import { createTool } from '@mastra/core/tools';
import { google } from 'googleapis';
import { z } from 'zod';
import { errorMessage } from '../../lib/errors';
import { formatIst, IST_TIME_ZONE } from '../../lib/ist';
import { getApp } from '../../registry/appRegistry';
import { connectAppWidget, generativeUiWidget } from '../../registry/widgets';
import { getAuthenticatedGoogleClient, isGoogleConnected } from '../../services/googleOAuthService';
import { chatTurn, emit } from './context';

function parseIstDateTime(raw: string): Date {
  const trimmed = raw.trim();
  // If timezone already present, trust Date.parse.
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    const d = new Date(trimmed);
    if (!Number.isNaN(d.getTime())) return d;
  }
  // Treat bare local wall times as Asia/Kolkata (IST = UTC+5:30).
  const m = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?)?$/
  );
  if (m) {
    const [, y, mo, d, hh = '09', mm = '00', ss = '00'] = m;
    const utcMs = Date.UTC(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(hh) - 5,
      Number(mm) - 30,
      Number(ss)
    );
    return new Date(utcMs);
  }
  const fallback = new Date(trimmed);
  if (Number.isNaN(fallback.getTime())) {
    throw new Error(`Invalid date/time: ${raw}`);
  }
  return fallback;
}

export const googleCalendarBooking = createTool({
  id: 'googleCalendarBooking',
  description:
    'List upcoming Google Calendar events or create/update follow-up meetings in Asia/Kolkata (IST). ' +
    'Uses calendar.events scope. If Google is not connected, shows a 1-tap Connect Google card.',
  inputSchema: z.object({
    operation: z.enum(['list', 'create', 'update']).default('list'),
    eventId: z.string().optional().describe('Required for update'),
    title: z.string().optional(),
    description: z.string().optional(),
    startAt: z.string().optional().describe('ISO or YYYY-MM-DD HH:mm interpreted as IST'),
    endAt: z.string().optional().describe('Defaults to startAt + 30 minutes'),
    attendeeEmails: z.array(z.string().email()).optional(),
    maxResults: z.number().int().min(1).max(25).default(10)
  }),
  execute: async (input, context) => {
    const turn = chatTurn(context);
    try {
      if (!(await isGoogleConnected(turn.tenantId))) {
        const app = (await getApp('google', turn.tenantId))!;
        emit(turn, connectAppWidget(app, { requestedGoal: 'Book a Google Calendar follow-up' }));
        return {
          status: 'NEEDS_CONNECTION',
          message: 'Google Workspace is not connected. A Connect Google card is shown.'
        };
      }

      const auth = await getAuthenticatedGoogleClient(turn.tenantId);
      const calendar = google.calendar({ version: 'v3', auth });

      if (input.operation === 'list') {
        const res = await calendar.events.list({
          calendarId: 'primary',
          timeMin: new Date().toISOString(),
          maxResults: input.maxResults,
          singleEvents: true,
          orderBy: 'startTime',
          timeZone: IST_TIME_ZONE
        });
        const items = (res.data.items ?? []).map((ev) => ({
          id: ev.id ?? '',
          title: ev.summary ?? '(no title)',
          start: ev.start?.dateTime ?? ev.start?.date ?? '',
          end: ev.end?.dateTime ?? ev.end?.date ?? '',
          htmlLink: ev.htmlLink ?? null
        }));
        emit(
          turn,
          generativeUiWidget({
            surfaceId: 'google-calendar-upcoming',
            title: 'Upcoming calendar',
            subtitle: `${items.length} in IST`,
            blocks: items.length
              ? [
                  {
                    kind: 'rows',
                    items: items.map((ev) => ({
                      id: ev.id,
                      icon: 'bell',
                      title: ev.title,
                      subtitle: ev.start ? formatIst(new Date(ev.start)) : '',
                      badge: 'Calendar'
                    }))
                  }
                ]
              : [{ kind: 'callout', text: 'No upcoming events on the primary calendar.', tone: 'info' }]
          })
        );
        return { status: 'OK', events: items };
      }

      if (!input.title?.trim() && input.operation === 'create') {
        return { status: 'ERROR', message: 'title is required to create a meeting.' };
      }
      if (!input.startAt && input.operation === 'create') {
        return { status: 'ERROR', message: 'startAt is required (IST).' };
      }
      if (input.operation === 'update' && !input.eventId) {
        return { status: 'ERROR', message: 'eventId is required to update a meeting.' };
      }

      const start = input.startAt ? parseIstDateTime(input.startAt) : null;
      const end = input.endAt
        ? parseIstDateTime(input.endAt)
        : start
          ? new Date(start.getTime() + 30 * 60 * 1000)
          : null;

      const body: Record<string, unknown> = {};
      if (input.title?.trim()) body['summary'] = input.title.trim();
      if (input.description?.trim()) body['description'] = input.description.trim();
      if (start && end) {
        body['start'] = { dateTime: start.toISOString(), timeZone: IST_TIME_ZONE };
        body['end'] = { dateTime: end.toISOString(), timeZone: IST_TIME_ZONE };
      }
      if (input.attendeeEmails?.length) {
        body['attendees'] = input.attendeeEmails.map((email) => ({ email }));
      }

      if (input.operation === 'create') {
        const created = await calendar.events.insert({
          calendarId: 'primary',
          requestBody: body,
          sendUpdates: input.attendeeEmails?.length ? 'all' : 'none'
        });
        return {
          status: 'OK',
          eventId: created.data.id,
          htmlLink: created.data.htmlLink,
          start: formatIst(start!),
          end: formatIst(end!)
        };
      }

      const updated = await calendar.events.patch({
        calendarId: 'primary',
        eventId: input.eventId!,
        requestBody: body,
        sendUpdates: input.attendeeEmails?.length ? 'all' : 'none'
      });
      return {
        status: 'OK',
        eventId: updated.data.id,
        htmlLink: updated.data.htmlLink,
        start: start ? formatIst(start) : updated.data.start?.dateTime,
        end: end ? formatIst(end) : updated.data.end?.dateTime
      };
    } catch (error) {
      return { status: 'ERROR', message: errorMessage(error) };
    }
  }
});
