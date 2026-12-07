import type { EmailOtpSession, Prisma, Profile, TenantRole } from '@prisma/client';
import { prisma } from '../../config/prisma.js';

export interface UserTenantSummary {
  id: string;
  tenantId: string;
  businessName: string;
  businessCategory: string;
  businessDetails: string | null;
  country: string | null;
  city: string | null;
  state: string | null;
  businessPhone: string | null;
  currencyCode: string | null;
  upiId: string | null;
  upiPayeeName: string | null;
  bankName: string | null;
  bankAccountHolder: string | null;
  bankAccountNumber: string | null;
  bankIfscCode: string | null;
  onboardingStep: number;
  onboardingCompleted: boolean;
  planStatus: string;
  role: TenantRole;
  owner: {
    id: string;
    fullName: string;
  };
}

const TRIAL_DURATION_MS = 14 * 24 * 60 * 60 * 1000;

async function ensureDefaultTenantForProfile(
  tx: Prisma.TransactionClient,
  profile: Profile
): Promise<void> {
  const existingMembership = await tx.tenantMember.findFirst({
    where: { profileId: profile.id },
    select: { id: true }
  });

  if (existingMembership) {
    return;
  }

  const baseName = profile.fullName.trim() || 'My';
  const businessName = `${baseName}'s Business`.slice(0, 160);
  const trialExpiresAt = new Date(Date.now() + TRIAL_DURATION_MS);

  const tenant = await tx.tenant.create({
    data: {
      ownerProfileId: profile.id,
      businessName,
      businessCategory: 'General'
    }
  });

  await tx.tenantMember.create({
    data: {
      tenantId: tenant.id,
      profileId: profile.id,
      role: 'OWNER'
    }
  });

  await tx.botConfig.create({
    data: {
      tenantId: tenant.id,
      updatedByProfileId: profile.id
    }
  });

  await tx.tenantQuota.create({
    data: {
      tenantId: tenant.id,
      planExpiresAt: trialExpiresAt,
      updatedByProfileId: profile.id
    }
  });
}

export class AuthRepository {
  async findProfileByEmail(email: string): Promise<Profile | null> {
    return prisma.profile.findUnique({
      where: { email: email.toLowerCase() }
    });
  }

  async findProfileByGoogleId(googleId: string): Promise<Profile | null> {
    return prisma.profile.findUnique({
      where: { googleId }
    });
  }

  async findProfileById(profileId: string): Promise<Profile | null> {
    return prisma.profile.findUnique({
      where: { id: profileId }
    });
  }

  async createEmailUserWithDefaultTenant(params: {
    fullName: string;
    email: string;
    passwordHash: string;
    verifyCodeHash: string;
    verifyCodeExpiresAt: Date;
  }): Promise<Profile> {
    return prisma.$transaction(async (tx) => {
      const profile = await tx.profile.create({
        data: {
          fullName: params.fullName,
          email: params.email.toLowerCase(),
          passwordHash: params.passwordHash,
          emailVerified: false,
          verifyCodeHash: params.verifyCodeHash,
          verifyCodeExpiresAt: params.verifyCodeExpiresAt
        }
      });

      await ensureDefaultTenantForProfile(tx, profile);
      return profile;
    });
  }

  async upsertGoogleUserWithDefaultTenant(params: {
    googleId: string;
    email: string;
    fullName: string;
    avatarUrl?: string | null;
  }): Promise<Profile> {
    const normalizedEmail = params.email.toLowerCase();

    return prisma.$transaction(async (tx) => {
      let existing = await tx.profile.findUnique({
        where: { googleId: params.googleId }
      });

      if (!existing) {
        existing = await tx.profile.findUnique({
          where: { email: normalizedEmail }
        });
      }

      const profile = existing
        ? await tx.profile.update({
            where: { id: existing.id },
            data: {
              googleId: params.googleId,
              email: normalizedEmail,
              fullName: existing.fullName || params.fullName,
              avatarUrl: existing.avatarUrl ?? params.avatarUrl ?? null,
              emailVerified: true,
              verifyCodeHash: null,
              verifyCodeExpiresAt: null
            }
          })
        : await tx.profile.create({
            data: {
              googleId: params.googleId,
              email: normalizedEmail,
              fullName: params.fullName,
              avatarUrl: params.avatarUrl ?? null,
              emailVerified: true
            }
          });

      await ensureDefaultTenantForProfile(tx, profile);
      return profile;
    });
  }

  async setEmailVerifyCode(
    profileId: string,
    verifyCodeHash: string,
    verifyCodeExpiresAt: Date
  ): Promise<Profile> {
    return prisma.profile.update({
      where: { id: profileId },
      data: {
        verifyCodeHash,
        verifyCodeExpiresAt
      }
    });
  }

  async markEmailVerified(profileId: string): Promise<Profile> {
    return prisma.profile.update({
      where: { id: profileId },
      data: {
        emailVerified: true,
        verifyCodeHash: null,
        verifyCodeExpiresAt: null
      }
    });
  }

  async createEmailOtpSession(params: {
    email: string;
    deviceId?: string;
    otpHash: string;
    expiresAt: Date;
  }): Promise<EmailOtpSession> {
    return prisma.emailOtpSession.create({
      data: {
        email: params.email.toLowerCase(),
        deviceId: params.deviceId ?? null,
        otpHash: params.otpHash,
        expiresAt: params.expiresAt
      }
    });
  }

  async findLatestPendingEmailOtpSession(email: string): Promise<EmailOtpSession | null> {
    return prisma.emailOtpSession.findFirst({
      where: {
        email: email.toLowerCase(),
        verifiedAt: null
      },
      orderBy: { createdAt: 'desc' }
    });
  }

