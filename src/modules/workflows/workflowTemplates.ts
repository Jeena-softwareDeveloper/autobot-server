import type {
  WorkflowCategory,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowEventName,
  WorkflowNode
} from './workflow.types.js';

export type IndustryKey =
  | 'wholesale'
  | 'retail'
  | 'finance'
  | 'manufacturing'
  | 'textiles'
  | 'services'
  | 'medical'
  | 'general';

export interface WorkflowTemplate {
  key: string;
  industries: IndustryKey[] | 'all';
  name: string;
  description: string;
  category: WorkflowCategory;
  requiredApps: string[];
  /** Template keys this one supersedes when both are selected. */
  replaces?: string[];
  definition: WorkflowDefinition;
}

export interface IndustryProfile {
  key: IndustryKey;
  label: string;
  summary: string;
  kpis: string[];
  apps: Array<{ appKey: string; reason: string; required: boolean }>;
}

const STOP_AFTER_SALE = ['WON', 'CONVERTED', 'LOST'];
const STOP_FOLLOW_UPS = ['WON', 'CONVERTED', 'LOST', 'QUALIFIED', 'HOT'];
const LEAD_WAIT_CANCEL: WorkflowEventName[] = ['whatsapp.inbound', 'deal.won', 'deal.lost'];
const UNPAID = ['SENT', 'OVERDUE', 'PARTIALLY_PAID', 'DRAFT'];
const COLD_SOURCES = ['whatsapp_inbound', 'DISCOVERY', 'maps_search'];

const msg = (id: string, label: string, text: string, extra: Record<string, unknown> = {}): WorkflowNode => ({
  id,
  type: 'send_whatsapp',
  label,
  params: { text, ...extra }
});

const ai = (
  id: string,
  label: string,
  goal: string,
  instruction: string,
  fallbackText: string,
  extra: Record<string, unknown> = {}
): WorkflowNode => ({
  id,
  type: 'ai_message',
  label,
  params: { goal, instruction, fallbackText, ...extra }
});

const wait = (id: string, label: string, params: Record<string, unknown>): WorkflowNode => ({
  id,
  type: 'wait',
  label,
  params
});

const unpaidCheck = (id: string): WorkflowNode => ({
  id,
  type: 'condition',
  label: 'Still unpaid?',
  params: { field: 'invoice.status', op: 'in', value: UNPAID }
});

const task = (id: string, label: string, title: string, body?: string): WorkflowNode => ({
  id,
  type: 'create_task',
  label,
  params: body ? { title, body } : { title }
});

const notify = (id: string, label: string, title: string, body: string): WorkflowNode => ({
  id,
  type: 'notify_owner',
  label,
  params: { title, body }
});

function chain(...ids: string[]): WorkflowEdge[] {
  const edges: WorkflowEdge[] = [];
  for (let i = 0; i < ids.length - 1; i += 1) {
    edges.push({ from: ids[i]!, to: ids[i + 1]! });
  }
  return edges;
}

const followUpGuards = { stopIfReplied: true, stopIfLeadStatusIn: STOP_FOLLOW_UPS };

/** Lead cadence shape shared by industries: greet, then up to three nudges, then a call task. */
function leadCadence(options: {
  greetInstruction: string;
  greetFallback: string;
  nudges: Array<{ afterHours: number; instruction: string; fallback: string }>;
  finalTask: string;
}): Pick<WorkflowDefinition, 'nodes' | 'edges'> {
  const nodes: WorkflowNode[] = [
    ai('greet', 'Instant WhatsApp greeting', 'greet_and_qualify', options.greetInstruction, options.greetFallback, {
      stopIfLeadStatusIn: STOP_AFTER_SALE
    })
  ];
  const order = ['greet'];
  options.nudges.forEach((nudge, index) => {
    const n = index + 1;
    nodes.push(
      wait(`wait${n}`, `Wait ${nudge.afterHours >= 24 ? `${Math.round(nudge.afterHours / 24)}d` : `${nudge.afterHours}h`}`, {
        hours: nudge.afterHours,
        cancelOn: LEAD_WAIT_CANCEL
      }),
      ai(`nudge${n}`, `Follow-up #${n}`, 'follow_up', nudge.instruction, nudge.fallback, followUpGuards)
    );
    order.push(`wait${n}`, `nudge${n}`);
    if (n === 1) {
      nodes.push({
        id: 'mark_follow_up',
        type: 'update_lead',
        label: 'Move to Follow-Up',
        params: { status: 'FOLLOW_UP', onlyFrom: ['NEW', 'AI_CHATTING'] }
      });
      order.push('mark_follow_up');
    }
  });
  nodes.push(
    wait('wait_final', 'Wait 1d', { hours: 24, cancelOn: LEAD_WAIT_CANCEL }),
    task('call_task', 'Call task for you', options.finalTask, 'No reply on WhatsApp yet. A quick call usually closes it.')
  );
  order.push('wait_final', 'call_task');
  return { nodes, edges: chain(...order) };
}

