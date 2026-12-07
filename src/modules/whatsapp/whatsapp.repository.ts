import { invalidateOAuthCache } from '../../config/cache.js';
import { prisma } from '../../config/prisma.js';

export interface UpsertWhatsAppConnectionInput {
  tenantId: string;
  connectedByProfileId: string;
  wabaId: string;
  phoneNumberId: string;
  displayPhoneNumber: string;
  verifiedName: string | null;
  accessTokenEncrypted: string;
}

export class WhatsAppRepository {
  async upsertConnection(input: UpsertWhatsAppConnectionInput) {
    const now = new Date();
    const record = await prisma.$transaction(async (tx) => {
      const wa = await tx.whatsAppConnection.upsert({
        where: { tenantId: input.tenantId },
        update: {
          wabaId: input.wabaId,
          phoneNumberId: input.phoneNumberId,
          displayPhoneNumber: input.displayPhoneNumber,
          verifiedName: input.verifiedName,
          accessTokenEncrypted: input.accessTokenEncrypted,
          status: 'CONNECTED',
          connectedAt: now
        },
        create: {
          tenantId: input.tenantId,
          wabaId: input.wabaId,
          phoneNumberId: input.phoneNumberId,
          displayPhoneNumber: input.displayPhoneNumber,
          verifiedName: input.verifiedName,
          accessTokenEncrypted: input.accessTokenEncrypted,
          status: 'CONNECTED',
          connectedAt: now
        },
        select: {
          id: true,
          tenantId: true,
          wabaId: true,
          phoneNumberId: true,
          displayPhoneNumber: true,
          verifiedName: true,
          status: true,
          connectedAt: true,
          updatedAt: true
        }
      });

      await tx.oAuthConnection.upsert({
        where: {
          tenantId_provider: {
            tenantId: input.tenantId,
            provider: 'WHATSAPP_CLOUD'
          }
        },
        update: {
          connectedByProfileId: input.connectedByProfileId,
          externalAccountId: input.phoneNumberId,
          accessTokenEncrypted: input.accessTokenEncrypted,
          refreshTokenEncrypted: null,
          metadataJson: {
            wabaId: input.wabaId,
            phoneNumberId: input.phoneNumberId,
            displayPhoneNumber: input.displayPhoneNumber,
            verifiedName: input.verifiedName
          },
          status: 'CONNECTED',
          expiresAt: null
        },
        create: {
          tenantId: input.tenantId,
          connectedByProfileId: input.connectedByProfileId,
          provider: 'WHATSAPP_CLOUD',
          externalAccountId: input.phoneNumberId,
          accessTokenEncrypted: input.accessTokenEncrypted,
          refreshTokenEncrypted: null,
          metadataJson: {
            wabaId: input.wabaId,
            phoneNumberId: input.phoneNumberId,
            displayPhoneNumber: input.displayPhoneNumber,
            verifiedName: input.verifiedName
          },
          status: 'CONNECTED',
          expiresAt: null
        }
      });

      return wa;
    });

    invalidateOAuthCache(input.tenantId);
    return record;
  }

  async findSafeByTenantId(tenantId: string) {
    return prisma.whatsAppConnection.findUnique({
      where: { tenantId },
      select: {
        id: true,
        tenantId: true,
        wabaId: true,
        phoneNumberId: true,
        displayPhoneNumber: true,
        verifiedName: true,
        status: true,
        connectedAt: true,
        updatedAt: true
      }
    });
  }

  async findConnectedWithSecretByTenantId(tenantId: string) {
    return prisma.whatsAppConnection.findFirst({
      where: {
        tenantId,
        status: 'CONNECTED'
      }
    });
  }

  async findConnectedByPhoneNumberId(phoneNumberId: string) {
    return prisma.whatsAppConnection.findFirst({
      where: {
        phoneNumberId,
        status: 'CONNECTED'
      },
      select: {
        id: true,
        tenantId: true,
        phoneNumberId: true,
        wabaId: true,
        displayPhoneNumber: true,
        verifiedName: true,
        status: true
      }
    });
  }

  async disconnectByTenantId(tenantId: string): Promise<boolean> {
    const updated = await prisma.$transaction(async (tx) => {
      const waResult = await tx.whatsAppConnection.updateMany({
        where: { tenantId },
        data: {
          status: 'DISCONNECTED',
          accessTokenEncrypted: ''
        }
      });

      const oauthResult = await tx.oAuthConnection.updateMany({
        where: { tenantId, provider: 'WHATSAPP_CLOUD' },
        data: {
          status: 'DISCONNECTED',
          accessTokenEncrypted: '',
          refreshTokenEncrypted: null,
          expiresAt: null
        }
      });

      return waResult.count > 0 || oauthResult.count > 0;
    });

    invalidateOAuthCache(tenantId);
    return updated;
  }
}

export const whatsappRepository = new WhatsAppRepository();