  async incrementEmailOtpAttempts(sessionId: string): Promise<EmailOtpSession> {
    return prisma.emailOtpSession.update({
      where: { id: sessionId },
      data: { attempts: { increment: 1 } }
    });
  }

  async markEmailOtpVerified(sessionId: string): Promise<number> {
    const result = await prisma.emailOtpSession.updateMany({
      where: { id: sessionId, verifiedAt: null },
      data: { verifiedAt: new Date() }
    });
    return result.count;
  }

  async upsertPasswordlessEmailUserWithDefaultTenant(email: string): Promise<Profile> {
    const normalizedEmail = email.toLowerCase();
    const fallbackName = normalizedEmail.split('@')[0] || 'Business Owner';

    return prisma.$transaction(async (tx) => {
      const existing = await tx.profile.findUnique({
        where: { email: normalizedEmail }
      });

      const profile = existing
        ? await tx.profile.update({
            where: { id: existing.id },
            data: {
              emailVerified: true,
              verifyCodeHash: null,
              verifyCodeExpiresAt: null
            }
          })
        : await tx.profile.create({
            data: {
              email: normalizedEmail,
              fullName: fallbackName,
              emailVerified: true
            }
          });

      await ensureDefaultTenantForProfile(tx, profile);
      return profile;
    });
  }

  async upsertTrustedDeviceSession(params: {
    profileId: string;
    tenantId: string | null;
    deviceId: string;
    email: string;
    provider: 'google' | 'email';
    deviceTokenHash: string;
    expiresAt: Date;
  }) {
    const normalizedEmail = params.email.toLowerCase();
    const now = new Date();
    return prisma.deviceSession.upsert({
      where: {
        deviceId_email: {
          deviceId: params.deviceId,
          email: normalizedEmail
        }
      },
      update: {
        profileId: params.profileId,
        tenantId: params.tenantId,
        provider: params.provider,
        deviceTokenHash: params.deviceTokenHash,
        isTrusted: true,
        expiresAt: params.expiresAt,
        lastUsedAt: now
      },
      create: {
        profileId: params.profileId,
        tenantId: params.tenantId,
        deviceId: params.deviceId,
        email: normalizedEmail,
        provider: params.provider,
        deviceTokenHash: params.deviceTokenHash,
        isTrusted: true,
        expiresAt: params.expiresAt,
        lastUsedAt: now
      }
    });
  }

  async findLatestTrustedDevice(deviceId: string) {
    return prisma.deviceSession.findFirst({
      where: {
        deviceId,
        isTrusted: true,
        expiresAt: { gt: new Date() }
      },
      orderBy: { lastUsedAt: 'desc' },
      include: {
        profile: {
          select: {
            fullName: true,
            email: true,
            isActive: true
          }
        }
      }
    });
  }

  async findTrustedDeviceForEmail(deviceId: string, email: string) {
    return prisma.deviceSession.findUnique({
      where: {
        deviceId_email: {
          deviceId,
          email: email.toLowerCase()
        }
      },
      include: {
        profile: true
      }
    });
  }

  async extendTrustedDeviceSession(sessionId: string, expiresAt: Date): Promise<void> {
    await prisma.deviceSession.update({
      where: { id: sessionId },
      data: {
        expiresAt,
        lastUsedAt: new Date()
      }
    });
  }

  async revokeTrustedDevice(deviceId: string, email?: string): Promise<void> {
    await prisma.deviceSession.updateMany({
      where: {
        deviceId,
        ...(email ? { email: email.toLowerCase() } : {})
      },
      data: {
        isTrusted: false,
        deviceTokenHash: ''
      }
    });
  }

  async findTenantsForProfile(profileId: string): Promise<UserTenantSummary[]> {
    const memberships = await prisma.tenantMember.findMany({
      where: { profileId },
      orderBy: { createdAt: 'asc' },
      select: {
        role: true,
        tenant: {
          select: {
            id: true,
            businessName: true,
            businessCategory: true,
            businessDetails: true,
            country: true,
            city: true,
            state: true,
            businessPhone: true,
            currencyCode: true,
            upiId: true,
            upiPayeeName: true,
            bankName: true,
            bankAccountHolder: true,
            bankAccountNumber: true,
            bankIfscCode: true,
            onboardingStep: true,
            onboardingCompleted: true,
            planStatus: true,
            owner: {
              select: {
                id: true,
                fullName: true
              }
            }
          }
        }
      }
    });

    return memberships.map((membership) => ({
      id: membership.tenant.id,
      tenantId: membership.tenant.id,
      businessName: membership.tenant.businessName,
      businessCategory: membership.tenant.businessCategory,
      businessDetails: membership.tenant.businessDetails,
      country: membership.tenant.country,
      city: membership.tenant.city,
      state: membership.tenant.state,
      businessPhone: membership.tenant.businessPhone,
      currencyCode: membership.tenant.currencyCode,
      upiId: membership.tenant.upiId,
      upiPayeeName: membership.tenant.upiPayeeName,
      bankName: membership.tenant.bankName,
      bankAccountHolder: membership.tenant.bankAccountHolder,
      bankAccountNumber: membership.tenant.bankAccountNumber,
      bankIfscCode: membership.tenant.bankIfscCode,
      onboardingStep: membership.tenant.onboardingStep,
      onboardingCompleted: membership.tenant.onboardingCompleted,
      planStatus: membership.tenant.planStatus,
      role: membership.role,
      owner: membership.tenant.owner
    }));
  }
}

export const authRepository = new AuthRepository();
