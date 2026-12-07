import { invalidateProfileCache, profileCache } from '../../config/cache.js';
import { AppError } from '../../utils/appError.js';
import { sanitizeProfile } from '../auth/auth.service.js';
import { profileRepository } from './profile.repository.js';
import type { UpdateProfileInput } from './profile.validation.js';

export class ProfileService {
  async getMe(profileId: string) {
    const profile = await profileRepository.findProfileWithMemberships(profileId);
    if (!profile) {
      throw AppError.notFound('Profile not found', 'PROFILE_NOT_FOUND');
    }
    return profile;
  }

  async updateMe(profileId: string, input: UpdateProfileInput) {
    const updated = await profileRepository.updateProfile(profileId, input);
    invalidateProfileCache(profileId);
    profileCache.set(profileId, updated);
    return sanitizeProfile(updated);
  }
}

export const profileService = new ProfileService();
