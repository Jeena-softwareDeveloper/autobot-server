import { query, queryOne } from '../db/pool';

export async function ensureConversation(tenantId: string, leadId: string): Promise<string> {
  const row = await queryOne<{ id: string }>(
    `insert into "Conversation" ("tenantId", "leadId", "updatedAt") values ($1, $2, now())
     on conflict ("leadId") do update set "updatedAt" = "Conversation"."updatedAt"
     returning id`,
    [tenantId, leadId]
  );
  return row!.id;
}

export async function recordMessage(params: {
  tenantId: string;
  leadId: string;
  senderType: 'LEAD' | 'AI_BOT' | 'HUMAN_STAFF';
  content: string;
  externalMessageId?: string | null;
  senderProfileId?: string | null;
}): Promise<void> {
  const conversationId = await ensureConversation(params.tenantId, params.leadId);
  await query(
    `insert into "Message" ("tenantId", "conversationId", "senderType", "senderProfileId", content, "externalMessageId", "deliveryStatus")
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      params.tenantId,
      conversationId,
      params.senderType,
      params.senderProfileId ?? null,
      params.content,
      params.externalMessageId ?? null,
      params.senderType === 'LEAD' ? 'RECEIVED' : 'SENT'
    ]
  );
  await query(
    `update "Conversation" set "lastMessagePreview" = left($2, 140), "lastMessageAt" = now(),
       "unreadCount" = case when $3 then "unreadCount" + 1 else "unreadCount" end, "updatedAt" = now()
     where id = $1`,
    [conversationId, params.content, params.senderType === 'LEAD']
  );
  if (params.senderType !== 'LEAD') {
    await query(`update "Lead" set "lastContactedAt" = now(), "updatedAt" = now() where id = $1`, [params.leadId]);
  }
}

/** True when the lead has written to us since `since`. */
export async function leadRepliedSince(leadId: string, since: Date): Promise<boolean> {
  const row = await queryOne(
    `select 1 from "Message" m join "Conversation" c on c.id = m."conversationId"
     where c."leadId" = $1 and m."senderType" = 'LEAD' and m."createdAt" > $2 limit 1`,
    [leadId, since]
  );
  return Boolean(row);
}
