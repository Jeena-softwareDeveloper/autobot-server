import { recoveryService } from '../../recovery/recovery.service.js';
import type { JeenuSkillHandler } from './types.js';

export const handleOverdueDuesSkill: JeenuSkillHandler = async (ctx) => {
  const [summary, duesPage] = await Promise.all([
    recoveryService.getSummary(ctx.tenantId),
    recoveryService.listDues(ctx.tenantId, { bucket: 'overdue', limit: 20 })
  ]);

  return {
    skillKey: 'overdueDues',
    enabled: ctx.skillRecord?.isEnabled ?? true,
    data: {
      summary,
      dues: duesPage.items
    }
  };
};
