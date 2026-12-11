import crypto from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const LEAD_A = '33333333-3333-4333-8333-333333333333';

interface CallRow {
  id: string;
  tenantId: string;
  leadId: string;
  provider: string;
  providerCallId: string | null;
  status: string;
  outcome: string | null;
  webhookToken: string;
  createdAt: Date;
  summary: string | null;
  transcript: string | null;
}

const store = vi.hoisted(() => ({
  calls: [] as CallRow[],
  leads: new Map<string, Record<string, unknown>>(),
  activities: [] as Array<Record<string, unknown>>,
  leadUpdates: [] as Array<{ id: string; data: Record<string, unknown> }>
}));

const pgMock = vi.hoisted(() => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/g, ' ');
    if (text.startsWith('INSERT INTO "AiVoiceCall"')) {
      const row: CallRow = {
        id: crypto.randomUUID(),
        tenantId: params[0] as string,
        leadId: params[1] as string,
        provider: params[2] as string,
        providerCallId: null,
        status: 'INITIATED',
        outcome: null,
        webhookToken: params[9] as string,
        createdAt: new Date(params[10] as string),
        summary: null,
        transcript: null
      };
      store.calls.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (text.includes('SELECT "id" FROM "AiVoiceCall"')) {
      const rows = store.calls.filter(
        (c) => c.tenantId === params[0] && c.leadId === params[1] && c.status === 'INITIATED'
      );
      return { rows: rows.slice(0, 1).map((c) => ({ id: c.id })), rowCount: rows.length };
    }
    if (text.includes('COUNT(*)')) {
      return { rows: [{ count: String(store.calls.filter((c) => c.tenantId === params[0]).length) }], rowCount: 1 };
    }
    if (text.includes('SET "providerCallId" = $2')) {
      const row = store.calls.find((c) => c.id === params[0]);
      if (row) row.providerCallId = params[1] as string;
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (text.includes('"webhookToken" FROM "AiVoiceCall"')) {
      const row = [...store.calls]
        .reverse()
        .find((c) => (params[0] && c.providerCallId === params[0]) || (params[1] && c.id === params[1]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes('SET "status" = $2, "outcome" = $3')) {
      const row = store.calls.find((c) => c.id === params[0] && c.tenantId === params[8] && c.status === 'INITIATED');
      if (row) {
        row.status = params[1] as string;
        row.outcome = params[2] as string | null;
        row.summary = params[4] as string | null;
        row.transcript = params[5] as string | null;
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (text.includes('DISTINCT ON')) {
      const ids = params[1] as string[];
      const rows = store.calls.filter((c) => c.tenantId === params[0] && ids.includes(c.leadId));
      return { rows, rowCount: rows.length };
    }
    if (text.includes('FROM "AiVoiceCall"')) {
      const rows = store.calls.filter((c) => c.tenantId === params[0] && c.leadId === params[1]);
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 1 };
  })
}));

const prismaMock = vi.hoisted(() => ({
  lead: {
    findFirst: vi.fn(async (args: { where: { id: string; tenantId: string } }) => {
      const lead = store.leads.get(args.where.id);
      return lead && lead['tenantId'] === args.where.tenantId ? lead : null;
    }),
    update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      store.leadUpdates.push({ id: args.where.id, data: args.data });
      const lead = store.leads.get(args.where.id);
      if (lead) Object.assign(lead, args.data);
      return lead;
    })
  },
  tenant: {
    findUnique: vi.fn(async (args: { where: { id: string } }) =>
      args.where.id === TENANT_A
        ? {
            businessName: 'Chennai Mobiles',
            businessCategory: 'Electronics Retail',
            city: 'Chennai',
            productsOrServices: 'Smartphones and LED TVs on easy EMI',
            priceRange: '₹8,000 – ₹80,000',
            primaryGoal: 'more store visits',
            brandTone: 'friendly',
            customerLanguages: ['Tamil', 'English'],
            paymentLink: null,
            aiProfile: {
              salesPlaybookJson: {
                persona: { name: 'Priya', languages: ['Tamil', 'English'] },
                faqs: [{ question: 'Do you offer EMI?', answer: 'Yes, 0% EMI on Bajaj and HDFC cards.' }]
              }
            }
          }
        : null
    )
  },
  leadActivity: {
    create: vi.fn(async (args: { data: Record<string, unknown> }) => {
      store.activities.push(args.data);
      return args.data;
    })
  },
  $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops))
}));

const credsMock = vi.hoisted(() => ({
  getValidCredentials: vi.fn(async (tenantId: string) =>
    tenantId === '11111111-1111-4111-8111-111111111111'
      ? {
          tenantId,
          appKey: 'ai_voice_call',
          accessToken: null,
          refreshToken: null,
          apiKey: 'bolna-test-key',
          externalAccountId: 'ai_voice_call',
          metadata: { mode: 'BYOK', provider: 'BOLNA', agentId: 'agent-123' }
        }
      : null
  )
}));

