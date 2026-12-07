import { prisma } from '../../../config/prisma.js';
import type { JeenuSkillHandler } from './types.js';

export const handleHotLeadsSkill: JeenuSkillHandler = async (ctx) => {
  const hotLeads = await prisma.lead.findMany({
    where: {
      tenantId: ctx.tenantId,
      status: 'HOT'
    },
    orderBy: { updatedAt: 'desc' },
    take: 20,
    select: {
      id: true,
      contactName: true,
      contactPhone: true,
      companyName: true,
      city: true,
      status: true,
      updatedAt: true
    }
  });

  return {
    skillKey: 'hotLeads',
    enabled: ctx.skillRecord?.isEnabled ?? true,
    data: { leads: hotLeads }
  };
};
