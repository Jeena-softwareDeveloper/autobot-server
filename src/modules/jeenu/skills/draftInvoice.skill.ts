import { prisma } from '../../../config/prisma.js';
import type { JeenuSkillHandler } from './types.js';

export const handleDraftInvoiceSkill: JeenuSkillHandler = async (ctx) => {
  const recentInvoices = await prisma.invoice.findMany({
    where: { tenantId: ctx.tenantId },
    orderBy: { createdAt: 'desc' },
    take: 10,
    select: {
      id: true,
      invoiceNumber: true,
      totalPaise: true,
      status: true,
      dueDate: true,
      createdAt: true
    }
  });

  return {
    skillKey: 'draftInvoice',
    enabled: ctx.skillRecord?.isEnabled ?? true,
    data: { recentInvoices }
  };
};
