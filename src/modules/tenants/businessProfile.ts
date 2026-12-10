import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { resolveIndustryKey, type IndustryKey } from '../workflows/workflowTemplates.js';

export const INDUSTRY_CATEGORIES = [
  'Retail / Kirana',
  'Wholesale / Trading',
  'Finance / NBFC',
  'Manufacturing / Textiles',
  'Services / Agency',
  'Medical / Clinic',
  'Real Estate / Other'
] as const;

export const PRIMARY_GOALS = ['MORE_LEADS', 'WHATSAPP_CLOSING', 'PAYMENT_RECOVERY', 'REPEAT_ORDERS'] as const;
export const CUSTOMER_TYPES = ['B2C', 'B2B', 'BOTH'] as const;
export const SERVICE_AREAS = ['LOCAL', 'STATE', 'PAN_INDIA'] as const;
export const CUSTOMER_LANGUAGES = ['ta_en', 'tanglish', 'hi', 'en'] as const;
export const BRAND_TONES = ['FRIENDLY_LOCAL', 'PROFESSIONAL', 'URGENT_OFFER'] as const;
export const WORKING_DAYS = ['ALL_DAYS', 'MON_SAT', 'MON_FRI'] as const;

export type PrimaryGoal = (typeof PRIMARY_GOALS)[number];
export type CustomerType = (typeof CUSTOMER_TYPES)[number];
export type ServiceArea = (typeof SERVICE_AREAS)[number];
export type CustomerLanguage = (typeof CUSTOMER_LANGUAGES)[number];
export type BrandTone = (typeof BRAND_TONES)[number];

export const PRIMARY_GOAL_LABELS: Record<PrimaryGoal, string> = {
  MORE_LEADS: 'More Leads via Meta Ads',
  WHATSAPP_CLOSING: 'Auto WhatsApp Sales Closing',
  PAYMENT_RECOVERY: 'Payment / EMI Recovery',
  REPEAT_ORDERS: 'Repeat Orders'
};

export const CUSTOMER_LANGUAGE_LABELS: Record<CustomerLanguage, string> = {
  ta_en: 'Tamil + English',
  tanglish: 'Tanglish',
  hi: 'Hindi',
  en: 'English'
};

export const BRAND_TONE_LABELS: Record<BrandTone, string> = {
  FRIENDLY_LOCAL: 'Friendly Local',
  PROFESSIONAL: 'Professional',
  URGENT_OFFER: 'Urgent / Offer-driven'
};

const timeOfDay = z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24h)');

export const workingHoursSchema = z.object({
  days: z.enum(WORKING_DAYS),
  open: timeOfDay,
  close: timeOfDay
});

export type WorkingHours = z.infer<typeof workingHoursSchema>;

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v.length > 0 ? v : null))
    .nullable()
    .optional();

/** Every intake field is optional: missing answers are filled by industry smart defaults. */
export const businessIntakeFields = {
  productsOrServices: optionalText(1000),
  priceRange: optionalText(120),
  customerType: z.enum(CUSTOMER_TYPES).nullable().optional(),
  serviceArea: z.enum(SERVICE_AREAS).nullable().optional(),
  targetCustomers: optionalText(300),
  primaryGoal: z.enum(PRIMARY_GOALS).nullable().optional(),
  customerLanguages: z.array(z.enum(CUSTOMER_LANGUAGES)).max(CUSTOMER_LANGUAGES.length).optional(),
  brandTone: z.enum(BRAND_TONES).nullable().optional(),
  workingHours: workingHoursSchema.nullable().optional(),
  paymentLink: z
    .string()
    .trim()
    .max(300)
    .refine((v) => v.length === 0 || /^(https:\/\/|upi:\/\/)/i.test(v), 'Payment link must start with https:// or upi://')
    .transform((v) => (v.length > 0 ? v : null))
    .nullable()
    .optional()
};

export const businessIntakeSchema = z.object(businessIntakeFields);
export type BusinessIntakeInput = z.infer<typeof businessIntakeSchema>;

export interface TenantIntakeData {
  productsOrServices?: string | null;
  priceRange?: string | null;
  customerType?: string | null;
  serviceArea?: string | null;
  targetCustomers?: string | null;
  primaryGoal?: string | null;
  customerLanguages?: string[];
  brandTone?: string | null;
  workingHoursJson?: Prisma.InputJsonValue | typeof Prisma.DbNull;
  paymentLink?: string | null;
}