/** Polite → firm → owner call ladder for unpaid invoices. */
function duesLadder(options: {
  first: string;
  second: string;
  gapDays: [number, number];
  escalateTitle: string;
}): Pick<WorkflowDefinition, 'nodes' | 'edges'> {
  return {
    nodes: [
      msg('remind1', 'Polite reminder', options.first),
      wait('wait1', `Wait ${options.gapDays[0]}d`, { days: options.gapDays[0], cancelOn: ['invoice.paid'] }),
      unpaidCheck('check1'),
      msg('remind2', 'Firm reminder', options.second),
      wait('wait2', `Wait ${options.gapDays[1]}d`, { days: options.gapDays[1], cancelOn: ['invoice.paid'] }),
      unpaidCheck('check2'),
      task('call_task', 'Call to collect', options.escalateTitle, 'Two WhatsApp reminders sent. Time for a personal call.')
    ],
    edges: [
      ...chain('remind1', 'wait1', 'check1'),
      { from: 'check1', to: 'remind2', when: 'true' },
      ...chain('remind2', 'wait2', 'check2'),
      { from: 'check2', to: 'call_task', when: 'true' }
    ]
  };
}

const PAY_LINE = '{{invoice.payLine}}';

export const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [
  // ---------- Common to every business ----------
  {
    key: 'common_lead_cadence',
    industries: 'all',
    name: 'New lead → WhatsApp greeting + follow-ups',
    description:
      'Every new Meta Ads or manual lead gets an instant WhatsApp greeting, follow-ups at 2h, 1d, 3d and 7d, and a call task if they stay silent. Stops the moment they reply.',
    category: 'SALES',
    requiredApps: ['whatsapp'],
    definition: {
      trigger: { type: 'event', event: 'lead.created', filter: { sourceNotIn: COLD_SOURCES } },
      ...leadCadence({
        greetInstruction:
          'Greet {{lead.name}} warmly, thank them for their interest in {{business.name}} ({{business.products}}), and ask one simple question about what they need and when.',
        greetFallback:
          'Hi {{lead.name}}, thanks for your interest in {{business.name}}! What are you looking for, and by when do you need it?',
        nudges: [
          {
            afterHours: 2,
            instruction: 'Gently check if {{lead.name}} saw the earlier message and offer help choosing.',
            fallback: 'Hi {{lead.name}}, just checking in. Can I help you with prices or details from {{business.name}}?'
          },
          {
            afterHours: 22,
            instruction: 'Share one helpful reason to choose {{business.name}} and ask if they want details.',
            fallback: 'Hi {{lead.name}}, many customers choose {{business.name}} for quick service and fair prices. Shall I share details?'
          },
          {
            afterHours: 48,
            instruction: 'Polite last check-in; ask if now is a good time or if they want a call.',
            fallback: 'Hi {{lead.name}}, should I call you for 2 minutes to help, or is WhatsApp better?'
          },
          {
            afterHours: 96,
            instruction: 'Friendly final message saying you are available whenever they are ready.',
            fallback: 'Hi {{lead.name}}, whenever you are ready, just reply here. {{business.name}} is happy to help.'
          }
        ],
        finalTask: 'Call {{lead.fullName}} — no reply after 4 WhatsApp follow-ups'
      })
    }
  },
  {
    key: 'common_callback_followup',
    industries: 'all',
    name: 'Call back later → reminder + call task',
    description:
      'When you log “call back later” or “no answer”, Jeenu messages the customer at the time you picked and puts a call task on your feed.',
    category: 'SALES',
    requiredApps: ['whatsapp'],
    definition: {
      trigger: {
        type: 'event',
        event: 'call.logged',
        filter: { outcomeIn: ['CALL_BACK_LATER', 'NO_ANSWER'] },
        repeat: true
      },
      nodes: [
        wait('wait_callback', 'Wait until callback time', {
          untilField: 'event.nextFollowUpAt',
          hours: 2,
          cancelOn: LEAD_WAIT_CANCEL
        }),
        ai(
          'callback_msg',
          'WhatsApp before the call',
          'callback_reminder',
          'Tell {{lead.name}} you tried calling from {{business.name}} and ask for a good time to talk.',
          'Hi {{lead.name}}, this is {{business.name}}. We tried reaching you. When is a good time for a quick call?',
          { stopIfLeadStatusIn: STOP_AFTER_SALE }
        ),
        task('call_task', 'Call task for you', 'Call {{lead.fullName}} back now')
      ],
      edges: chain('wait_callback', 'callback_msg', 'call_task')
    }
  },
  {
    key: 'common_dues_ladder',
    industries: 'all',
    name: 'Overdue invoice → reminder ladder',
    description:
      'Unpaid invoices past their due date get a polite WhatsApp reminder with your UPI link, a firmer one 3 days later, then a call task for you. Stops as soon as it is marked paid.',
    category: 'COLLECTIONS',
    requiredApps: ['whatsapp'],
    definition: {
      trigger: { type: 'event', event: 'invoice.overdue' },
      ...duesLadder({
        first: `Hi {{lead.name}}, a gentle reminder from {{business.name}}: invoice {{invoice.number}} for {{invoice.amount}} was due on {{invoice.dueDate}}. ${PAY_LINE}`,
        second: `Hi {{lead.name}}, invoice {{invoice.number}} ({{invoice.amount}}) from {{business.name}} is still pending. Please clear it today. ${PAY_LINE}`,
        gapDays: [3, 4],
        escalateTitle: 'Call {{lead.fullName}} about {{invoice.amount}} overdue'
      })
    }
  },
  {
    key: 'common_won_thankyou',
    industries: 'all',
    name: 'Sale closed → thank-you + referral ask',
    description: 'When you mark a lead Won, Jeenu thanks them on WhatsApp and asks for a referral two days later.',
    category: 'RETENTION',
    requiredApps: ['whatsapp'],
    definition: {
      trigger: { type: 'event', event: 'deal.won' },
      nodes: [
        msg('thanks', 'Thank-you message', 'Thank you for choosing {{business.name}}, {{lead.name}}! We are happy to serve you. Save this number for anything you need.'),
        wait('wait2d', 'Wait 2d', { days: 2 }),
        msg('referral', 'Referral ask', 'Hi {{lead.name}}, hope everything is good! If a friend needs the same, share their number and {{business.name}} will take good care of them.')
      ],
      edges: chain('thanks', 'wait2d', 'referral')
    }
  },
  {
    key: 'common_hot_lead_alert',
    industries: 'all',
    name: 'Hot lead → call now alert',
    description: 'When AI marks a lead as ready to buy, you get a “call now” card with one-tap dialing.',
    category: 'SALES',
    requiredApps: [],
    definition: {
      trigger: { type: 'event', event: 'lead.status_changed', filter: { statusIn: ['QUALIFIED', 'HOT'] } },
      nodes: [task('call_now', 'Call-now card', 'Call {{lead.fullName}} now — ready to buy', 'Jeenu qualified this lead on WhatsApp. Calls within 15 minutes close best.')],
      edges: []
    }
  },
  {
    key: 'common_hot_lead_ai_call',
    industries: 'all',
    name: 'Hot lead silent 2h → AI agent calls or replies',
    description:
      'When a lead turns hot but goes quiet for 2 hours, Jeenu’s AI agent reads the chat and decides: answer their open question on WhatsApp, or AI-call them in Tamil or English (9 AM – 8 PM). If it cannot reach them, you get a call task.',
    category: 'SALES',
    requiredApps: ['whatsapp', 'ai_voice_call'],
    definition: {
      trigger: { type: 'event', event: 'lead.status_changed', filter: { statusIn: ['HOT'] } },
      nodes: [
        wait('wait2h', 'Wait 2h', { hours: 2, cancelOn: LEAD_WAIT_CANCEL }),
        {
          id: 'sales_agent',
          type: 'ai_agent',
          label: 'AI sales agent',
          params: {
            instructions: [
              '{{lead.name}} showed strong interest but has been quiet for 2 hours.',
              '1. Read the lead context first.',
              '2. If their last message asked something the business info answers, reply once on WhatsApp.',
              '3. Otherwise place an AI voice call whose objective answers their questions, confirms what they need and books the next step.',
              '4. If the call is not possible right now, create a task for the owner to call them.',
              'Finish with a one-line summary; decision "yes" if you reached out, "no" if not.'
            ].join('\n'),
            builtins: ['get_lead_context', 'send_whatsapp_message', 'ai_voice_call', 'create_task'],
            guards: { stopIfLeadStatusIn: STOP_AFTER_SALE }
          }
        }
      ],
      edges: chain('wait2h', 'sales_agent')
    }
  },
  {
    key: 'common_daily_briefing',
    industries: 'all',
    name: '9 AM business briefing',
    description: 'Every morning at 9: yesterday’s leads and sales, what your automations did, and today’s focus.',
    category: 'INSIGHTS',
    requiredApps: [],
    definition: {
      trigger: { type: 'schedule', hourIst: 9 },
      nodes: [{ id: 'briefing', type: 'notify_owner', label: 'Morning briefing', params: { briefing: true } }],
      edges: []
    }
  },

  // ---------- Retail & Kirana ----------
  {
    key: 'retail_reorder_reminder',
    industries: ['retail'],
    name: 'Monthly re-order reminder',
    description: '25 days after a sale, Jeenu reminds the customer to re-order their regular items.',
    category: 'RETENTION',
    requiredApps: ['whatsapp'],
    definition: {
      trigger: { type: 'event', event: 'deal.won', repeat: true },
      nodes: [
        wait('wait25', 'Wait 25d', { days: 25 }),
        ai(
          'reorder',
          'Re-order nudge',
          'reorder',
          'Remind {{lead.name}} it has been about a month since their last purchase at {{business.name}} and offer to keep their regular items ready for pickup or home delivery.',
          'Hi {{lead.name}}, time to restock? Reply with your list and {{business.name}} will keep it ready for pickup or delivery.'
        )
      ],
      edges: chain('wait25', 'reorder')
    }
  },
  {
    key: 'retail_weekend_offer',
    industries: ['retail'],
    name: 'Friday weekend-offer broadcast (needs your OK)',
    description: 'Every Friday at 10 AM Jeenu drafts a weekend offer for recent customers. Nothing is sent until you approve.',
    category: 'MARKETING',
    requiredApps: ['whatsapp'],
    definition: {
      trigger: { type: 'schedule', hourIst: 10, weekdays: [5] },
      nodes: [
        {
          id: 'broadcast',
          type: 'broadcast_whatsapp',
          label: 'Weekend offer to recent customers',
          params: {
            audience: 'recent_customers',
            limit: 50,
            text: 'Hi {{lead.name}}! This weekend at {{business.name}}: special offers on your favourite items. Reply YES and we will keep yours ready.'
          }
        }
      ],
      edges: []
    }
  },

  // ---------- Wholesale & Trading ----------
  {
    key: 'wholesale_bulk_enquiry',
    industries: ['wholesale'],
    name: 'Bulk enquiry → qualify quantity + quote follow-up',
    description: 'New trade enquiries get asked for product, quantity and delivery city instantly, then quote follow-ups and a call task.',
    category: 'SALES',
    requiredApps: ['whatsapp'],
    replaces: ['common_lead_cadence'],
    definition: {
      trigger: { type: 'event', event: 'lead.created', filter: { sourceNotIn: COLD_SOURCES } },
      ...leadCadence({
        greetInstruction:
          'Thank {{lead.name}} for the enquiry to {{business.name}} and ask for product, quantity, and delivery city so you can send the best wholesale rate.',
        greetFallback:
          'Hi {{lead.name}}, thanks for your enquiry to {{business.name}}! Please share product, quantity and delivery city, and we will send our best wholesale rate.',
        nudges: [
          {
            afterHours: 24,
            instruction: 'Follow up on the wholesale quote; ask if they want rates for a trial order.',
            fallback: 'Hi {{lead.name}}, shall I send rates for a trial order? Just share quantity and city.'
          },
          {
            afterHours: 48,
            instruction: 'Ask if they compared rates and offer a quick call to finalise.',
            fallback: 'Hi {{lead.name}}, did you compare rates? {{business.name}} can do a quick call to finalise your order.'
          }
        ],
        finalTask: 'Call {{lead.fullName}} — bulk enquiry waiting for quote'
      })
    }
  },
  {
    key: 'wholesale_order_followup',
    industries: ['wholesale'],
    name: 'Invoice sent → payment / confirmation follow-up',
    description: 'Two days after an invoice, Jeenu checks that the customer received it and nudges for confirmation and payment.',
    category: 'COLLECTIONS',
    requiredApps: ['whatsapp'],
    definition: {
      trigger: { type: 'event', event: 'invoice.created' },
      nodes: [
        wait('wait2d', 'Wait 2d', { days: 2, cancelOn: ['invoice.paid'] }),
        unpaidCheck('check'),
        msg('nudge', 'Order confirmation nudge', `Hi {{lead.name}}, did you receive invoice {{invoice.number}} ({{invoice.amount}}) from {{business.name}}? Reply to confirm and we will dispatch. ${PAY_LINE}`)
      ],
      edges: [...chain('wait2d', 'check'), { from: 'check', to: 'nudge', when: 'true' }]
    }
  },
  {
    key: 'wholesale_credit_alert',
    industries: ['wholesale'],
    name: 'Overdue → credit-limit alert for you',
    description: 'When a trade customer goes overdue, you get an alert to hold further credit until cleared.',
    category: 'COLLECTIONS',
    requiredApps: [],
    definition: {
      trigger: { type: 'event', event: 'invoice.overdue' },
      nodes: [notify('alert', 'Credit alert', 'Credit alert: {{lead.fullName}}', '{{invoice.amount}} is overdue on {{invoice.number}}. Consider holding new credit until it is cleared.')],
      edges: []
    }
  },

  // ---------- Finance & Loan Services (NBFC) ----------
  {
    key: 'finance_loan_qualification',
    industries: ['finance'],
    name: 'Loan enquiry → eligibility questions + follow-ups',
    description: 'New loan leads get asked loan amount, purpose, monthly income and employment type instantly, then follow-ups and a call task.',
    category: 'SALES',
    requiredApps: ['whatsapp'],
    replaces: ['common_lead_cadence'],
    definition: {
      trigger: { type: 'event', event: 'lead.created', filter: { sourceNotIn: COLD_SOURCES } },
      ...leadCadence({
        greetInstruction:
          'Thank {{lead.name}} for the loan enquiry to {{business.name}}. Ask loan amount needed, purpose, monthly income and whether salaried or self-employed. Do not promise approval or quote interest rates.',
        greetFallback:
          'Hi {{lead.name}}, thanks for your loan enquiry with {{business.name}}. To check eligibility, please share: loan amount, purpose, monthly income, and salaried or self-employed.',
        nudges: [
          {
            afterHours: 4,
            instruction: 'Remind {{lead.name}} that sharing the 4 details lets you check eligibility quickly. No promises on approval.',
            fallback: 'Hi {{lead.name}}, share loan amount, purpose, income and job type, and we can check your eligibility quickly.'
          },
          {
            afterHours: 24,
            instruction: 'Offer a short call to explain the process and documents needed.',
            fallback: 'Hi {{lead.name}}, would a 5-minute call help? We can explain the loan process and documents.'
          },
          {
            afterHours: 48,
            instruction: 'Polite final check-in, say you are available when they need funds.',
            fallback: 'Hi {{lead.name}}, whenever you need the loan, reply here and {{business.name}} will help.'
          }
        ],
        finalTask: 'Call {{lead.fullName}} — loan enquiry pending'
      })
    }
  },
  {
    key: 'finance_document_followup',
    industries: ['finance'],
    name: 'Qualified applicant → KYC document checklist',
    description: 'When a loan lead is qualified, Jeenu sends the document checklist, reminds after a day, then gives you a collect-documents task.',
    category: 'SALES',
    requiredApps: ['whatsapp'],
    definition: {
      trigger: { type: 'event', event: 'lead.status_changed', filter: { statusIn: ['QUALIFIED', 'HOT'] } },
      nodes: [
        msg('docs', 'Document checklist', 'Hi {{lead.name}}, to process your loan with {{business.name}} please share: PAN card, Aadhaar, last 3 months bank statement, and salary slips or ITR. You can send photos here.'),
        wait('wait1d', 'Wait 1d', { days: 1, cancelOn: ['deal.won', 'deal.lost'] }),
        {
          id: 'still_open',
          type: 'condition',
          label: 'Still in process?',
          params: { field: 'lead.status', op: 'not_in', value: STOP_AFTER_SALE }
        },
        msg('docs_reminder', 'Document reminder', 'Hi {{lead.name}}, a quick reminder to share your documents (PAN, Aadhaar, bank statement, income proof) so we can move your loan forward.'),
        wait('wait2d', 'Wait 2d', { days: 2, cancelOn: ['deal.won', 'deal.lost'] }),
        task('collect_task', 'Collect documents', 'Collect KYC documents from {{lead.fullName}}')
      ],
      edges: [
        ...chain('docs', 'wait1d', 'still_open'),
        { from: 'still_open', to: 'docs_reminder', when: 'true' },
        ...chain('docs_reminder', 'wait2d', 'collect_task')
      ]
    }
  },
  {
    key: 'finance_emi_due_reminder',
    industries: ['finance'],
    name: 'EMI due → 3-day and due-day reminders',
    description: 'For every EMI/invoice, Jeenu reminds the borrower 3 days before and on the due date, with your UPI link.',
    category: 'COLLECTIONS',
    requiredApps: ['whatsapp'],
    definition: {
      trigger: { type: 'event', event: 'invoice.created' },
      nodes: [
        wait('wait_pre', '3 days before due', { untilField: 'invoice.dueDate', offsetDays: -3, atHourIst: 10, cancelOn: ['invoice.paid'] }),
        unpaidCheck('check_pre'),
        msg('pre_due', 'Pre-due reminder', `Hi {{lead.name}}, your EMI of {{invoice.amount}} with {{business.name}} is due on {{invoice.dueDate}}. ${PAY_LINE}`),
        wait('wait_due', 'On due date', { untilField: 'invoice.dueDate', offsetDays: 0, atHourIst: 10, cancelOn: ['invoice.paid'] }),
        unpaidCheck('check_due'),
        msg('due_day', 'Due-day reminder', `Hi {{lead.name}}, your EMI of {{invoice.amount}} is due today. Please pay to avoid late charges. ${PAY_LINE}`)
      ],
      edges: [
        ...chain('wait_pre', 'check_pre'),
        { from: 'check_pre', to: 'pre_due', when: 'true' },
        ...chain('pre_due', 'wait_due', 'check_due'),
        { from: 'check_due', to: 'due_day', when: 'true' }
      ]
    }
  },
  {
    key: 'finance_overdue_escalation',
    industries: ['finance'],
    name: 'Overdue EMI → day 1, day 3, day 7 escalation',
    description: 'Overdue EMIs get a polite reminder, a firm one on day 3, then a recovery call task for you on day 7.',
    category: 'COLLECTIONS',
    requiredApps: ['whatsapp'],
    replaces: ['common_dues_ladder'],
    definition: {
      trigger: { type: 'event', event: 'invoice.overdue' },
      ...duesLadder({
        first: `Hi {{lead.name}}, your EMI of {{invoice.amount}} with {{business.name}} was due on {{invoice.dueDate}} and is now overdue. Please pay today. ${PAY_LINE}`,
        second: `Hi {{lead.name}}, your EMI of {{invoice.amount}} is still overdue. Late charges may apply as per your agreement. Please clear it now. ${PAY_LINE}`,
        gapDays: [2, 4],
        escalateTitle: 'Recovery call: {{lead.fullName}} — {{invoice.amount}} EMI overdue'
      })
    }
  },

  // ---------- Manufacturing ----------
  {
    key: 'manufacturing_rfq_followup',
    industries: ['manufacturing'],
    name: 'RFQ → specs, quantity, timeline + follow-ups',
    description: 'New enquiries get asked for specifications, quantity, material and delivery date, then follow-ups and a call task.',
    category: 'SALES',
    requiredApps: ['whatsapp'],
    replaces: ['common_lead_cadence'],
    definition: {
      trigger: { type: 'event', event: 'lead.created', filter: { sourceNotIn: COLD_SOURCES } },
      ...leadCadence({
        greetInstruction:
          'Thank {{lead.name}} for the enquiry to {{business.name}}. Ask for product specifications or drawing, quantity, material and required delivery date to prepare a quote.',
        greetFallback:
          'Hi {{lead.name}}, thanks for contacting {{business.name}}. Please share specifications or a drawing, quantity, material and delivery date so we can quote.',
        nudges: [
          {
            afterHours: 24,
            instruction: 'Follow up on the quote request and offer to discuss specs on a call.',
            fallback: 'Hi {{lead.name}}, can we discuss your specs on a quick call so we can send the quote?'
          },
          {
            afterHours: 72,
            instruction: 'Polite final check on the requirement and timeline.',
            fallback: 'Hi {{lead.name}}, is the requirement still open? Share the timeline and we will prioritise it.'
          }
        ],
        finalTask: 'Call {{lead.fullName}} — RFQ waiting for details'
      })
    }
  },
  {
    key: 'manufacturing_order_confirmation',
    industries: ['manufacturing'],
    name: 'Invoice → order confirmation message',
    description: 'As soon as you raise an invoice, the buyer gets an order confirmation on WhatsApp.',
    category: 'RETENTION',
    requiredApps: ['whatsapp'],
    definition: {
      trigger: { type: 'event', event: 'invoice.created' },
      nodes: [msg('confirm', 'Order confirmation', 'Hi {{lead.name}}, your order with {{business.name}} is confirmed (invoice {{invoice.number}}, {{invoice.amount}}). We will share production and dispatch updates here.')],
      edges: []
    }
  },

  // ---------- Textiles & Apparel ----------
  {
    key: 'textiles_new_collection',
    industries: ['textiles'],
    name: 'Monday new-collection broadcast (needs your OK)',
    description: 'Every Monday at 11 AM Jeenu drafts a new-arrivals message for recent customers. Sent only after your approval.',
    category: 'MARKETING',
    requiredApps: ['whatsapp'],
    definition: {
      trigger: { type: 'schedule', hourIst: 11, weekdays: [1] },
      nodes: [
        {
          id: 'broadcast',
          type: 'broadcast_whatsapp',
          label: 'New arrivals to recent customers',
          params: {
            audience: 'recent_customers',
            limit: 50,
            text: 'Hi {{lead.name}}! New collection just arrived at {{business.name}}. Reply YES to get photos and prices on WhatsApp.'
          }
        }
      ],
      edges: []
    }
  },
  {
    key: 'textiles_bulk_order_followup',
    industries: ['textiles'],
    name: 'Invoice sent → payment nudge in 3 days',
    description: 'Three days after an invoice, unpaid orders get a friendly nudge with the UPI link.',
    category: 'COLLECTIONS',
    requiredApps: ['whatsapp'],
    definition: {
      trigger: { type: 'event', event: 'invoice.created' },
      nodes: [
        wait('wait3d', 'Wait 3d', { days: 3, cancelOn: ['invoice.paid'] }),
        unpaidCheck('check'),
        msg('nudge', 'Payment nudge', `Hi {{lead.name}}, hope you liked the stock from {{business.name}}! Invoice {{invoice.number}} ({{invoice.amount}}) is pending. ${PAY_LINE}`)
      ],
      edges: [...chain('wait3d', 'check'), { from: 'check', to: 'nudge', when: 'true' }]
    }
  },

  // ---------- Services & Agency ----------
  {
    key: 'services_book_call',
    industries: ['services'],
    name: 'New lead → book a discovery call',
    description: 'New leads are offered a quick discovery call instantly, followed up, and handed to you as a call task.',
    category: 'SALES',
    requiredApps: ['whatsapp'],
    replaces: ['common_lead_cadence'],
    definition: {
      trigger: { type: 'event', event: 'lead.created', filter: { sourceNotIn: COLD_SOURCES } },
      ...leadCadence({
        greetInstruction:
          'Thank {{lead.name}} for reaching {{business.name}}, ask one line about what they need, and offer a 10-minute call today or tomorrow.',
        greetFallback:
          'Hi {{lead.name}}, thanks for reaching {{business.name}}! Tell me briefly what you need. Shall we do a 10-minute call today or tomorrow?',
        nudges: [
          {
            afterHours: 4,
            instruction: 'Offer two simple time options for the call.',
            fallback: 'Hi {{lead.name}}, does 11 AM or 5 PM work for a quick call?'
          },
          {
            afterHours: 24,
            instruction: 'Share one short example of a result you deliver and ask for a call.',
            fallback: 'Hi {{lead.name}}, we have helped businesses like yours get results fast. Can we talk for 10 minutes?'
          }
        ],
        finalTask: 'Call {{lead.fullName}} to book the discovery call'
      })
    }
  },
  {
    key: 'services_proposal_followup',
    industries: ['services'],
    name: 'Proposal / invoice → follow-up + call task',
    description: 'After an invoice or proposal, Jeenu follows up in 2 days and gives you a call task if it is still unpaid.',
    category: 'COLLECTIONS',
    requiredApps: ['whatsapp'],
    definition: {
      trigger: { type: 'event', event: 'invoice.created' },
      nodes: [
        wait('wait2d', 'Wait 2d', { days: 2, cancelOn: ['invoice.paid'] }),
        unpaidCheck('check1'),
        msg('nudge', 'Proposal follow-up', `Hi {{lead.name}}, any questions on proposal/invoice {{invoice.number}} from {{business.name}}? Happy to clarify. ${PAY_LINE}`),
        wait('wait3d', 'Wait 3d', { days: 3, cancelOn: ['invoice.paid'] }),
        unpaidCheck('check2'),
        task('call_task', 'Call to close', 'Call {{lead.fullName}} about proposal {{invoice.number}}')
      ],
      edges: [
        ...chain('wait2d', 'check1'),
        { from: 'check1', to: 'nudge', when: 'true' },
        ...chain('nudge', 'wait3d', 'check2'),
        { from: 'check2', to: 'call_task', when: 'true' }
      ]
    }
  },

  // ---------- Medical & Clinic ----------
  {
    key: 'medical_appointment_booking',
    industries: ['medical'],
    name: 'Enquiry → appointment booking',
    description: 'New patient enquiries are asked for a preferred date and time instantly, followed up, then handed to your front desk as a call task.',
    category: 'SALES',
    requiredApps: ['whatsapp'],
    replaces: ['common_lead_cadence'],
    definition: {
      trigger: { type: 'event', event: 'lead.created', filter: { sourceNotIn: COLD_SOURCES } },
      ...leadCadence({
        greetInstruction:
          'Thank {{lead.name}} for contacting {{business.name}} and ask for a preferred appointment date and time. Do not give any medical advice.',
        greetFallback:
          'Hi {{lead.name}}, thank you for contacting {{business.name}}. What date and time would you prefer for your appointment?',
        nudges: [
          {
            afterHours: 2,
            instruction: 'Offer to book the earliest available slot. No medical advice.',
            fallback: 'Hi {{lead.name}}, shall we book the earliest available slot for you?'
          },
          {
            afterHours: 24,
            instruction: 'Gentle reminder that booking takes one reply.',
            fallback: 'Hi {{lead.name}}, booking your appointment takes just one reply. Which day suits you?'
          }
        ],
        finalTask: 'Call {{lead.fullName}} to book the appointment'
      })
    }
  },
  {
    key: 'medical_visit_feedback',
    industries: ['medical'],
    name: 'After visit → feedback + follow-up visit reminder',
    description: 'A day after a visit, patients get a feedback request; 30 days later, a follow-up visit reminder.',
    category: 'RETENTION',
    requiredApps: ['whatsapp'],
    replaces: ['common_won_thankyou'],
    definition: {
      trigger: { type: 'event', event: 'deal.won', repeat: true },
      nodes: [
        wait('wait1d', 'Wait 1d', { days: 1 }),
        msg('feedback', 'Feedback request', 'Hi {{lead.name}}, thank you for visiting {{business.name}}. How was your experience? Your feedback helps us serve you better.'),
        wait('wait30', 'Wait 30d', { days: 29 }),
        msg('revisit', 'Follow-up visit reminder', 'Hi {{lead.name}}, it has been a month since your visit to {{business.name}}. Reply here if you would like to book a follow-up appointment.')
      ],
      edges: chain('wait1d', 'feedback', 'wait30', 'revisit')
    }
  }
];