const followUpMock = vi.hoisted(() => ({ cancelFollowUpsForLead: vi.fn(async () => 1) }));
const workflowMock = vi.hoisted(() => ({ emit: vi.fn(async () => ({ started: 0, cancelled: 0 })) }));
const statusEventsMock = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('../src/config/prisma.js', () => ({ prisma: prismaMock, pgPool: pgMock }));
vi.mock('../src/modules/voice/voiceCall.schema.js', () => ({ ensureVoiceTablesOnce: async () => undefined }));
vi.mock('../src/modules/engine/universalIntegrations.js', () => ({ universalIntegrations: credsMock }));
vi.mock('../src/modules/leads/leadFollowUp.service.js', () => ({ leadFollowUpService: followUpMock }));
vi.mock('../src/modules/tenants/tenant.service.js', () => ({ invalidateDashboardSummaryCache: () => undefined }));
vi.mock('../src/modules/workflows/workflowEngine.js', () => ({ workflowEngine: workflowMock }));
vi.mock('../src/modules/workflows/workflowEvents.js', () => ({ emitLeadStatusEvents: statusEventsMock }));

const { voiceCallService } = await import('../src/modules/voice/voiceCall.service.js');
const { voiceTransport, buildExotelRequest } = await import('../src/modules/voice/voiceCall.providers.js');
const { normalizeVoiceWebhook, resolveVoiceLanguage, leadStatusForOutcome } = await import(
  '../src/modules/voice/voiceCall.context.js'
);
const { istAt, workflowClock } = await import('../src/modules/workflows/istTime.js');

const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];

function seedLead(status = 'HOT'): void {
  store.leads.set(LEAD_A, {
    id: LEAD_A,
    tenantId: TENANT_A,
    contactName: 'Karthik Raja',
    contactPhone: '9876543210',
    companyName: null,
    city: 'Chennai',
    status,
    aiSummary: 'Asked about 55-inch TV prices',
    lastOutcome: null,
    activities: [{ activityType: 'OUTREACH', outcome: null, notes: 'Greeting sent', createdAt: new Date() }],
    conversation: { messages: [{ senderType: 'LEAD', content: 'TV EMI la kidaikuma?', createdAt: new Date() }] }
  });
}

async function errorCode(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => 'OK',
    (err: { code?: string }) => err.code ?? 'ERROR'
  );
}

beforeEach(() => {
  store.calls.length = 0;
  store.activities.length = 0;
  store.leadUpdates.length = 0;
  sent.length = 0;
  vi.clearAllMocks();
  seedLead();
  workflowClock.now = () => istAt(new Date('2026-12-11T06:00:00Z'), 11);
  voiceTransport.send = async (request) => {
    sent.push(request);
    return { status: 200, json: { status: 'queued', execution_id: `exec-${sent.length}` } };
  };
});

