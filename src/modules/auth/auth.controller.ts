import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { authService } from './auth.service.js';
import type {
  DeviceForgetInput,
  DeviceLoginInput,
  DeviceLookupInput,
  GoogleAuthInput,
  LoginInput,
  RefreshTokenInput,
  SendEmailOtpInput,
  SignupInput,
  VerifyEmailInput,
  VerifyEmailOtpInput
} from './auth.validation.js';

export class AuthController {
  async googleAuth(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const body = request.body as GoogleAuthInput;
    const result = await authService.googleAuth(body);
    return sendSuccess(reply, result, 200);
  }

  async deviceLookup(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const body = request.body as DeviceLookupInput;
    const result = await authService.deviceLookup(body);
    return sendSuccess(reply, result, 200);
  }

  async deviceLogin(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const body = request.body as DeviceLoginInput;
    const result = await authService.deviceLogin(body);
    return sendSuccess(reply, result, 200);
  }

  async forgetDevice(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const body = request.body as DeviceForgetInput;
    const result = await authService.forgetDevice(body);
    return sendSuccess(reply, result, 200);
  }

  async sendEmailOtp(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const body = request.body as SendEmailOtpInput;
    const result = await authService.sendEmailOtp(body);
    return sendSuccess(reply, result, 200);
  }

  async verifyEmailOtp(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const body = request.body as VerifyEmailOtpInput;
    const result = await authService.verifyEmailOtp(body);
    return sendSuccess(reply, result, 200);
  }

  async signup(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const body = request.body as SignupInput;
    const result = await authService.signup(body);
    return sendSuccess(reply, result, 201);
  }

  async login(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const body = request.body as LoginInput;
    const result = await authService.login(body);
    return sendSuccess(reply, result, 200);
  }

  async verifyEmail(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    if (!profileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }
    const body = request.body as VerifyEmailInput;
    const result = await authService.verifyEmail(profileId, body);
    return sendSuccess(reply, result, 200);
  }

  async resendVerifyCode(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    if (!profileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }
    const result = await authService.resendVerifyCode(profileId);
    return sendSuccess(reply, result, 200);
  }

  async refresh(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const body = request.body as RefreshTokenInput;
    const result = await authService.refresh(body);
    return sendSuccess(reply, result, 200);
  }

  async logout(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    if (!profileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }
    const result = await authService.logout(profileId);
    return sendSuccess(reply, result, 200);
  }
}

export const authController = new AuthController();