/** Converts validated intake into Prisma Tenant columns, skipping fields the client did not send. */
export function intakeToTenantData(input: Partial<BusinessIntakeInput>): TenantIntakeData {
  const data: TenantIntakeData = {};
  if (input.productsOrServices !== undefined) data.productsOrServices = input.productsOrServices;
  if (input.priceRange !== undefined) data.priceRange = input.priceRange;
  if (input.customerType !== undefined) data.customerType = input.customerType;
  if (input.serviceArea !== undefined) data.serviceArea = input.serviceArea;
  if (input.targetCustomers !== undefined) data.targetCustomers = input.targetCustomers;
  if (input.primaryGoal !== undefined) data.primaryGoal = input.primaryGoal;
  if (input.customerLanguages !== undefined) data.customerLanguages = [...new Set(input.customerLanguages)];
  if (input.brandTone !== undefined) data.brandTone = input.brandTone;
  if (input.workingHours !== undefined) {
    data.workingHoursJson = input.workingHours === null ? Prisma.DbNull : input.workingHours;
  }
  if (input.paymentLink !== undefined) data.paymentLink = input.paymentLink;
  return data;
}

export interface StoredBusinessIntake {
  businessName: string;
  businessCategory: string;
  businessDetails?: string | null;
  city?: string | null;
  state?: string | null;
  upiId?: string | null;
  productsOrServices?: string | null;
  priceRange?: string | null;
  customerType?: string | null;
  serviceArea?: string | null;
  targetCustomers?: string | null;
  primaryGoal?: string | null;
  customerLanguages?: string[] | null;
  brandTone?: string | null;
  workingHoursJson?: unknown;
  paymentLink?: string | null;
}

export interface ResolvedBusinessIntake {
  businessName: string;
  businessCategory: string;
  industryKey: IndustryKey;
  businessDetails: string | null;
  city: string | null;
  productsOrServices: string;
  priceRange: string | null;
  customerType: CustomerType;
  serviceArea: ServiceArea;
  targetCustomers: string;
  primaryGoal: PrimaryGoal;
  customerLanguages: CustomerLanguage[];
  brandTone: BrandTone;
  workingHours: WorkingHours;
  upiId: string | null;
  paymentLink: string | null;
  /** Fields the owner skipped that were filled from industry defaults. */
  defaultedFields: string[];
}

interface IndustryDefaults {
  products: string;
  customerType: CustomerType;
  serviceArea: ServiceArea;
  targetCustomers: string;
  primaryGoal: PrimaryGoal;
  brandTone: BrandTone;
  workingHours: WorkingHours;
}

