import { OAuthProvider } from '@prisma/client';
import { z } from 'zod';
import { UPI_ID_REGEX } from '../../utils/upi.js';
import { businessIntakeFields, salesPlaybookSchema } from './businessProfile.js';

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const BANK_ACCOUNT_REGEX = /^\d{6,20}$/;

export const createTenantBodySchema = z.object({
  businessName: z.string().trim().min(2).max(160),
  gstin: z
    .string()
    .trim()
    .toUpperCase()
    .regex(GSTIN_REGEX, 'Invalid GSTIN format')
    .optional(),
  businessAddress: z.string().trim().min(5).max(500).optional(),
  businessCategory: z.string().trim().min(2).max(100)
});

export const updateBotConfigBodySchema = z
  .object({
    autoOutreachEnabled: z.boolean().optional(),
    aiCloserEnabled: z.boolean().optional(),
    autoRecoveryEnabled: z.boolean().optional(),
    aiSystemTone: z.string().trim().min(2).max(100).optional(),
    reminderDaysBefore: z.number().int().min(0).max(30).optional()
  })
  .refine(
    (data) =>
      data.autoOutreachEnabled !== undefined ||
      data.aiCloserEnabled !== undefined ||
      data.autoRecoveryEnabled !== undefined ||
      data.aiSystemTone !== undefined ||
      data.reminderDaysBefore !== undefined,
    {
      message: 'At least one BotConfig field must be provided'
    }
  );

export const oauthProviderParamsSchema = z.object({
  provider: z.nativeEnum(OAuthProvider)
});

export const oauthCallbackQuerySchema = z.object({
  code: z.string().min(1).optional(),
  state: z.string().min(1),
  error: z.string().optional(),
  error_description: z.string().optional()
});

export const updateUpiConfigBodySchema = z
  .object({
    upiId: z
      .string()
      .trim()
      .regex(UPI_ID_REGEX, 'Enter a valid UPI ID (e.g. business@okaxis)')
      .optional()
      .or(z.literal('')),
    upiPayeeName: z.string().trim().min(2).max(120).optional().or(z.literal('')),
    bankName: z.string().trim().min(2).max(120).optional().or(z.literal('')),
    bankAccountHolder: z.string().trim().min(2).max(120).optional().or(z.literal('')),
    bankAccountNumber: z
      .string()
      .trim()
      .regex(BANK_ACCOUNT_REGEX, 'Enter a valid bank account number (6-20 digits)')
      .optional()
      .or(z.literal('')),
    bankIfscCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(IFSC_REGEX, 'Enter a valid 11-character IFSC code (e.g. SBIN0001234)')
      .optional()
      .or(z.literal(''))
  })
  .refine(
    (data) =>
      Boolean(data.upiId?.trim()) ||
      Boolean(data.bankName?.trim()) ||
      Boolean(data.bankAccountHolder?.trim()) ||
      Boolean(data.bankAccountNumber?.trim()) ||
      Boolean(data.bankIfscCode?.trim()),
    {
      message: 'Enter a UPI ID or bank account details'
    }
  );

export const tenantOnboardingBodySchema = z.object({
  ownerName: z.string().trim().min(2).max(120).optional(),
  businessName: z.string().trim().min(2).max(160),
  industry: z.string().trim().min(2).max(100),
  businessDetails: z.string().trim().max(3000).optional(),
  country: z.string().trim().min(2).max(80).default('India'),
  city: z.string().trim().min(2).max(100).optional(),
  state: z.string().trim().min(2).max(100).optional(),
  businessPhone: z
    .string()
    .trim()
    .refine((val) => val.replace(/\D/g, '').length >= 7, {
      message: 'Business phone must contain at least 7 digits'
    })
    .optional(),
  preferredLanguage: z.enum(['auto', 'ta', 'en', 'hi', 'te', 'kn', 'ml']).default('auto'),
  currencyCode: z.string().trim().min(3).max(8).default('INR'),
  gstin: z.string().trim().toUpperCase().max(32).optional(),
  businessAddress: z.string().trim().min(3).max(500).optional(),
  upiId: z
    .string()
    .trim()
    .regex(UPI_ID_REGEX, 'Enter a valid UPI ID (e.g. business@okaxis)')
    .optional(),
  bankName: z.string().trim().min(2).max(120).optional(),
  bankAccountHolder: z.string().trim().min(2).max(120).optional(),
  bankAccountNumber: z
    .string()
    .trim()
    .regex(BANK_ACCOUNT_REGEX, 'Enter a valid bank account number (6-20 digits)')
    .optional(),
  bankIfscCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(IFSC_REGEX, 'Enter a valid 11-character IFSC code (e.g. SBIN0001234)')
    .optional(),
  ...businessIntakeFields
});

/** Autosave runs while the owner is typing, so half-typed intake values are dropped instead of rejected. */
const f = businessIntakeFields;
const draftIntakeFields = {
  productsOrServices: f.productsOrServices.catch(undefined),
  priceRange: f.priceRange.catch(undefined),
  customerType: f.customerType.catch(undefined),
  serviceArea: f.serviceArea.catch(undefined),
  targetCustomers: f.targetCustomers.catch(undefined),
  primaryGoal: f.primaryGoal.catch(undefined),
  customerLanguages: f.customerLanguages.catch(undefined),
  brandTone: f.brandTone.catch(undefined),
  workingHours: f.workingHours.catch(undefined),
  paymentLink: f.paymentLink.catch(undefined)
};

