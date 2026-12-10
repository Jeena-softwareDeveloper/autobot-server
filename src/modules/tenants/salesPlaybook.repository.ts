import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { playbookToInstructions, salesPlaybookSchema } from './businessProfile.js';

/** The tenant's sales playbook as a prompt block, or null when none is stored yet. */
export async function loadTenantSalesInstructions(tenantId: string): Promise<string | null> {
  try {
    const row = await prisma.tenantAiProfile.findUnique({
      where: { tenantId },
      select: { salesPlaybookJson: true }
    });
    const parsed = salesPlaybookSchema.safeParse(row?.salesPlaybookJson);
    return parsed.success ? playbookToInstructions(parsed.data) : null;
  } catch (err) {
    logger.warn({ err, tenantId }, 'Sales playbook lookup failed');
    return null;
  }
}