const INDUSTRY_DEFAULTS: Record<IndustryKey, IndustryDefaults> = {
  retail: {
    products: 'daily groceries and household essentials',
    customerType: 'B2C',
    serviceArea: 'LOCAL',
    targetCustomers: 'Nearby families and regular walk-in customers',
    primaryGoal: 'REPEAT_ORDERS',
    brandTone: 'FRIENDLY_LOCAL',
    workingHours: { days: 'ALL_DAYS', open: '08:00', close: '21:30' }
  },
  wholesale: {
    products: 'bulk stock for shops and resellers',
    customerType: 'B2B',
    serviceArea: 'STATE',
    targetCustomers: 'Retailers, resellers and institutional buyers',
    primaryGoal: 'WHATSAPP_CLOSING',
    brandTone: 'PROFESSIONAL',
    workingHours: { days: 'MON_SAT', open: '09:30', close: '19:30' }
  },
  finance: {
    products: 'personal, business and gold loans with easy EMIs',
    customerType: 'B2C',
    serviceArea: 'LOCAL',
    targetCustomers: 'Salaried and self-employed borrowers in the area',
    primaryGoal: 'PAYMENT_RECOVERY',
    brandTone: 'PROFESSIONAL',
    workingHours: { days: 'MON_SAT', open: '10:00', close: '18:00' }
  },
  manufacturing: {
    products: 'made-to-order industrial products',
    customerType: 'B2B',
    serviceArea: 'PAN_INDIA',
    targetCustomers: 'OEMs, distributors and bulk buyers across India',
    primaryGoal: 'WHATSAPP_CLOSING',
    brandTone: 'PROFESSIONAL',
    workingHours: { days: 'MON_SAT', open: '09:00', close: '18:30' }
  },
  textiles: {
    products: 'sarees, fabrics and ready-made garments',
    customerType: 'BOTH',
    serviceArea: 'PAN_INDIA',
    targetCustomers: 'Boutiques, resellers and retail shoppers',
    primaryGoal: 'WHATSAPP_CLOSING',
    brandTone: 'FRIENDLY_LOCAL',
    workingHours: { days: 'MON_SAT', open: '09:30', close: '20:30' }
  },
  services: {
    products: 'professional services and packages',
    customerType: 'BOTH',
    serviceArea: 'LOCAL',
    targetCustomers: 'Local businesses and individuals who need our services',
    primaryGoal: 'MORE_LEADS',
    brandTone: 'PROFESSIONAL',
    workingHours: { days: 'MON_SAT', open: '10:00', close: '19:00' }
  },
  medical: {
    products: 'consultations, check-ups and treatments',
    customerType: 'B2C',
    serviceArea: 'LOCAL',
    targetCustomers: 'Patients and families in the neighbourhood',
    primaryGoal: 'REPEAT_ORDERS',
    brandTone: 'FRIENDLY_LOCAL',
    workingHours: { days: 'MON_SAT', open: '09:00', close: '20:00' }
  },
  general: {
    products: 'our products and services',
    customerType: 'BOTH',
    serviceArea: 'LOCAL',
    targetCustomers: 'Customers in our area',
    primaryGoal: 'MORE_LEADS',
    brandTone: 'FRIENDLY_LOCAL',
    workingHours: { days: 'MON_SAT', open: '09:30', close: '19:30' }
  }
};

const TAMIL_REGION = /tamil|chennai|coimbatore|madurai|trichy|tiruchi|salem|tirupur|tiruppur|erode|vellore|tirunelveli|thoothukudi|puducherry|pondicherry/i;
const HINDI_REGION =
  /delhi|uttar pradesh|lucknow|kanpur|noida|ghaziabad|bihar|patna|rajasthan|jaipur|madhya pradesh|bhopal|indore|haryana|gurgaon|gurugram|jharkhand|chhattisgarh|uttarakhand|himachal/i;

export function defaultCustomerLanguages(preferredLanguage: string | null | undefined, region: string): CustomerLanguage[] {
  if (preferredLanguage === 'ta') return ['ta_en', 'tanglish'];
  if (preferredLanguage === 'hi') return ['hi', 'en'];
  if (preferredLanguage === 'en') return ['en'];
  if (TAMIL_REGION.test(region)) return ['tanglish', 'en'];
  if (HINDI_REGION.test(region)) return ['hi', 'en'];
  return ['en'];
}

function pickEnum<T extends string>(values: readonly T[], value: string | null | undefined): T | null {
  return value && (values as readonly string[]).includes(value) ? (value as T) : null;
}

export function resolveBusinessIntake(
  stored: StoredBusinessIntake,
  preferredLanguage?: string | null
): ResolvedBusinessIntake {
  const industryKey = resolveIndustryKey(stored.businessCategory, stored.businessDetails);
  const defaults = INDUSTRY_DEFAULTS[industryKey];
  const defaulted: string[] = [];
  const take = <T>(field: string, value: T | null | undefined, fallback: T): T => {
    if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) {
      defaulted.push(field);
      return fallback;
    }
    return value;
  };

  const storedLanguages = (stored.customerLanguages ?? []).filter((l): l is CustomerLanguage =>
    (CUSTOMER_LANGUAGES as readonly string[]).includes(l)
  );
  const parsedHours = workingHoursSchema.safeParse(stored.workingHoursJson);

  const customerLanguages =
    storedLanguages.length > 0
      ? storedLanguages
      : (defaulted.push('customerLanguages'),
        defaultCustomerLanguages(preferredLanguage, `${stored.city ?? ''} ${stored.state ?? ''}`));

  return {
    businessName: stored.businessName,
    businessCategory: stored.businessCategory,
    industryKey,
    businessDetails: stored.businessDetails?.trim() || null,
    city: stored.city?.trim() || null,
    productsOrServices: take('productsOrServices', stored.productsOrServices, defaults.products),
    priceRange: stored.priceRange?.trim() || null,
    customerType: take('customerType', pickEnum(CUSTOMER_TYPES, stored.customerType), defaults.customerType),
    serviceArea: take('serviceArea', pickEnum(SERVICE_AREAS, stored.serviceArea), defaults.serviceArea),
    targetCustomers: take('targetCustomers', stored.targetCustomers, defaults.targetCustomers),
    primaryGoal: take('primaryGoal', pickEnum(PRIMARY_GOALS, stored.primaryGoal), defaults.primaryGoal),
    customerLanguages,
    brandTone: take('brandTone', pickEnum(BRAND_TONES, stored.brandTone), defaults.brandTone),
    workingHours: take('workingHours', parsedHours.success ? parsedHours.data : null, defaults.workingHours),
    upiId: stored.upiId?.trim() || null,
    paymentLink: stored.paymentLink?.trim() || null,
    defaultedFields: defaulted
  };
}

