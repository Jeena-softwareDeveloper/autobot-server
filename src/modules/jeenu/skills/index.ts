import { AppError } from '../../../utils/appError.js';
import { jeenuRepository } from '../jeenu.repository.js';
import { handleDailyBriefSkill } from './dailyBrief.skill.js';
import { handleDiscoverLeadsSkill } from './discoverLeads.skill.js';
import { handleDraftInvoiceSkill } from './draftInvoice.skill.js';
import { handleHotLeadsSkill } from './hotLeads.skill.js';
import { handleOverdueDuesSkill } from './overdueDues.skill.js';
import { handleSendUpiLinksSkill } from './sendUpiLinks.skill.js';
import type { JeenuSkillHandler, JeenuSkillKey, SkillExecutionResult } from './types.js';

export const SKILL_REGISTRY: Record<JeenuSkillKey, JeenuSkillHandler> = {
  dailyBrief: handleDailyBriefSkill,
  discoverLeads: handleDiscoverLeadsSkill,
  hotLeads: handleHotLeadsSkill,
  draftInvoice: handleDraftInvoiceSkill,
  overdueDues: handleOverdueDuesSkill,
  sendUpiLinks: handleSendUpiLinksSkill
};

export async function executeTenantSkill(params: {
  tenantId: string;
  profileId: string;
  skillKey: JeenuSkillKey;
  input?: Record<string, unknown>;
}): Promise<SkillExecutionResult> {
  const handler = SKILL_REGISTRY[params.skillKey];
  if (!handler) {
    throw AppError.badRequest(`Unknown skill: ${params.skillKey}`, 'UNKNOWN_SKILL');
  }

  const skillRecord = await jeenuRepository.findTenantSkill(
    params.tenantId,
    params.skillKey
  );

  if (skillRecord && !skillRecord.isEnabled) {
    throw AppError.forbidden(
      `Skill ${params.skillKey} is disabled for this workspace`,
      'SKILL_DISABLED'
    );
  }

  return handler({
    tenantId: params.tenantId,
    profileId: params.profileId,
    skillRecord,
    params: params.input
  });
}

export type { JeenuSkillKey, SkillExecutionContext, SkillExecutionResult } from './types.js';
