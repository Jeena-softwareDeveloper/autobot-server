import { json, query, queryOne } from '../db/pool';
import { AppError } from '../lib/errors';
import { emitDomainEvent } from './events';

export const LEAD_STATUSES = ['NEW', 'AI_CHATTING', 'HOT', 'QUALIFIED', 'FOLLOW_UP', 'CONVERTED', 'WON', 'LOST'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

/** What a logged call outcome does to the lead's pipeline status. */
const OUTCOME_STATUS: Record<string, LeadStatus | null> = {
  ANSWERED_INTERESTED: 'HOT',
  CALL_BACK_LATER: 'FOLLOW_UP',
  NO_ANSWER: null,
  CLOSED_WON: 'WON',
  CLOSED_LOST: 'LOST'
};

const WON_STATUSES = new Set<LeadStatus>(['WON', 'CONVERTED']);

export function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D+/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  if (digits.length < 8) throw AppError.badRequest('Enter a valid phone number', 'INVALID_PHONE');
  return `+${digits}`;
}

const sourceCache = new Map<string, { id: number; label: string }>();

async function sourceIdFor(code: string): Promise<number> {
  const cached = sourceCache.get(code);
  if (cached) return cached.id;
  let row = await queryOne<{ id: number; label: string }>(`select id, label from "LeadSource" where code = $1`, [code]);
  if (!row) {
    const label = code.replace(/[_-]+/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
    row = await queryOne<{ id: number; label: string }>(
      `insert into "LeadSource" (id, code, label)
       select coalesce(max(id), 0) + 1, $1, $2 from "LeadSource"
       on conflict (code) do update set code = excluded.code returning id, label`,
      [code, label]
    );
  }
  sourceCache.set(code, row!);
  return row!.id;
}

const LEAD_SELECT = `
  select l.*, s.code as "sourceCode", s.label as "sourceLabel",
    p.id as "assignedId", p."fullName" as "assignedName", p."avatarUrl" as "assignedAvatar",
    c.id as "conversationId", c."unreadCount", c."lastMessagePreview", c."lastMessageAt",
    (select count(*)::int from "LeadFollowUpJob" j where j."leadId" = l.id and j.status = 'SCHEDULED') as "pendingFollowUpsCount"
  from "Lead" l
  join "LeadSource" s on s.id = l."sourceId"
  left join "Profile" p on p.id = l."assignedProfileId"
  left join "Conversation" c on c."leadId" = l.id`;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export function serializeLead(row: Record<string, any>) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    contactName: row.contactName,
    contactPhone: row.contactPhone,
    companyName: row.companyName,
    city: row.city,
    campaignId: row.campaignId,
    status: row.status,
    aiAutoReply: row.aiAutoReply,
    aiSummary: row.aiSummary,
    lastOutcome: row.lastOutcome,
    nextFollowUpAt: iso(row.nextFollowUpAt),
    dealAmountPaise: row.dealAmountPaise ?? null,
    closedAt: iso(row.closedAt),
    pendingFollowUpsCount: row.pendingFollowUpsCount ?? 0,
    lastContactedAt: iso(row.lastContactedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    source: { code: row.sourceCode, label: row.sourceLabel },
    assignedProfile: row.assignedId
      ? { id: row.assignedId, fullName: row.assignedName, avatarUrl: row.assignedAvatar }
      : null,
    conversation: row.conversationId
      ? {
          id: row.conversationId,
          unreadCount: row.unreadCount,
          lastMessagePreview: row.lastMessagePreview,
          lastMessageAt: iso(row.lastMessageAt)
        }
      : null
  };
}

export type SerializedLead = ReturnType<typeof serializeLead>;

export interface ListLeadsParams {
  cursor?: string;
  limit?: number;
  status?: string;
  sourceCode?: string;
  search?: string;
}