/** True when the owner filled at least one structured intake answer. */
export function hasStructuredIntake(stored: StoredBusinessIntake): boolean {
  return Boolean(
    stored.productsOrServices?.trim() ||
      stored.priceRange?.trim() ||
      stored.customerType ||
      stored.serviceArea ||
      stored.targetCustomers?.trim() ||
      stored.primaryGoal ||
      (stored.customerLanguages && stored.customerLanguages.length > 0) ||
      stored.brandTone ||
      stored.workingHoursJson ||
      stored.paymentLink?.trim()
  );
}

/**
 * Fingerprint segment for the intake answers. Empty when nothing was answered so tenants
 * onboarded before the intake existed keep their current fingerprints.
 */
export function intakeFingerprintPart(stored: StoredBusinessIntake): string {
  if (!hasStructuredIntake(stored)) return '';
  return [
    stored.productsOrServices ?? '',
    stored.priceRange ?? '',
    stored.customerType ?? '',
    stored.serviceArea ?? '',
    stored.targetCustomers ?? '',
    stored.primaryGoal ?? '',
    [...(stored.customerLanguages ?? [])].sort().join(','),
    stored.brandTone ?? '',
    JSON.stringify(stored.workingHoursJson ?? null),
    stored.paymentLink ?? ''
  ]
    .map((part) => part.trim().toLowerCase())
    .join('|');
}

export function computePlaybookFingerprint(stored: StoredBusinessIntake, preferredLanguage?: string | null): string {
  const raw = [
    'pb1',
    stored.businessName.trim().toLowerCase(),
    stored.businessCategory.trim().toLowerCase(),
    (stored.businessDetails ?? '').trim().toLowerCase(),
    (stored.city ?? '').trim().toLowerCase(),
    (stored.upiId ?? '').trim().toLowerCase(),
    (preferredLanguage ?? 'auto').trim().toLowerCase(),
    intakeFingerprintPart(stored)
  ].join('|');
  return crypto.createHash('sha1').update(raw).digest('hex');
}

/** Maps the owner's brand tone + customer languages onto BotConfig.aiSystemTone used by every AI reply. */
export function brandToneToAiSystemTone(tone: BrandTone, languages: CustomerLanguage[]): string {
  const primary = languages[0];
  if (tone === 'FRIENDLY_LOCAL') return 'friendly_local';
  if (primary === 'ta_en' || primary === 'tanglish') return 'professional_tamil_english';
  if (primary === 'hi') return 'professional_hindi_english';
  if (tone === 'PROFESSIONAL' && languages.length === 1 && primary === 'en') return 'formal_english';
  return 'auto_match';
}

/** Language code understood by the workflow AI message writer (`describeLanguage`). */
export function primaryMessageLanguage(languages: CustomerLanguage[], fallback: string): string {
  switch (languages[0]) {
    case 'ta_en':
    case 'tanglish':
      return 'tanglish';
    case 'hi':
      return 'hinglish';
    case 'en':
      return 'en';
    default:
      return fallback;
  }
}

const DAY_LABELS: Record<WorkingHours['days'], string> = {
  ALL_DAYS: 'All days',
  MON_SAT: 'Mon–Sat',
  MON_FRI: 'Mon–Fri'
};

