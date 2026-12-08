import { z } from 'zod';

export const updateProfileBodySchema = z
  .object({
    fullName: z.string().trim().min(1).max(120).optional(),
    email: z.string().trim().email().max(254).nullable().optional(),
    avatarUrl: z.string().trim().url().max(2048).nullable().optional(),
    preferredLanguage: z.enum(['auto', 'ta', 'en', 'hi', 'te', 'kn', 'ml']).optional(),
    preferredTheme: z.enum(['system', 'light', 'dark']).optional()
  })
  .refine(
    (data) =>
      data.fullName !== undefined ||
      data.email !== undefined ||
      data.avatarUrl !== undefined ||
      data.preferredLanguage !== undefined ||
      data.preferredTheme !== undefined,
    {
      message: 'At least one updatable field must be provided'
    }
  );

export type UpdateProfileInput = z.infer<typeof updateProfileBodySchema>;
