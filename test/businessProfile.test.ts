import { describe, expect, it } from 'vitest';
import {
  DEFAULT_QUICK_ACTIONS,
  brandToneToAiSystemTone,
  buildDeterministicPlaybook,
  businessIntakeSchema,
  computePlaybookFingerprint,
  formatWorkingHours,
  intakeFingerprintPart,
  intakeToTenantData,
  mergeQuickActions,
  playbookToInstructions,
  resolveBusinessIntake,
  salesPlaybookSchema
} from '../src/modules/tenants/businessProfile.js';
import { resolveIndustryKey } from '../src/modules/workflows/workflowTemplates.js';

const kirana = {
  businessName: 'Sri Murugan Stores',
  businessCategory: 'Retail / Kirana',
  businessDetails: 'Grocery and provision store in Madurai',
  city: 'Madurai',
  state: 'Tamil Nadu',
  upiId: 'murugan@okaxis'
};

const nbfc = {
  businessName: 'Lakshmi Finance',
  businessCategory: 'Finance / NBFC',
  businessDetails: 'Gold loans and two-wheeler loans',
  city: 'Coimbatore',
  state: 'Tamil Nadu',
  upiId: null
};

describe('resolveIndustryKey with onboarding categories', () => {
  it('maps every canonical category', () => {
    expect(resolveIndustryKey('Retail / Kirana')).toBe('retail');
    expect(resolveIndustryKey('Wholesale / Trading')).toBe('wholesale');
    expect(resolveIndustryKey('Finance / NBFC')).toBe('finance');
    expect(resolveIndustryKey('Services / Agency')).toBe('services');
    expect(resolveIndustryKey('Medical / Clinic')).toBe('medical');
  });

  it('lets details decide combined categories', () => {
    expect(resolveIndustryKey('Manufacturing / Textiles', 'We weave cotton sarees')).toBe('textiles');
    expect(resolveIndustryKey('Manufacturing / Textiles', 'CNC machined auto parts')).toBe('manufacturing');
    expect(resolveIndustryKey('Manufacturing / Textiles', '')).toBe('manufacturing');
    expect(resolveIndustryKey('Manufacturing/Textiles', 'garment exporter')).toBe('textiles');
    expect(resolveIndustryKey('Real Estate / Other', '')).toBe('general');
    expect(resolveIndustryKey('Real Estate / Other', 'Dental clinic')).toBe('medical');
  });

  it('keeps legacy free-text categories working', () => {
    expect(resolveIndustryKey('Kirana Store')).toBe('retail');
    expect(resolveIndustryKey('General', 'loan agency')).toBe('finance');
  });
});

describe('resolveBusinessIntake smart defaults', () => {
  it('fills skipped answers from the industry and region', () => {
    const intake = resolveBusinessIntake(kirana, 'auto');
    expect(intake.industryKey).toBe('retail');
    expect(intake.customerType).toBe('B2C');
    expect(intake.serviceArea).toBe('LOCAL');
    expect(intake.primaryGoal).toBe('REPEAT_ORDERS');
    expect(intake.brandTone).toBe('FRIENDLY_LOCAL');
    expect(intake.customerLanguages).toEqual(['tanglish', 'en']);
    expect(intake.defaultedFields).toEqual(
      expect.arrayContaining(['productsOrServices', 'customerType', 'primaryGoal', 'customerLanguages', 'workingHours'])
    );
  });

  it('gives an NBFC recovery-first professional defaults', () => {
    const intake = resolveBusinessIntake(nbfc, 'en');
    expect(intake.industryKey).toBe('finance');
    expect(intake.primaryGoal).toBe('PAYMENT_RECOVERY');
    expect(intake.brandTone).toBe('PROFESSIONAL');
    expect(intake.customerLanguages).toEqual(['en']);
  });

  it('keeps owner answers over defaults and ignores unknown enum values', () => {
    const intake = resolveBusinessIntake(
      {
        ...kirana,
        productsOrServices: 'Rice, dal, oil',
        primaryGoal: 'MORE_LEADS',
        brandTone: 'NOT_A_TONE',
        customerLanguages: ['hi', 'xx'],
        workingHoursJson: { days: 'MON_SAT', open: '07:00', close: '22:00' }
      },
      'auto'
    );
    expect(intake.productsOrServices).toBe('Rice, dal, oil');
    expect(intake.primaryGoal).toBe('MORE_LEADS');
    expect(intake.brandTone).toBe('FRIENDLY_LOCAL');
    expect(intake.customerLanguages).toEqual(['hi']);
    expect(formatWorkingHours(intake.workingHours)).toBe('Mon–Sat, 7 AM – 10 PM');
    expect(intake.defaultedFields).not.toContain('productsOrServices');
    expect(intake.defaultedFields).toContain('brandTone');
  });
});

