import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { profileService } from './profile.service.js';
import type { UpdateProfileInput } from './profile.validation.js';

export class ProfileController {
  async getMe(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    if (!profileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }
    const result = await profileService.getMe(profileId);
    return sendSuccess(reply, result, 200);
  }

  async updateMe(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    if (!profileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }
    const body = request.body as UpdateProfileInput;
    const result = await profileService.updateMe(profileId, body);
    return sendSuccess(reply, result, 200);
  }
}

export const profileController = new ProfileController();