export const INDUSTRY_PROFILES: Record<IndustryKey, IndustryProfile> = {
  retail: {
    key: 'retail',
    label: 'Retail & Kirana',
    summary: 'Get local customers from Meta Ads, greet them instantly on WhatsApp, bring them back every month and collect dues on UPI.',
    kpis: ['New leads today', 'Sales closed today (₹)', 'Repeat customers this month', 'Pending dues (₹)'],
    apps: [
      { appKey: 'whatsapp', reason: 'Greets every lead and sends follow-ups automatically', required: true },
      { appKey: 'meta_ads', reason: 'Brings local customers from Facebook & Instagram ads', required: false },
      { appKey: 'upi', reason: 'Adds a pay-now link to every reminder', required: false }
    ]
  },
  wholesale: {
    key: 'wholesale',
    label: 'Wholesale & Trading',
    summary: 'Qualify bulk enquiries in seconds, follow up on every quote and keep trade credit under control.',
    kpis: ['Bulk enquiries today', 'Quotes pending', 'Orders closed (₹)', 'Overdue credit (₹)'],
    apps: [
      { appKey: 'whatsapp', reason: 'Qualifies enquiries and follows up on quotes', required: true },
      { appKey: 'meta_ads', reason: 'Generates trade enquiries from ads', required: false },
      { appKey: 'upi', reason: 'Faster collections from trade buyers', required: false }
    ]
  },
  finance: {
    key: 'finance',
    label: 'Finance & Loan Services',
    summary: 'Capture loan enquiries, check eligibility on WhatsApp, chase KYC documents and run EMI and overdue follow-ups automatically.',
    kpis: ['Loan enquiries today', 'Documents pending', 'EMIs due this week', 'Overdue EMIs (₹)'],
    apps: [
      { appKey: 'whatsapp', reason: 'Eligibility questions, document chasing and EMI reminders', required: true },
      { appKey: 'meta_ads', reason: 'Generates loan enquiries from ads', required: false },
      { appKey: 'upi', reason: 'One-tap EMI payment links', required: false }
    ]
  },
  manufacturing: {
    key: 'manufacturing',
    label: 'Manufacturing',
    summary: 'Turn RFQs into quotes faster, confirm every order and keep buyers paying on time.',
    kpis: ['RFQs today', 'Quotes pending', 'Orders confirmed (₹)', 'Overdue payments (₹)'],
    apps: [
      { appKey: 'whatsapp', reason: 'Collects specs and sends order confirmations', required: true },
      { appKey: 'meta_ads', reason: 'Finds new B2B buyers', required: false },
      { appKey: 'upi', reason: 'Payment links on reminders', required: false }
    ]
  },
  textiles: {
    key: 'textiles',
    label: 'Textiles & Apparel',
    summary: 'Get leads from ads, announce new collections (with your OK) and follow up on every pending payment.',
    kpis: ['New leads today', 'Sales closed (₹)', 'Broadcast replies', 'Pending payments (₹)'],
    apps: [
      { appKey: 'whatsapp', reason: 'Lead greetings, collection broadcasts and payment nudges', required: true },
      { appKey: 'meta_ads', reason: 'Showcases collections to new buyers', required: false },
      { appKey: 'upi', reason: 'Pay-now link on reminders', required: false }
    ]
  },
  services: {
    key: 'services',
    label: 'Services & Agency',
    summary: 'Book discovery calls automatically, follow up on proposals and never lose a warm lead.',
    kpis: ['New leads today', 'Calls booked', 'Proposals pending', 'Revenue closed (₹)'],
    apps: [
      { appKey: 'whatsapp', reason: 'Books calls and follows up on proposals', required: true },
      { appKey: 'meta_ads', reason: 'Generates service enquiries', required: false },
      { appKey: 'upi', reason: 'Collect advance payments', required: false }
    ]
  },
  medical: {
    key: 'medical',
    label: 'Medical & Clinic',
    summary: 'Book appointments from WhatsApp enquiries, collect feedback and remind patients about follow-up visits.',
    kpis: ['Enquiries today', 'Appointments booked', 'Follow-up visits due', 'Pending bills (₹)'],
    apps: [
      { appKey: 'whatsapp', reason: 'Appointment booking, feedback and visit reminders', required: true },
      { appKey: 'meta_ads', reason: 'Brings new patients from local ads', required: false },
      { appKey: 'upi', reason: 'Easy bill payments', required: false }
    ]
  },
  general: {
    key: 'general',
    label: 'Small Business',
    summary: 'Greet every lead instantly, follow up until they reply, close sales and collect payments on autopilot.',
    kpis: ['New leads today', 'Sales closed today (₹)', 'Follow-ups due', 'Pending dues (₹)'],
    apps: [
      { appKey: 'whatsapp', reason: 'Greets leads and sends follow-ups automatically', required: true },
      { appKey: 'meta_ads', reason: 'Brings new customers from ads', required: false },
      { appKey: 'upi', reason: 'Pay-now link on reminders', required: false }
    ]
  }
};