describe('dispatchAiLeadCall', () => {
  it('builds the Bolna payload from the tenant AI profile and stores an INITIATED call', async () => {
    const result = await voiceCallService.dispatchAiLeadCall({ tenantId: TENANT_A, leadId: LEAD_A });

    expect(result.status).toBe('INITIATED');
    expect(result.providerCallId).toBe('exec-1');
    expect(result.languageStyle).toBe('TANGLISH');
    expect(result.invalidateScreens).toEqual(['LEADS', 'LIVE_ACTIVITIES']);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('https://api.bolna.ai/call');
    expect(sent[0]!.headers['Authorization']).toBe('Bearer bolna-test-key');
    const body = JSON.parse(sent[0]!.body) as Record<string, unknown>;
    const userData = body['user_data'] as Record<string, string>;
    expect(body['agent_id']).toBe('agent-123');
    expect(body['recipient_phone_number']).toBe('+919876543210');
    expect(userData['business_name']).toBe('Chennai Mobiles');
    expect(userData['agent_name']).toBe('Priya');
    expect(userData['opening_line']).toContain('Vanakkam Karthik');
    expect(userData['call_context']).toContain('Smartphones and LED TVs on easy EMI');
    expect(userData['call_context']).toContain('0% EMI');
    expect(userData['call_context']).toContain('TV EMI la kidaikuma?');
    expect(userData['jeenu_call_id']).toBe(result.callId);
    expect(userData['webhook_url']).toContain('/api/v1/webhooks/voice-call?token=');

    expect(store.calls[0]).toMatchObject({ tenantId: TENANT_A, status: 'INITIATED', providerCallId: 'exec-1' });
    expect(store.activities[0]).toMatchObject({ activityType: 'AI_CALL', outcome: 'INITIATED', leadId: LEAD_A });
  });

  it('uses a custom objective when given', async () => {
    const result = await voiceCallService.dispatchAiLeadCall({
      tenantId: TENANT_A,
      leadId: LEAD_A,
      customObjective: 'Confirm Saturday store visit'
    });
    expect(result.objective).toBe('Confirm Saturday store visit');
  });

  it('keeps tenants isolated', async () => {
    expect(await errorCode(voiceCallService.dispatchAiLeadCall({ tenantId: TENANT_B, leadId: LEAD_A }))).toBe(
      'LEAD_NOT_FOUND'
    );
    expect(sent).toHaveLength(0);
    expect(store.calls).toHaveLength(0);
    expect(await voiceCallService.listCallsForLead(TENANT_B, LEAD_A)).toEqual([]);
  });

  it('blocks calls outside 9 AM – 8 PM IST, closed leads and duplicate in-flight calls', async () => {
    workflowClock.now = () => istAt(new Date('2026-12-11T06:00:00Z'), 21);
    expect(await errorCode(voiceCallService.dispatchAiLeadCall({ tenantId: TENANT_A, leadId: LEAD_A }))).toBe(
      'OUTSIDE_CALLING_HOURS'
    );

    workflowClock.now = () => istAt(new Date('2026-12-11T06:00:00Z'), 11);
    await voiceCallService.dispatchAiLeadCall({ tenantId: TENANT_A, leadId: LEAD_A });
    expect(await errorCode(voiceCallService.dispatchAiLeadCall({ tenantId: TENANT_A, leadId: LEAD_A }))).toBe(
      'AI_CALL_IN_PROGRESS'
    );

    seedLead('WON');
    expect(await errorCode(voiceCallService.dispatchAiLeadCall({ tenantId: TENANT_A, leadId: LEAD_A }))).toBe(
      'LEAD_CLOSED'
    );
  });

  it('marks the call FAILED when the provider rejects it', async () => {
    voiceTransport.send = async () => ({ status: 401, json: { message: 'invalid api key' } });
    expect(await errorCode(voiceCallService.dispatchAiLeadCall({ tenantId: TENANT_A, leadId: LEAD_A }))).toBe(
      'VOICE_PROVIDER_ERROR'
    );
    expect(store.calls[0]?.status).toBe('INITIATED');
    const failedUpdate = pgMock.query.mock.calls.find(([sql]) => String(sql).includes(`"status" = 'FAILED'`));
    expect(failedUpdate).toBeDefined();
  });
});

describe('voice call webhook', () => {
  async function dispatchAndToken() {
    const call = await voiceCallService.dispatchAiLeadCall({ tenantId: TENANT_A, leadId: LEAD_A });
    return { call, token: store.calls.find((c) => c.id === call.callId)!.webhookToken };
  }

  it('INTERESTED qualifies the lead and saves summary + transcript', async () => {
    const { call, token } = await dispatchAndToken();
    const result = await voiceCallService.handleCallWebhook(
      {
        providerCallId: call.providerCallId,
        durationSec: 94,
        outcome: 'INTERESTED',
        summary: 'Wants a 55-inch TV on EMI, visiting Saturday.',
        transcript: 'Agent: Vanakkam!\nCustomer: TV EMI venum.'
      },
      token
    );

    expect(result).toMatchObject({ outcome: 'INTERESTED', leadStatus: 'QUALIFIED', duplicate: false });
    expect(result.invalidateScreens).toEqual(['LEADS', 'LIVE_ACTIVITIES']);
    expect(store.leads.get(LEAD_A)).toMatchObject({
      status: 'QUALIFIED',
      aiSummary: 'Wants a 55-inch TV on EMI, visiting Saturday.',
      lastOutcome: 'AI_CALL_INTERESTED'
    });
    const done = store.activities.find((a) => a['outcome'] === 'INTERESTED');
    expect(done?.['notes']).toContain('Summary: Wants a 55-inch TV');
    expect(done?.['notes']).toContain('Transcript:\nAgent: Vanakkam!');
    expect(followUpMock.cancelFollowUpsForLead).toHaveBeenCalledWith(TENANT_A, LEAD_A, 'AI_CALL_INTERESTED');
    expect(workflowMock.emit).toHaveBeenCalledWith(
      TENANT_A,
      'call.logged',
      expect.objectContaining({ leadId: LEAD_A })
    );
    expect(statusEventsMock).toHaveBeenCalledWith(TENANT_A, LEAD_A, 'HOT', 'QUALIFIED', expect.any(Object));

    const replay = await voiceCallService.handleCallWebhook({ providerCallId: call.providerCallId, outcome: 'INTERESTED' }, token);
    expect(replay.duplicate).toBe(true);
    expect(store.activities.filter((a) => a['outcome'] === 'INTERESTED')).toHaveLength(1);
  });

  it('NOT_INTERESTED (Bolna payload) marks the lead LOST and cancels follow-ups', async () => {
    const { call, token } = await dispatchAndToken();
    const result = await voiceCallService.handleCallWebhook(
      {
        execution_id: call.providerCallId,
        status: 'completed',
        extracted_data: { outcome: 'not interested' },
        transcript: [
          { role: 'assistant', content: 'Vanakkam!' },
          { role: 'user', content: 'Already vaangiten.' }
        ]
      },
      token
    );
    expect(result.leadStatus).toBe('LOST');
    expect(store.leads.get(LEAD_A)?.['closedAt']).toBeInstanceOf(Date);
    expect(followUpMock.cancelFollowUpsForLead).toHaveBeenCalledWith(TENANT_A, LEAD_A, 'AI_CALL_NOT_INTERESTED');
    expect(store.activities.at(-1)?.['notes']).toContain('user: Already vaangiten.');
  });

  it('rejects a wrong token and unknown calls without touching the lead', async () => {
    const { call } = await dispatchAndToken();
    expect(
      await errorCode(voiceCallService.handleCallWebhook({ providerCallId: call.providerCallId, outcome: 'NOT_INTERESTED' }, 'nope'))
    ).toBe('VOICE_WEBHOOK_UNAUTHORIZED');
    expect(await errorCode(voiceCallService.handleCallWebhook({ providerCallId: 'unknown' }, 'nope'))).toBe(
      'AI_CALL_NOT_FOUND'
    );
    expect(store.leads.get(LEAD_A)?.['status']).toBe('HOT');
  });

  it('NO_ANSWER keeps the stage and does not cancel follow-ups', async () => {
    const { call, token } = await dispatchAndToken();
    const result = await voiceCallService.handleCallWebhook({ CallSid: call.providerCallId, Status: 'no-answer' }, token);
    expect(result).toMatchObject({ outcome: 'NO_ANSWER', leadStatus: 'HOT' });
    expect(followUpMock.cancelFollowUpsForLead).not.toHaveBeenCalled();
  });
});

