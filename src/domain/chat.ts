import { json, query, queryOne } from '../db/pool';
import { istDateKey, istDayStart } from '../lib/ist';
import { listPendingActions } from './pending';
import { getTenant } from './tenants';

export interface PersistedMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  intent: string | null;
  uiWidget: Record<string, any> | null;
  createdAt: string;
}

interface MessageRow {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  text: string;
  intent: string | null;
  uiWidgetJson: Record<string, any> | null;
  createdAt: Date;
}

const toMessage = (r: MessageRow): PersistedMessage => ({
  id: r.id,
  role: r.role,
  text: r.text,
  intent: r.intent,
  uiWidget: r.uiWidgetJson,
  createdAt: r.createdAt.toISOString()
});

/**
 * IST daily rollover: sessions started before today's IST midnight are archived, so old
 * bubbles disappear. Only chat sessions are touched — schedules, integrations, leads and
 * pending approvals live in their own tables and carry over untouched.
 */
export async function rolloverSessions(tenantId: string, profileId: string, now = new Date()): Promise<number> {
  const rows = await query(
    `update "JeenuChatSession" set "archivedAt" = $4
     where "tenantId" = $1 and "profileId" = $2 and "archivedAt" is null and "createdAt" < $3
     returning id`,
    [tenantId, profileId, istDayStart(now), now]
  );
  return rows.length;
}

export async function ensureActiveSession(tenantId: string, profileId: string, sessionId?: string | null): Promise<string> {
  await rolloverSessions(tenantId, profileId);
  if (sessionId) {
    const own = await queryOne<{ id: string }>(
      `select id from "JeenuChatSession" where id = $1::uuid and "tenantId" = $2 and "profileId" = $3 and "archivedAt" is null`,
      [sessionId, tenantId, profileId]
    ).catch(() => null);
    if (own) return own.id;
  }
  const latest = await queryOne<{ id: string }>(
    `select id from "JeenuChatSession" where "tenantId" = $1 and "profileId" = $2 and "archivedAt" is null
     order by "updatedAt" desc limit 1`,
    [tenantId, profileId]
  );
  if (latest) return latest.id;
  const created = await queryOne<{ id: string }>(
    `insert into "JeenuChatSession" ("tenantId", "profileId", title, "updatedAt") values ($1, $2, 'New Chat', now()) returning id`,
    [tenantId, profileId]
  );
  return created!.id;
}

export interface NewMessage {
  role: 'user' | 'assistant';
  text: string;
  intent?: string | null;
  uiWidget?: Record<string, unknown> | null;
}

export async function appendMessages(tenantId: string, profileId: string, sessionId: string, messages: NewMessage[]): Promise<string[]> {
  const ids: string[] = [];
  for (const m of messages) {
    const row = await queryOne<{ id: string }>(
      `insert into "JeenuChatMessage" ("sessionId", "tenantId", "profileId", role, text, intent, "uiWidgetJson")
       values ($1, $2, $3, $4, $5, $6, $7::jsonb) returning id`,
      [sessionId, tenantId, profileId, m.role, m.text, m.intent ?? null, m.uiWidget ? json(m.uiWidget) : null]
    );
    ids.push(row!.id);
  }
  const firstUser = messages.find((m) => m.role === 'user')?.text;
  await query(
    `update "JeenuChatSession" set "updatedAt" = now(),
       title = case when title = 'New Chat' and $2::text is not null then left($2::text, 60) else title end
     where id = $1`,
    [sessionId, firstUser ?? null]
  );
  return ids;
}

/** Posts an assistant card into the owner's chat (workflow tasks, briefings, call results). */
export async function postAssistantCard(tenantId: string, profileId: string, message: NewMessage): Promise<string> {
  const sessionId = await ensureActiveSession(tenantId, profileId);
  const [id] = await appendMessages(tenantId, profileId, sessionId, [message]);
  return id!;
}

export interface HistoryOptions {
  sessionId?: string;
  beforeId?: string;
  limit?: number;
  sessionsLimit?: number;
}

