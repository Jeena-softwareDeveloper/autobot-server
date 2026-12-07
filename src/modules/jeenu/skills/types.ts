import type { TenantSkill } from '@prisma/client';

export type JeenuSkillKey =
  | 'dailyBrief'
  | 'discoverLeads'
  | 'hotLeads'
  | 'draftInvoice'
  | 'overdueDues'
  | 'sendUpiLinks';

export interface SkillExecutionContext {
  tenantId: string;
  profileId: string;
  skillRecord: TenantSkill | null;
  params?: Record<string, unknown>;
}

export interface SkillExecutionResult {
  skillKey: JeenuSkillKey;
  enabled: boolean;
  data: unknown;
}

export type JeenuSkillHandler = (
  ctx: SkillExecutionContext
) => Promise<SkillExecutionResult>;