const INDUSTRY_KEYWORDS: Array<{ key: IndustryKey; patterns: RegExp[] }> = [
  { key: 'finance', patterns: [/financ/i, /\bloan/i, /\bnbfc/i, /\bemi\b/i, /microfinance/i, /lend/i, /credit society/i, /chit/i, /gold loan/i] },
  { key: 'medical', patterns: [/medic/i, /clinic/i, /hospital/i, /pharma/i, /dental/i, /doctor/i, /diagnos/i, /health/i, /physio/i] },
  { key: 'textiles', patterns: [/textile/i, /apparel/i, /garment/i, /saree/i, /fabric/i, /cloth/i, /boutique/i, /fashion/i] },
  { key: 'manufacturing', patterns: [/manufactur/i, /factory/i, /fabricat/i, /\bcnc\b/i, /industr/i, /engineering works/i, /plant/i] },
  { key: 'wholesale', patterns: [/wholesale/i, /trading/i, /distribut/i, /dealer/i, /stockist/i, /supplier/i, /b2b/i] },
  { key: 'retail', patterns: [/retail/i, /kirana/i, /grocery/i, /supermarket/i, /store/i, /shop/i, /maligai/i, /provision/i, /bakery/i, /mart\b/i] },
  { key: 'services', patterns: [/service/i, /agency/i, /consult/i, /salon/i, /coaching/i, /academy/i, /tuition/i, /repair/i, /travel/i, /real estate/i, /studio/i] }
];

