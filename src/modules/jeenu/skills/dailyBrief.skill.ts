import { tenantService } from '../../tenants/tenant.service.js';
import type { JeenuSkillHandler } from './types.js';

export const handleDailyBriefSkill: JeenuSkillHandler = async (ctx) => {
  const summary = await tenantService.getDashboardSummary(ctx.tenantId);
  return {
    skillKey: 'dailyBrief',
    enabled: ctx.skillRecord?.isEnabled ?? true,
    data: { summary }
  };
};