describe('intake validation and persistence mapping', () => {
  it('rejects non-https payment links and bad hours', () => {
    expect(businessIntakeSchema.safeParse({ paymentLink: 'javascript:alert(1)' }).success).toBe(false);
    expect(businessIntakeSchema.safeParse({ paymentLink: 'https://rzp.io/l/shop' }).success).toBe(true);
    expect(businessIntakeSchema.safeParse({ workingHours: { days: 'MON_SAT', open: '25:00', close: '10:00' } }).success).toBe(
      false
    );
  });

  it('only maps fields the client sent', () => {
    const parsed = businessIntakeSchema.parse({ brandTone: 'URGENT_OFFER', customerLanguages: ['en', 'en', 'hi'] });
    expect(intakeToTenantData(parsed)).toEqual({ brandTone: 'URGENT_OFFER', customerLanguages: ['en', 'hi'] });
  });
});

describe('brand tone mapping', () => {
  it('maps onto the BotConfig tones the AI reply prompts understand', () => {
    expect(brandToneToAiSystemTone('FRIENDLY_LOCAL', ['tanglish'])).toBe('friendly_local');
    expect(brandToneToAiSystemTone('PROFESSIONAL', ['ta_en', 'en'])).toBe('professional_tamil_english');
    expect(brandToneToAiSystemTone('PROFESSIONAL', ['hi'])).toBe('professional_hindi_english');
    expect(brandToneToAiSystemTone('PROFESSIONAL', ['en'])).toBe('formal_english');
    expect(brandToneToAiSystemTone('URGENT_OFFER', ['en', 'hi'])).toBe('auto_match');
  });
});

describe('deterministic sales playbook', () => {
  it('is tailored per business and passes its own schema', () => {
    const retail = buildDeterministicPlaybook(resolveBusinessIntake({ ...kirana, productsOrServices: 'Rice, dal, oil' }, 'auto'));
    const finance = buildDeterministicPlaybook(resolveBusinessIntake(nbfc, 'en'));

    expect(salesPlaybookSchema.safeParse(retail).success).toBe(true);
    expect(salesPlaybookSchema.safeParse(finance).success).toBe(true);

    expect(retail.persona.intro).toContain('Vanakkam');
    expect(retail.persona.intro).toContain('Sri Murugan Stores');
    expect(retail.faqs[0]?.answer).toContain('Rice, dal, oil');
    expect(retail.faqs.some((f) => f.answer.includes('murugan@okaxis'))).toBe(true);
    expect(retail.persona.role).toMatch(/shop assistant/i);

    expect(finance.persona.intro.startsWith('Hi!')).toBe(true);
    expect(finance.persona.role).toMatch(/loan advisor/i);
    expect(finance.qualification.hot.join(' ')).toMatch(/loan amount/i);
    expect(JSON.stringify(finance)).not.toContain('Sri Murugan');
    expect(JSON.stringify(retail)).not.toContain('Lakshmi Finance');

    expect(playbookToInstructions(finance)).toContain('Lead is HOT if');
  });
});

describe('quick-action chips', () => {
  it('always leads with the 4 default chips and drops overlapping AI chips', () => {
    const merged = mergeQuickActions([
      { key: 'hot_leads', label: 'Hot Leads', prompt: 'Show my hot leads', iconKind: 'dot' },
      { key: 'emi_due', label: 'EMIs Due Today', prompt: 'Show EMIs due today', iconKind: 'dot' },
      { key: 'kyc', label: 'KYC Pending', prompt: 'Show pending KYC', iconKind: 'spark' },
      { key: 'gold_rate', label: 'Gold Rate Post', prompt: 'Post today gold rate', iconKind: 'spark' }
    ]);
    expect(merged.slice(0, 4).map((c) => c.label)).toEqual(DEFAULT_QUICK_ACTIONS.map((c) => c.label));
    expect(merged.map((c) => c.label)).not.toContain('Hot Leads');
    expect(merged).toHaveLength(6);
  });
});

describe('fingerprints', () => {
  it('leave tenants without intake answers unchanged', () => {
    expect(intakeFingerprintPart(kirana)).toBe('');
  });

  it('change when an intake answer changes', () => {
    const a = computePlaybookFingerprint({ ...kirana, brandTone: 'PROFESSIONAL' }, 'auto');
    const b = computePlaybookFingerprint({ ...kirana, brandTone: 'URGENT_OFFER' }, 'auto');
    expect(a).not.toBe(b);
  });
});