export async function listLeads(tenantId: string, params: ListLeadsParams = {}) {
  const limit = Math.min(Math.max(Number(params.limit) || 20, 1), 100);
  const where: string[] = ['l."tenantId" = $1'];
  const values: unknown[] = [tenantId];
  if (params.status) {
    values.push(params.status);
    where.push(`l.status = $${values.length}::"LeadStatus"`);
  }
  if (params.sourceCode) {
    values.push(params.sourceCode);
    where.push(`s.code = $${values.length}`);
  }
  if (params.search) {
    values.push(`%${params.search.trim()}%`);
    where.push(`(l."contactName" ilike $${values.length} or l."contactPhone" ilike $${values.length} or l."companyName" ilike $${values.length})`);
  }
  if (params.cursor) {
    const [ts, id] = Buffer.from(params.cursor, 'base64url').toString('utf8').split('|');
    values.push(new Date(ts!), id);
    where.push(`(l."createdAt", l.id) < ($${values.length - 1}, $${values.length}::uuid)`);
  }
  values.push(limit + 1);
  const rows = await query(
    `${LEAD_SELECT} where ${where.join(' and ')} order by l."createdAt" desc, l.id desc limit $${values.length}`,
    values
  );
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit).map(serializeLead);
  const last = rows[limit - 1];
  return {
    items,
    hasMore,
    nextCursor: hasMore && last ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString('base64url') : null
  };
}

export async function findLeadRow(tenantId: string, leadId: string) {
  return queryOne(`${LEAD_SELECT} where l."tenantId" = $1 and l.id = $2::uuid`, [tenantId, leadId]);
}

export async function getLead(tenantId: string, leadId: string) {
  const row = await findLeadRow(tenantId, leadId);
  if (!row) throw AppError.notFound('Lead not found', 'LEAD_NOT_FOUND');
  const [activities, calls] = await Promise.all([
    query(
      `select id, "activityType", outcome, notes, "dealAmountPaise", "nextFollowUpAt", "createdAt"
       from "LeadActivity" where "tenantId" = $1 and "leadId" = $2 order by "createdAt" desc limit 25`,
      [tenantId, leadId]
    ),
    listAiCalls(tenantId, leadId, 1)
  ]);
  return {
    ...serializeLead(row),
    activities: activities.map((a) => ({
      id: a.id,
      activityType: a.activityType,
      outcome: a.outcome,
      notes: a.notes,
      dealAmountPaise: a.dealAmountPaise ?? null,
      nextFollowUpAt: iso(a.nextFollowUpAt),
      createdAt: a.createdAt.toISOString()
    })),
    latestAiCall: calls[0] ?? null
  };
}

export interface CreateLeadInput {
  contactName?: string;
  contactPhone: string;
  companyName?: string | null;
  city?: string | null;
  sourceCode: string;
  assignedProfileId?: string | null;
  notes?: string | null;
  campaignId?: string | null;
  metadata?: Record<string, unknown>;
}

/** Upserts on (tenant, phone); emits `lead.created` only for genuinely new leads. */
export async function upsertLead(tenantId: string, profileId: string | null, input: CreateLeadInput) {
  const phone = normalizePhone(input.contactPhone);
  const sourceId = await sourceIdFor(input.sourceCode);
  const row = await queryOne<{ id: string; inserted: boolean }>(
    `insert into "Lead" ("tenantId", "sourceId", "assignedProfileId", "contactName", "contactPhone", "companyName", city,
        "campaignId", "metadataJson", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, now())
     on conflict ("tenantId", "contactPhone") do update set
       "contactName" = case when "Lead"."contactName" in ('', 'Unknown') then excluded."contactName" else "Lead"."contactName" end,
       "companyName" = coalesce("Lead"."companyName", excluded."companyName"),
       city = coalesce("Lead".city, excluded.city),
       "campaignId" = coalesce(excluded."campaignId", "Lead"."campaignId"),
       "updatedAt" = now()
     returning id, (xmax = 0) as inserted`,
    [
      tenantId,
      sourceId,
      input.assignedProfileId ?? null,
      input.contactName?.trim() || 'Unknown',
      phone,
      input.companyName ?? null,
      input.city ?? null,
      input.campaignId ?? null,
      json(input.metadata ?? {})
    ]
  );
  if (input.notes) {
    await query(
      `insert into "LeadActivity" ("tenantId", "leadId", "profileId", "activityType", notes) values ($1, $2, $3, 'NOTE', $4)`,
      [tenantId, row!.id, profileId, input.notes]
    );
  }
  if (row!.inserted) {
    emitDomainEvent({ tenantId, type: 'lead.created', leadId: row!.id, data: { source: input.sourceCode } });
  }
  const lead = await findLeadRow(tenantId, row!.id);
  return { lead: serializeLead(lead!), isNew: row!.inserted };
}

export interface UpdateLeadInput {
  status?: LeadStatus;
  aiAutoReply?: boolean;
  assignedProfileId?: string | null;
  contactName?: string;
  companyName?: string | null;
  city?: string | null;
  aiSummary?: string | null;
}

