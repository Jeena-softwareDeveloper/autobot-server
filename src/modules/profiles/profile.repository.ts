import type { Profile } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import type { UpdateProfileInput } from './profile.validation.js';

export class ProfileRepository {
  async findProfileWithMemberships(profileId: string) {
    return prisma.profile.findUnique({
      where: { id: profileId },
      select: {
        id: true,
        fullName: true,
        phone: true,
        email: true,
        emailVerified: true,
        avatarUrl: true,
        preferredLanguage: true,
        preferredTheme: true,
        platformRole: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
        memberships: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            role: true,
            createdAt: true,
            tenant: {
              select: {
                id: true,
                businessName: true,
                gstin: true,
                businessAddress: true,
                city: true,
                state: true,
                businessCategory: true,
                businessDetails: true,
                planStatus: true,
                createdAt: true,
                owner: {
                  select: {
                    id: true,
                    fullName: true
                  }
                }
              }
            }
          }
        }
      }
    });
  }

  async updateProfile(profileId: string, data: UpdateProfileInput): Promise<Profile> {
    return prisma.profile.update({
      where: { id: profileId },
      data: {
        ...(data.fullName !== undefined ? { fullName: data.fullName } : {}),
        ...(data.email !== undefined ? { email: data.email } : {}),
        ...(data.avatarUrl !== undefined ? { avatarUrl: data.avatarUrl } : {}),
        ...(data.preferredLanguage !== undefined
          ? { preferredLanguage: data.preferredLanguage }
          : {}),
        ...(data.preferredTheme !== undefined
          ? { preferredTheme: data.preferredTheme }
          : {})
      }
    });
  }
}

export const profileRepository = new ProfileRepository();
