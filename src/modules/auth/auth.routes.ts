import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { authController } from './auth.controller.js';
import {
  deviceForgetBodySchema,
  deviceLoginBodySchema,
  deviceLookupBodySchema,
  googleAuthBodySchema,
  loginBodySchema,
  refreshTokenBodySchema,
  sendEmailOtpBodySchema,
  signupBodySchema,
  verifyEmailBodySchema,
  verifyEmailOtpBodySchema
} from './auth.validation.js';

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/google',
    {
      preHandler: [validateRequest({ body: googleAuthBodySchema })]
    },
    authController.googleAuth.bind(authController)
  );

  app.post(
    '/device-lookup',
    {
      preHandler: [validateRequest({ body: deviceLookupBodySchema })]
    },
    authController.deviceLookup.bind(authController)
  );

  app.post(
    '/device-login',
    {
      preHandler: [validateRequest({ body: deviceLoginBodySchema })]
    },
    authController.deviceLogin.bind(authController)
  );

  app.post(
    '/device-forget',
    {
      preHandler: [validateRequest({ body: deviceForgetBodySchema })]
    },
    authController.forgetDevice.bind(authController)
  );

  app.post(
    '/email-otp/send',
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: '15 minutes'
        }
      },
      preHandler: [validateRequest({ body: sendEmailOtpBodySchema })]
    },
    authController.sendEmailOtp.bind(authController)
  );

  app.post(
    '/email-otp/verify',
    {
      preHandler: [validateRequest({ body: verifyEmailOtpBodySchema })]
    },
    authController.verifyEmailOtp.bind(authController)
  );

  app.post(
    '/signup',
    {
      preHandler: [validateRequest({ body: signupBodySchema })]
    },
    authController.signup.bind(authController)
  );

  app.post(
    '/login',
    {
      preHandler: [validateRequest({ body: loginBodySchema })]
    },
    authController.login.bind(authController)
  );

  app.post(
    '/verify-email',
    {
      preHandler: [authMiddleware, validateRequest({ body: verifyEmailBodySchema })]
    },
    authController.verifyEmail.bind(authController)
  );

  app.post(
    '/resend-verify-code',
    {
      config: {
        rateLimit: {
          max: 3,
          timeWindow: '15 minutes'
        }
      },
      preHandler: [authMiddleware]
    },
    authController.resendVerifyCode.bind(authController)
  );

  app.post(
    '/refresh',
    {
      preHandler: [validateRequest({ body: refreshTokenBodySchema })]
    },
    authController.refresh.bind(authController)
  );

  app.post(
    '/logout',
    {
      preHandler: [authMiddleware]
    },
    authController.logout.bind(authController)
  );
}
