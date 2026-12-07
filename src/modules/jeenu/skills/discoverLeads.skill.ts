import { prisma } from '../../../config/prisma.js';
import type { JeenuSkillHandler } from './types.js';

export const handleDiscoverLeadsSkill: JeenuSkillHandler = async (ctx) => {
  const leads = await prisma.lead.findMany({
    where: { tenantId: ctx.tenantId },
    orderBy: { createdAt: 'desc' },
    take: 20,
    select: {
      id: true,
      contactName: true,
      contactPhone: true,
      companyName: true,
      city: true,
      status: true,
      createdAt: true
    }
  });

  return {
    skillKey: 'discoverLeads',
    enabled: ctx.skillRecord?.isEnabled ?? true,
    data: { leads }
  };
};