function matchIndustryKeyword(text: string): IndustryKey | null {
  if (!text.trim()) return null;
  for (const { key, patterns } of INDUSTRY_KEYWORDS) {
    if (patterns.some((p) => p.test(text))) return key;
  }
  return null;
}

/** Onboarding categories that span more than one industry; the free-text details decide. */
const COMBINED_CATEGORIES: Record<string, { fallback: IndustryKey; allowed: IndustryKey[] | 'any' }> = {
  'manufacturing / textiles': { fallback: 'manufacturing', allowed: ['textiles', 'manufacturing'] },
  'real estate / other': { fallback: 'general', allowed: 'any' }
};

function normalizeCategory(category: string): string {
  return category.trim().toLowerCase().replace(/\s*[/&]\s*/g, ' / ').replace(/\s+/g, ' ');
}

/** Category first (it comes from the fixed onboarding list), then free-text details. */
export function resolveIndustryKey(category: string, details?: string | null): IndustryKey {
  const combined = COMBINED_CATEGORIES[normalizeCategory(category)];
  if (combined) {
    const fromDetails = matchIndustryKeyword(details ?? '');
    if (fromDetails && (combined.allowed === 'any' || combined.allowed.includes(fromDetails))) {
      return fromDetails;
    }
    return combined.fallback;
  }
  return matchIndustryKeyword(category) ?? matchIndustryKeyword(details ?? '') ?? 'general';
}

export function selectTemplatesForIndustry(industry: IndustryKey): WorkflowTemplate[] {
  const candidates = WORKFLOW_TEMPLATES.filter(
    (t) => t.industries === 'all' || t.industries.includes(industry)
  );
  const replaced = new Set(candidates.flatMap((t) => t.replaces ?? []));
  return candidates.filter((t) => !replaced.has(t.key));
}

export function getWorkflowTemplate(key: string): WorkflowTemplate | undefined {
  return WORKFLOW_TEMPLATES.find((t) => t.key === key);
}