describe('voice helpers', () => {
  it('maps outcomes to lead stages', () => {
    expect(leadStatusForOutcome('INTERESTED')).toBe('QUALIFIED');
    expect(leadStatusForOutcome('NOT_INTERESTED')).toBe('LOST');
    expect(leadStatusForOutcome('CALLBACK_REQUESTED')).toBe('FOLLOW_UP');
    expect(leadStatusForOutcome('NO_ANSWER')).toBeNull();
  });

  it('picks the call language from tenant languages', () => {
    expect(resolveVoiceLanguage(['Tamil', 'English']).languageStyle).toBe('TANGLISH');
    expect(resolveVoiceLanguage(['Tamil']).languageStyle).toBe('TAMIL');
    expect(resolveVoiceLanguage(['English', 'Hindi'])).toEqual({ languageCode: 'en-IN', languageStyle: 'ENGLISH' });
  });

  it('normalizes the documented webhook shape', () => {
    expect(
      normalizeVoiceWebhook({ providerCallId: 'p1', durationSec: '42', outcome: 'CALLBACK_REQUESTED', summary: 'Call at 6' })
    ).toMatchObject({ providerCallId: 'p1', durationSec: 42, outcome: 'CALLBACK_REQUESTED', status: 'COMPLETED' });
    expect(normalizeVoiceWebhook({ providerCallId: 'p1', status: 'ringing' }).status).toBe('INITIATED');
  });

  it('builds an Exotel connect request that hands off to the Sarvam voicebot flow', () => {
    const request = buildExotelRequest(
      {
        provider: 'SARVAM_EXOTEL',
        sarvamApiKey: 's',
        exotelApiKey: 'key',
        exotelToken: 'tok',
        exotelSid: 'acme1',
        exophone: '04412345678',
        subdomain: 'api.exotel.com',
        voicebotAppId: '998877'
      },
      {
        callId: 'c1',
        toPhone: '+919876543210',
        statusCallbackUrl: 'https://x.test/api/v1/webhooks/voice-call?token=t',
        context: {
          languageCode: 'ta-IN',
          languageStyle: 'TANGLISH',
          agentName: 'Priya',
          objective: 'o',
          openingLine: 'Vanakkam',
          systemPrompt: 'p',
          variables: {}
        }
      }
    );
    const form = new URLSearchParams(request.body);
    expect(request.url).toBe('https://api.exotel.com/v1/Accounts/acme1/Calls/connect.json');
    expect(request.headers['Authorization']).toBe(`Basic ${Buffer.from('key:tok').toString('base64')}`);
    expect(form.get('From')).toBe('+919876543210');
    expect(form.get('CallerId')).toBe('04412345678');
    expect(form.get('Url')).toBe('http://my.exotel.com/acme1/exoml/start_voice/998877');
    expect(form.get('CustomField')).toBe('c1');
  });
});