export async function getHistory(tenantId: string, profileId: string, options: HistoryOptions = {}) {
  const rolledOverSessions = await rolloverSessions(tenantId, profileId);
  const limit = Math.min(Math.max(Number(options.limit) || 30, 1), 100);
  const sessionsLimit = Math.min(Math.max(Number(options.sessionsLimit) || 20, 1), 50);

  const session = options.sessionId
    ? await queryOne<{ id: string }>(
        `select id from "JeenuChatSession" where id = $1::uuid and "tenantId" = $2 and "profileId" = $3`,
        [options.sessionId, tenantId, profileId]
      ).catch(() => null)
    : await queryOne<{ id: string }>(
        `select id from "JeenuChatSession" where "tenantId" = $1 and "profileId" = $2 and "archivedAt" is null
         order by "updatedAt" desc limit 1`,
        [tenantId, profileId]
      );

  let messages: PersistedMessage[] = [];
  let hasMore = false;
  if (session) {
    const params: unknown[] = [session.id, limit + 1];
    let cursorClause = '';
    if (options.beforeId) {
      params.push(options.beforeId);
      cursorClause = `and "createdAt" < (select "createdAt" from "JeenuChatMessage" where id = $3::uuid)`;
    }
    const rows = await query<MessageRow>(
      `select id, "sessionId", role, text, intent, "uiWidgetJson", "createdAt" from "JeenuChatMessage"
       where "sessionId" = $1 ${cursorClause} order by "createdAt" desc limit $2`,
      params
    );
    hasMore = rows.length > limit;
    messages = rows.slice(0, limit).reverse().map(toMessage);
  }

  const sessions = await query(
    `select s.id, s.title, s."createdAt", s."updatedAt", s."archivedAt",
       (select count(*)::int from "JeenuChatMessage" m where m."sessionId" = s.id) as "messageCount",
       (select left(m.text, 120) from "JeenuChatMessage" m where m."sessionId" = s.id order by m."createdAt" desc limit 1) as preview
     from "JeenuChatSession" s where s."tenantId" = $1 and s."profileId" = $2
     order by s."updatedAt" desc limit $3`,
    [tenantId, profileId, sessionsLimit]
  );

  const [pendingActions, tenant] = await Promise.all([listPendingActions(tenantId), getTenant(tenantId)]);
  const pendingIds = new Set(pendingActions.map((p) => p.id));
  // Cards from earlier days whose approval is still pending: shown in Pending Flows, not as bubbles.
  const carryRows = pendingIds.size
    ? await query<MessageRow>(
        `select m.id, m."sessionId", m.role, m.text, m.intent, m."uiWidgetJson", m."createdAt"
         from "JeenuChatMessage" m join "JeenuChatSession" s on s.id = m."sessionId"
         where m."tenantId" = $1 and m."profileId" = $2 and s."archivedAt" is not null
           and m."uiWidgetJson"->'data'->>'pendingActionId' = any($3::text[])
         order by m."createdAt" desc limit 20`,
        [tenantId, profileId, [...pendingIds]]
      )
    : [];

  return {
    sessionId: session?.id ?? null,
    assistantName: tenant?.assistantName?.trim() || null,
    sessions: sessions.map((s) => ({
      id: s.id,
      title: s.title,
      messageCount: s.messageCount,
      lastMessagePreview: s.preview ?? '',
      archived: s.archivedAt !== null,
      updatedAt: s.updatedAt.toISOString(),
      createdAt: s.createdAt.toISOString()
    })),
    messages,
    hasMore,
    nextCursor: hasMore ? (messages[0]?.id ?? null) : null,
    dayKey: istDateKey(),
    rolledOverSessions,
    pendingCarryOver: carryRows.map(toMessage),
    pendingActions
  };
}

export async function clearChat(tenantId: string, profileId: string) {
  const rows = await query(
    `update "JeenuChatSession" set "archivedAt" = now() where "tenantId" = $1 and "profileId" = $2 and "archivedAt" is null returning id`,
    [tenantId, profileId]
  );
  return { archivedSessions: rows.length, history: await getHistory(tenantId, profileId) };
}

export async function deleteSession(tenantId: string, profileId: string, sessionId: string) {
  const rows = await query(
    `delete from "JeenuChatSession" where id = $1::uuid and "tenantId" = $2 and "profileId" = $3 returning id`,
    [sessionId, tenantId, profileId]
  );
  return { deleted: rows.length > 0 };
}
