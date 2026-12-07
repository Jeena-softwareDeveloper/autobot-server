import { z } from 'zod';

export const googleAuthBodySchema = z.object({
  idToken: z.string().trim().min(10, 'Google ID token is required'),
  deviceId: z.string().trim().min(4).max(128).optional()
});

export const sendEmailOtpBodySchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email address'),
  deviceId: z.string().trim().min(4).max(128).optional()
});

export const verifyEmailOtpBodySchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email address'),
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Verification code must be a 6-digit numeric code'),
  deviceId: z.string().trim().min(4).max(128).optional()
});

export const signupBodySchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(120),
  email: z.string().trim().toLowerCase().email('Enter a valid email address'),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128)
});

export const loginBodySchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email address'),
  password: z.string().min(1, 'Password is required').max(128)
});

export const verifyEmailBodySchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Verification code must be a 6-digit numeric code')
});

export const refreshTokenBodySchema = z.object({
  refreshToken: z.string().min(1)
});

export const deviceLookupBodySchema = z.object({
  deviceId: z.string().trim().min(4).max(128)
});

export const deviceLoginBodySchema = z.object({
  deviceId: z.string().trim().min(4).max(128),
  email: z.string().trim().toLowerCase().email('Enter a valid email address'),
  deviceToken: z.string().trim().min(16).max(256)
});

export const deviceForgetBodySchema = z.object({
  deviceId: z.string().trim().min(4).max(128),
  email: z.string().trim().toLowerCase().email().optional()
});

export type GoogleAuthInput = z.infer<typeof googleAuthBodySchema>;
export type SendEmailOtpInput = z.infer<typeof sendEmailOtpBodySchema>;
export type VerifyEmailOtpInput = z.infer<typeof verifyEmailOtpBodySchema>;
export type SignupInput = z.infer<typeof signupBodySchema>;
export type LoginInput = z.infer<typeof loginBodySchema>;
export type VerifyEmailInput = z.infer<typeof verifyEmailBodySchema>;
export type RefreshTokenInput = z.infer<typeof refreshTokenBodySchema>;
export type DeviceLookupInput = z.infer<typeof deviceLookupBodySchema>;
export type DeviceLoginInput = z.infer<typeof deviceLoginBodySchema>;
export type DeviceForgetInput = z.infer<typeof deviceForgetBodySchema>;