function to12h(hhmm: string): string {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${hour} ${suffix}` : `${hour}:${String(m).padStart(2, '0')} ${suffix}`;
}

export function formatWorkingHours(hours: WorkingHours): string {
  return `${DAY_LABELS[hours.days]}, ${to12h(hours.open)} – ${to12h(hours.close)}`;
}

export function paymentLineFor(intake: Pick<ResolvedBusinessIntake, 'upiId' | 'paymentLink'>): string {
  if (intake.paymentLink) return `Pay here: ${intake.paymentLink}`;
  if (intake.upiId) return `Pay by UPI: ${intake.upiId}`;
  return '';
}

// ---------- Quick-action chips ----------

export interface QuickActionChip {
  key: string;
  label: string;
  prompt: string;
  iconKind: 'ads' | 'dot' | 'spark';
}

export const DEFAULT_QUICK_ACTIONS: QuickActionChip[] = [
  { key: 'launch_offer_ad', label: 'Launch Offer Ad', prompt: 'Launch a Meta offer ad for my business', iconKind: 'ads' },
  { key: 'follow_up_hot_leads', label: 'Follow Up Hot Leads', prompt: 'Follow up my hot leads on WhatsApp', iconKind: 'dot' },
  { key: 'send_todays_offer', label: "Send Today's Offer", prompt: "Draft today's offer message for my customers", iconKind: 'spark' },
  { key: 'check_pending_dues', label: 'Check Pending Dues', prompt: 'Show my pending dues', iconKind: 'dot' }
];

const MAX_QUICK_ACTIONS = 6;

/** Default chips always lead; AI chips are appended when they are not near-duplicates. */
export function mergeQuickActions(ai: QuickActionChip[]): QuickActionChip[] {
  const merged = [...DEFAULT_QUICK_ACTIONS];
  const seen = new Set(merged.flatMap((c) => [c.key, c.label.toLowerCase()]));
  const intents = [/\bad(s)?\b|campaign/i, /hot lead|follow.?up/i, /offer/i, /dues|pending|overdue|payment/i];
  for (const chip of ai) {
    if (merged.length >= MAX_QUICK_ACTIONS) break;
    if (seen.has(chip.key) || seen.has(chip.label.toLowerCase())) continue;
    if (intents.some((intent) => intent.test(chip.label))) continue;
    merged.push(chip);
    seen.add(chip.key);
    seen.add(chip.label.toLowerCase());
  }
  return merged;
}

// ---------- Sales playbook ----------

const playbookText = (max: number) => z.string().trim().min(2).max(max);

export const salesPlaybookSchema = z.object({
  persona: z.object({
    name: playbookText(40),
    role: playbookText(160),
    intro: playbookText(400),
    tone: playbookText(200),
    languages: z.array(playbookText(40)).min(1).max(4),
    doList: z.array(playbookText(200)).min(1).max(6),
    dontList: z.array(playbookText(200)).min(1).max(6)
  }),
  faqs: z.array(z.object({ question: playbookText(200), answer: playbookText(500) })).min(1).max(8),
  objections: z.array(z.object({ objection: playbookText(200), response: playbookText(500) })).min(1).max(6),
  qualification: z.object({
    hot: z.array(playbookText(200)).min(1).max(5),
    warm: z.array(playbookText(200)).min(1).max(5),
    cold: z.array(playbookText(200)).min(1).max(5)
  }),
  offerIdeas: z.array(playbookText(240)).max(4).default([])
});

export type SalesPlaybookContent = z.infer<typeof salesPlaybookSchema>;

export interface FollowUpStep {
  step: string;
  delay: string;
  purpose: string;
}

/** Mirrors the waits in the `common_lead_cadence` workflow (2h, +22h, +48h, +96h). */
export const FOLLOW_UP_SCHEDULE: FollowUpStep[] = [
  { step: 'greeting', delay: 'Instant', purpose: 'Warm greeting + one qualifying question' },
  { step: 'follow_up_1', delay: '+2 hours', purpose: 'Gentle check-in, offer help choosing' },
  { step: 'follow_up_2', delay: '+24 hours', purpose: 'One strong reason to buy from you' },
  { step: 'follow_up_3', delay: '+3 days', purpose: 'Ask for a quick call or best time' },
  { step: 'follow_up_4', delay: '+7 days', purpose: 'Friendly door-open message, then a call task for you' }
];

export const DAILY_BRIEFING_HOUR_IST = 9;

interface IndustryPlaybookSeed {
  role: string;
  faqs: (i: ResolvedBusinessIntake) => Array<{ question: string; answer: string }>;
  objections: Array<{ objection: string; response: string }>;
  hot: string[];
  warm: string[];
  cold: string[];
  offerIdeas: string[];
}

const PLAYBOOK_SEEDS: Record<IndustryKey, IndustryPlaybookSeed> = {
  retail: {
    role: 'Friendly shop assistant who takes WhatsApp orders and brings customers back every month',
    faqs: (i) => [
      { question: 'Do you deliver?', answer: `Yes, we deliver nearby${i.city ? ` in ${i.city}` : ''}. Share your area and list, and we will confirm the delivery time.` },
      { question: 'Can I order on WhatsApp?', answer: 'Yes! Just send your item list here and we will pack it and share the total.' }
    ],
    objections: [
      { objection: 'It is cheaper elsewhere', response: 'We keep fair prices with fresh stock and quick home delivery. Share your list and I will check the best price for you.' },
      { objection: 'I will come later', response: 'Sure! I can keep your items packed so you can just pick them up. What time suits you?' }
    ],
    hot: ['Sends an item list or asks for the total', 'Asks about delivery today', 'Ready to pay by UPI'],
    warm: ['Asks about price or availability of an item', 'Asks about offers'],
    cold: ['Only says hi / no reply after follow-ups', 'Outside the delivery area'],
    offerIdeas: ['Weekend combo pack on daily essentials', 'Free home delivery above a minimum order']
  },
  wholesale: {
    role: 'Trade desk executive who qualifies bulk enquiries and follows up on every quote',
    faqs: () => [
      { question: 'What is the minimum order quantity?', answer: 'MOQ depends on the item. Share the product and quantity, and we will send a quote with the best slab rate.' },
      { question: 'Do you give credit?', answer: 'Credit terms are available for regular trade buyers after the first few orders. The first order is on advance or UPI.' }
    ],
    objections: [
      { objection: 'Your rate is high', response: 'Our rates include consistent quality and on-time dispatch. Tell me your quantity, and I will check a better slab rate for you.' },
      { objection: 'Send the price list, I will check', response: 'Sure. Which items and quantities do you need most? I will send exact rates so you can compare easily.' }
    ],
    hot: ['Shares exact product + quantity', 'Asks for a quote or invoice', 'Asks about dispatch date'],
    warm: ['Asks for a price list or MOQ', 'Regular buyer asking about new stock'],
    cold: ['Asks for a single piece at retail', 'No reply after the quote follow-ups'],
    offerIdeas: ['Slab discount on bulk quantities', 'Early-payment discount for trade buyers']
  },
  finance: {
    role: 'Loan advisor who checks eligibility on WhatsApp, collects documents and handles EMI reminders',
    faqs: () => [
      { question: 'What documents are needed?', answer: 'Usually Aadhaar, PAN, last 3 months bank statement and income proof. We will confirm the exact list for your loan type.' },
      { question: 'How fast is approval?', answer: 'Once documents are complete, our team reviews quickly and updates you. We never promise approval before the check.' }
    ],
    objections: [
      { objection: 'Interest rate is high', response: 'Rates depend on your profile. Share your income and loan amount, and our advisor will explain the best option clearly.' },
      { objection: 'I will think about it', response: 'No problem. Shall I send the document checklist so you are ready whenever you decide?' }
    ],
    hot: ['Shares loan amount and income details', 'Ready to send documents', 'Asks how to apply today'],
    warm: ['Asks about interest rate or eligibility', 'Comparing with another lender'],
    cold: ['No income proof / not eligible', 'No reply after follow-ups'],
    offerIdeas: ['Zero processing fee for this month', 'Quick doorstep document pickup']
  },
  manufacturing: {
    role: 'Sales engineer who collects RFQ specs, sends quotes and confirms orders',
    faqs: () => [
      { question: 'Can you make to our specification?', answer: 'Yes. Share the drawing or specs, quantity and delivery location, and we will send a quote.' },
      { question: 'What is the lead time?', answer: 'Lead time depends on quantity and material. We confirm it with the quote.' }
    ],
    objections: [
      { objection: 'Another supplier quoted lower', response: 'We focus on consistent quality and on-time delivery. Share the quantity, and we will see how close we can get.' },
      { objection: 'Need samples first', response: 'Sure, we can arrange a sample. Please share the specs and delivery address.' }
    ],
    hot: ['Shares drawing/specs + quantity', 'Asks for a formal quote or PO process', 'Gives a delivery deadline'],
    warm: ['Asks about capabilities or materials', 'Requests a sample'],
    cold: ['Very small one-off quantity', 'No reply after quote follow-ups'],
    offerIdeas: ['Priority dispatch for repeat buyers', 'Volume pricing for annual contracts']
  },
  textiles: {
    role: 'Collection specialist who shares new designs, takes orders and follows up on payments',
    faqs: () => [
      { question: 'Can I see the latest collection?', answer: 'Yes! Tell me what you are looking for (type, colour, budget), and I will share matching designs here.' },
      { question: 'Do you sell in bulk to boutiques?', answer: 'Yes, we supply boutiques and resellers with bulk rates. Share the quantity you need.' }
    ],
    objections: [
      { objection: 'Price is high', response: 'Our pieces are quality checked with fine finishing. Tell me your budget, and I will share the best designs in that range.' },
      { objection: 'I will check other shops', response: 'Sure! Shall I keep your favourite design reserved for a day so you do not miss it?' }
    ],
    hot: ['Picks a design and asks for price/stock', 'Asks for bulk rates with quantity', 'Ready to pay advance'],
    warm: ['Asks for the catalogue or new arrivals', 'Asks about colours/sizes'],
    cold: ['Only browsing, no reply after follow-ups'],
    offerIdeas: ['Festival collection preview for regular buyers', 'Bulk rate for boutiques']
  },
  services: {
    role: 'Client coordinator who books discovery calls and follows up on proposals',
    faqs: () => [
      { question: 'How does it work?', answer: 'We start with a short call to understand your needs, then share a clear proposal with timelines and pricing.' },
      { question: 'Can we talk on a call?', answer: 'Of course. Share a convenient time and we will call you.' }
    ],
    objections: [
      { objection: 'It is too expensive', response: 'We can tailor the scope to your budget. What result matters most to you right now?' },
      { objection: 'Not now, maybe later', response: 'No problem. Shall I check back next week with a quick idea for your business?' }
    ],
    hot: ['Agrees to a call or meeting', 'Shares budget and timeline', 'Asks for a proposal'],
    warm: ['Asks how it works or for past work', 'Comparing providers'],
    cold: ['No clear need or budget', 'No reply after follow-ups'],
    offerIdeas: ['Free 15-minute consultation', 'Starter package for first-time clients']
  },
  medical: {
    role: 'Clinic front-desk assistant who books appointments and reminds patients about follow-up visits',
    faqs: (i) => [
      { question: 'How do I book an appointment?', answer: 'Share your name, preferred date and time, and we will confirm the slot here.' },
      { question: 'What are the clinic timings?', answer: `We are open ${formatWorkingHours(i.workingHours)}.` }
    ],
    objections: [
      { objection: 'Consultation fee is high', response: 'We focus on careful diagnosis and follow-up care. Our team can explain charges before your visit.' },
      { objection: 'I will come when free', response: 'Sure. Shall I keep a slot for you this week so you do not have to wait?' }
    ],
    hot: ['Asks for an appointment slot today/tomorrow', 'Shares symptoms and wants to visit'],
    warm: ['Asks about timings, doctors or charges'],
    cold: ['General question only, no reply after follow-ups'],
    offerIdeas: ['Free follow-up visit within 7 days', 'Family health check-up package']
  },
  general: {
    role: 'Helpful sales assistant who answers enquiries, follows up and closes sales on WhatsApp',
    faqs: () => [
      { question: 'How can I order?', answer: 'Just tell me what you need here on WhatsApp, and I will share details and the next step.' },
      { question: 'Can someone call me?', answer: 'Sure! Share a good time and our team will call you.' }
    ],
    objections: [
      { objection: 'It is expensive', response: 'We focus on quality and good service. Tell me your budget and I will suggest the best option.' },
      { objection: 'I will decide later', response: 'No problem. Shall I check back in a couple of days?' }
    ],
    hot: ['Asks for price + availability and wants to buy', 'Ready to pay or book'],
    warm: ['Asks general questions about products/services'],
    cold: ['No clear need, no reply after follow-ups'],
    offerIdeas: ['First-order discount for new customers']
  }
};

const TONE_DESCRIPTIONS: Record<BrandTone, string> = {
  FRIENDLY_LOCAL: 'Warm, neighbourly and casual, like a trusted local shop owner',
  PROFESSIONAL: 'Polite, clear and respectful, like a trusted business advisor',
  URGENT_OFFER: 'Energetic and offer-led with a clear deadline, never pushy or misleading'
};

function greetingWord(languages: CustomerLanguage[]): string {
  const primary = languages[0];
  if (primary === 'ta_en' || primary === 'tanglish') return 'Vanakkam';
  if (primary === 'hi') return 'Namaste';
  return 'Hi';
}

/** Ready-to-use playbook built only from the owner's answers, so setup never waits on AI. */
export function buildDeterministicPlaybook(intake: ResolvedBusinessIntake): SalesPlaybookContent {
  const seed = PLAYBOOK_SEEDS[intake.industryKey];
  const payLine = paymentLineFor(intake);
  const hours = formatWorkingHours(intake.workingHours);

  const faqs = [
    {
      question: 'What do you offer?',
      answer: `${intake.businessName} offers ${intake.productsOrServices}${intake.priceRange ? `, typically ${intake.priceRange}` : ''}.`
    },
    ...seed.faqs(intake),
    { question: 'What are your timings?', answer: `We are available ${hours}. You can message us anytime here.` },
    {
      question: 'How can I pay?',
      answer: payLine ? `${payLine}. Please share a screenshot after payment.` : 'You can pay by UPI, cash or bank transfer. We will share details with your bill.'
    }
  ];
  const uniqueFaqs = faqs.filter((f, idx) => faqs.findIndex((x) => x.question === f.question) === idx).slice(0, 8);

  const offerIdeas = intake.brandTone === 'URGENT_OFFER'
    ? [...seed.offerIdeas.map((o) => `${o} (valid this week only)`)]
    : [...seed.offerIdeas];

  return {
    persona: {
      name: 'Jeenu',
      role: `${seed.role} for ${intake.businessName}`,
      intro: `${greetingWord(intake.customerLanguages)}! I'm Jeenu from ${intake.businessName}. We offer ${intake.productsOrServices}. How can I help you today?`,
      tone: TONE_DESCRIPTIONS[intake.brandTone],
      languages: intake.customerLanguages.map((l) => CUSTOMER_LANGUAGE_LABELS[l]),
      doList: [
        'Reply within seconds and ask one simple question at a time',
        `Mention ${intake.businessName} and what we sell naturally`,
        payLine ? `Share the payment option when the customer is ready: ${payLine}` : 'Share payment details only when the customer is ready',
        'Hand over to the owner for custom quotes or complaints'
      ],
      dontList: [
        'Never invent prices, discounts, stock or approvals',
        'Never pressure or spam the customer',
        `Never message outside working hours (${hours}) except to reply`
      ]
    },
    faqs: uniqueFaqs,
    objections: seed.objections,
    qualification: { hot: seed.hot, warm: seed.warm, cold: seed.cold },
    offerIdeas: offerIdeas.slice(0, 4)
  };
}

/** Compact instruction block injected into AI replies so every message follows the tenant's playbook. */
export function playbookToInstructions(playbook: SalesPlaybookContent): string {
  const lines = [
    `Tenant sales persona: ${playbook.persona.role}. Tone: ${playbook.persona.tone}. Languages: ${playbook.persona.languages.join(', ')}.`,
    `Do: ${playbook.persona.doList.join('; ')}.`,
    `Don't: ${playbook.persona.dontList.join('; ')}.`,
    `FAQ: ${playbook.faqs.map((f) => `Q "${f.question}" A "${f.answer}"`).join(' | ')}`,
    `Objections: ${playbook.objections.map((o) => `"${o.objection}" -> ${o.response}`).join(' | ')}`,
    `Lead is HOT if: ${playbook.qualification.hot.join('; ')}. WARM if: ${playbook.qualification.warm.join('; ')}. COLD if: ${playbook.qualification.cold.join('; ')}.`
  ];
  return lines.join('\n').slice(0, 3500);
}