export const onboardingDraftBodySchema = z.object({
  ...draftIntakeFields,
  ownerName: z.string().max(120).optional(),
  businessName: z.string().max(160).optional(),
  industry: z.string().max(100).optional(),
  businessDetails: z.string().max(3000).optional(),
  country: z.string().max(80).optional(),
  city: z.string().max(100).optional(),
  state: z.string().max(100).optional(),
  businessPhone: z.string().max(30).optional(),
  currencyCode: z.string().max(8).optional(),
  preferredLanguage: z.enum(['auto', 'ta', 'en', 'hi', 'te', 'kn', 'ml']).optional(),
  gstin: z.string().max(32).optional(),
  businessAddress: z.string().max(500).optional(),
  upiId: z.string().max(120).optional(),
  bankName: z.string().max(120).optional(),
  bankAccountHolder: z.string().max(120).optional(),
  bankAccountNumber: z.string().max(24).optional(),
  bankIfscCode: z.string().max(16).optional(),
  onboardingStep: z.number().int().min(1).max(3).optional()
});

export const updateBusinessProfileBodySchema = z
  .object({
    businessName: z.string().trim().min(2).max(160).optional(),
    industry: z.string().trim().min(2).max(100).optional(),
    businessDetails: z.string().trim().max(3000).optional(),
    city: z.string().trim().min(2).max(100).optional(),
    state: z.string().trim().min(2).max(100).optional(),
    upiId: z
      .string()
      .trim()
      .regex(UPI_ID_REGEX, 'Enter a valid UPI ID (e.g. business@okaxis)')
      .optional()
      .or(z.literal('')),
    ...businessIntakeFields
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: 'At least one business profile field must be provided'
  });

export const updateSalesPlaybookBodySchema = z.union([
  z.object({ playbook: salesPlaybookSchema }),
  z.object({ resetToAuto: z.literal(true) })
]);

export const polishBusinessDetailsBodySchema = z.object({
  businessName: z.string().trim().min(1).max(160).optional(),
  industry: z.string().trim().min(1).max(100).optional(),
  rawText: z.string().trim().min(4).max(3000),
  preferredLanguage: z.enum(['auto', 'ta', 'en', 'hi', 'te', 'kn', 'ml']).default('auto')
});

export const createMetaAdCampaignBodySchema = z.object({
  campaignName: z.string().trim().min(2).max(120).optional(),
  objective: z
    .enum([
      'OUTCOME_TRAFFIC',
      'OUTCOME_ENGAGEMENT',
      'OUTCOME_LEADS',
      'OUTCOME_AWARENESS'
    ])
    .optional(),
  dailyBudgetInr: z.coerce.number().min(100).max(500000).optional(),
  city: z.string().trim().min(2).max(120).optional(),
  targetAudience: z.string().trim().min(2).max(200).optional(),
  audienceSegments: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
  ageMin: z.coerce.number().int().min(18).max(64).optional(),
  ageMax: z.coerce.number().int().min(18).max(65).optional(),
  gender: z.enum(['ALL', 'MALE', 'FEMALE']).optional(),
  callToActionType: z
    .enum(['CALL_NOW', 'WHATSAPP_MESSAGE', 'LEARN_MORE', 'SIGN_UP'])
    .optional(),
  ctaPhoneNumber: z.string().trim().min(6).max(24).optional(),
  startDate: z.string().trim().max(40).optional(),
  endDate: z.string().trim().max(40).optional(),
  mediaType: z.enum(['NONE', 'IMAGE', 'VIDEO']).optional(),
  mediaAssetId: z.string().trim().max(120).optional(),
  headline: z.string().trim().min(2).max(100).optional(),
  primaryText: z.string().trim().min(5).max(500).optional(),
  destinationUrl: z.string().url().optional(),
  activateImmediately: z.boolean().optional()
});

export const metaCampaignParamsSchema = z.object({
  campaignId: z.string().trim().min(3).max(80)
});

export const updateMetaCampaignStatusBodySchema = z.object({
  status: z.enum(['ACTIVE', 'PAUSED'])
});

export type CreateTenantInput = z.infer<typeof createTenantBodySchema>;
export type UpdateBotConfigInput = z.infer<typeof updateBotConfigBodySchema>;
export type OAuthProviderParams = z.infer<typeof oauthProviderParamsSchema>;
export type OAuthCallbackQuery = z.infer<typeof oauthCallbackQuerySchema>;
export type UpdateUpiConfigInput = z.infer<typeof updateUpiConfigBodySchema>;
export type TenantOnboardingInput = z.infer<typeof tenantOnboardingBodySchema>;
export type OnboardingDraftInput = z.infer<typeof onboardingDraftBodySchema>;
export type UpdateBusinessProfileInput = z.infer<typeof updateBusinessProfileBodySchema>;
export type UpdateSalesPlaybookInput = z.infer<typeof updateSalesPlaybookBodySchema>;
export type PolishBusinessDetailsInput = z.infer<typeof polishBusinessDetailsBodySchema>;
export type CreateMetaAdCampaignInput = z.infer<typeof createMetaAdCampaignBodySchema>;
export type MetaCampaignParams = z.infer<typeof metaCampaignParamsSchema>;
export type UpdateMetaCampaignStatusInput = z.infer<typeof updateMetaCampaignStatusBodySchema>;
