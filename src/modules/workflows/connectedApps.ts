import { prisma } from '../../config/prisma.js';

const APP_KEY_ALIASES: Record<string, string> = {
  whatsapp: 'whatsapp',
  whatsapp_business: 'whatsapp',
  'whatsapp-business': 'whatsapp',
  whatsapp_cloud: 'whatsapp',
  meta_ads: 'meta_ads',
  'meta-ads': 'meta_ads',
  facebook_ads: 'meta_ads',
  'facebook-ads': 'meta_ads',
  facebook_leads: 'meta_ads',
  'facebook-leads': 'meta_ads'
};

export function normalizeAppKey(appKey: string): string {
  const key = appKey.trim().toLowerCase();
  return APP_KEY_ALIASES[key] ?? key;
}

/** Apps that unlock workflows: integrations, the WhatsApp number, Meta Ads and a UPI ID for collections. */
export async function resolveConnectedApps(tenantId: string): Promise<Set<string>> {
  const [integrations, whatsapp, oauth, tenant] = await Promise.all([
    prisma.tenantIntegration.findMany({
      where: { tenantId, status: 'CONNECTED' },
      select: { appKey: true }
    }),
    prisma.whatsAppConnection.findFirst({
      where: { tenantId, status: 'CONNECTED' },
      select: { id: true }
    }),
    prisma.oAuthConnection.findMany({
      where: { tenantId, status: 'CONNECTED' },
      select: { provider: true }
    }),
    prisma.tenant.findUnique({ where: { id: tenantId }, select: { upiId: true } })
  ]);

  const connected = new Set<string>();
  for (const row of integrations) {
    connected.add(normalizeAppKey(row.appKey));
  }
  if (whatsapp) connected.add('whatsapp');
  for (const row of oauth) {
    connected.add(row.provider === 'META_ADS' ? 'meta_ads' : 'whatsapp');
  }
  if (tenant?.upiId?.trim()) connected.add('upi');
  return connected;
}
