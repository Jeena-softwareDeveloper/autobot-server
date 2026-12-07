import { AppError } from '../../../utils/appError.js';
import { buildUpiFollowUpMessage, buildUpiPaymentUri } from '../../../utils/upi.js';
import { recoveryService } from '../../recovery/recovery.service.js';
import { tenantRepository } from '../../tenants/tenant.repository.js';
import type { JeenuSkillHandler } from './types.js';

export const handleSendUpiLinksSkill: JeenuSkillHandler = async (ctx) => {
  const [tenant, duesPage] = await Promise.all([
    tenantRepository.findTenantUpiConfig(ctx.tenantId),
    recoveryService.listDues(ctx.tenantId, { bucket: 'all', limit: 20 })
  ]);

  if (!tenant) {
    throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
  }

  const upiId = tenant.upiId?.trim() || null;
  if (!upiId) {
    return {
      skillKey: 'sendUpiLinks',
      enabled: ctx.skillRecord?.isEnabled ?? true,
      data: {
        upiConfigured: false,
        prompt: 'Please add your UPI ID in Connected Apps before sending payment follow-ups.',
        dues: duesPage.items
      }
    };
  }

  const payeeName = tenant.upiPayeeName?.trim() || tenant.businessName;
  const previews = duesPage.items.map((due) => {
    const upiUri = buildUpiPaymentUri({
      upiId,
      payeeName,
      amountPaise: due.totalPaise,
      invoiceNumber: due.invoiceNumber
    });
    const message = buildUpiFollowUpMessage({
      customerName: due.lead.contactName,
      businessName: tenant.businessName,
      invoiceNumber: due.invoiceNumber,
      amountPaise: due.totalPaise,
      dueDateStr: due.dueDate.toISOString().slice(0, 10),
      upiId,
      upiUri
    });

    return {
      invoiceId: due.id,
      invoiceNumber: due.invoiceNumber,
      customerName: due.lead.contactName,
      totalPaise: due.totalPaise,
      upiId,
      upiUri,
      message
    };
  });

  return {
    skillKey: 'sendUpiLinks',
    enabled: ctx.skillRecord?.isEnabled ?? true,
    data: {
      upiConfigured: true,
      upiId,
      payeeName,
      previews
    }
  };
};