const UPDATABLE: Array<keyof UpdateLeadInput> = ['status', 'aiAutoReply', 'assignedProfileId', 'contactName', 'companyName', 'city', 'aiSummary'];

export async function updateLead(tenantId: string, leadId: string, patch: UpdateLeadInput, source = 'OWNER_UPDATE') {
  const before = await findLeadRow(tenantId, leadId);
  if (!before) throw AppError.notFound('Lead not found', 'LEAD_NOT_FOUND');
  const sets: string[] = [];
  const values: unknown[] = [tenantId, leadId];
  for (const key of UPDATABLE) {
    if (patch[key] === undefined) continue;
    values.push(patch[key]);
    sets.push(`"${key}" = $${values.length}${key === 'status' ? '::"LeadStatus"' : ''}`);
  }
  if (patch.status && WON_STATUSES.has(patch.status)) sets.push(`"closedAt" = coalesce("closedAt", now())`);
  if (sets.length > 0) {
    await query(`update "Lead" set ${sets.join(', ')}, "updatedAt" = now() where "tenantId" = $1 and id = $2::uuid`, values);
  }
  if (patch.status && patch.status !== before.status) {
    emitDomainEvent({ tenantId, type: 'lead.status_changed', leadId, data: { status: patch.status, previous: before.status, source } });
    if (WON_STATUSES.has(patch.status)) emitDomainEvent({ tenantId, type: 'deal.won', leadId, data: { status: patch.status, source } });
    if (patch.status === 'LOST') emitDomainEvent({ tenantId, type: 'deal.lost', leadId, data: { source } });
  }
  return serializeLead((await findLeadRow(tenantId, leadId))!);
}

export interface LogActivityInput {
  outcome: string;
  notes?: string;
  nextFollowUpAt?: string;
  dealAmount?: number;
}

export async function logLeadActivity(tenantId: string, leadId: string, profileId: string | null, input: LogActivityInput) {
  const lead = await findLeadRow(tenantId, leadId);
  if (!lead) throw AppError.notFound('Lead not found', 'LEAD_NOT_FOUND');
  const dealPaise = input.dealAmount !== undefined ? BigInt(Math.round(input.dealAmount * 100)).toString() : null;
  const nextAt = input.nextFollowUpAt ? new Date(input.nextFollowUpAt) : null;
  await query(
    `insert into "LeadActivity" ("tenantId", "leadId", "profileId", "activityType", outcome, notes, "dealAmountPaise", "nextFollowUpAt")
     values ($1, $2, $3, 'CALL', $4, $5, $6, $7)`,
    [tenantId, leadId, profileId, input.outcome, input.notes ?? null, dealPaise, nextAt]
  );
  await query(
    `update "Lead" set "lastOutcome" = $3, "lastContactedAt" = now(), "nextFollowUpAt" = $4,
       "dealAmountPaise" = coalesce($5, "dealAmountPaise"), "updatedAt" = now()
     where "tenantId" = $1 and id = $2`,
    [tenantId, leadId, input.outcome, nextAt, dealPaise]
  );
  emitDomainEvent({
    tenantId,
    type: 'call.logged',
    leadId,
    data: { outcome: input.outcome, nextFollowUpAt: nextAt?.toISOString() ?? null }
  });
  const nextStatus = OUTCOME_STATUS[input.outcome];
  if (nextStatus && nextStatus !== lead.status) return updateLead(tenantId, leadId, { status: nextStatus }, 'CALL_OUTCOME');
  return serializeLead((await findLeadRow(tenantId, leadId))!);
}

export function serializeAiCall(c: Record<string, any>) {
  return {
    id: c.id,
    leadId: c.leadId,
    provider: c.provider,
    mode: c.mode,
    providerCallId: c.providerCallId,
    status: c.status,
    outcome: c.outcome,
    source: c.source,
    languageCode: c.languageCode,
    objective: c.objective,
    durationSec: c.durationSec,
    summary: c.summary,
    transcript: c.transcript,
    recordingUrl: c.recordingUrl,
    errorMessage: c.errorMessage,
    createdAt: c.createdAt.toISOString(),
    completedAt: iso(c.completedAt)
  };
}

export async function listAiCalls(tenantId: string, leadId: string, limit = 10) {
  const rows = await query(
    `select * from "AiVoiceCall" where "tenantId" = $1 and "leadId" = $2 order by "createdAt" desc limit $3`,
    [tenantId, leadId, limit]
  );
  return rows.map(serializeAiCall);
}
