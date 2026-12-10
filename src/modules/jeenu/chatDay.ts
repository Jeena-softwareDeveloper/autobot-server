import { istParts, istStartOfDay } from '../workflows/istTime.js';

/** Time source for the daily chat reset; test scripts pin it to cross IST midnight deterministically. */
export const chatClock = {
  now: (): Date => new Date()
};

export function istChatDayKey(at: Date = chatClock.now()): string {
  return istParts(at).dateKey;
}

/** First instant of the IST calendar day containing `at`; sessions last active before it belong to an earlier day. */
export function istChatDayStart(at: Date = chatClock.now()): Date {
  return istStartOfDay(at);
}

export function isFromEarlierIstDay(lastActiveAt: Date, at: Date = chatClock.now()): boolean {
  return lastActiveAt.getTime() < istChatDayStart(at).getTime();
}

export interface CarryOverCandidate {
  id: string;
  sessionId: string;
  role: string;
  text: string;
  intent: string | null;
  uiWidget: Record<string, unknown> | null;
  createdAt: Date;
}

/** Widgets whose pending state lives in PendingAgentAction. */
const PENDING_ACTION_WIDGETS = new Set([
  'ACTION_PREVIEW',
  'META_AD_PREVIEW',
  'META_AD_CAMPAIGN',
  'SOCIAL_POST_PREVIEW',
  'AUTOPILOT_CARD'
]);

const MAX_CARRY_OVER = 20;

function widgetData(widget: Record<string, unknown> | null): Record<string, unknown> {
  const data = widget?.['data'];
  return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
}

export function widgetPendingActionId(widget: Record<string, unknown> | null): string | null {
  const id = widgetData(widget)['pendingActionId'];
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function isGuidedAnswered(
  messages: CarryOverCandidate[],
  index: number,
  workflowKey: string
): boolean {
  const source = messages[index]!;
  for (let j = index + 1; j < messages.length; j += 1) {
    const next = messages[j]!;
    if (next.sessionId !== source.sessionId) continue;
    if (next.role === 'user') {
      const marker = workflowKey ? `[Submitted Answers · ${workflowKey}]` : '[Submitted Answers';
      if (next.text.includes(marker)) return true;
    }
    if (
      next.role === 'assistant' &&
      next.uiWidget?.['type'] === 'GUIDED_QUESTIONS' &&
      String(widgetData(next.uiWidget)['workflowKey'] ?? '').trim() === workflowKey
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Picks the unfinished cards (approvals, drafts, unanswered guided questions) out of archived
 * chat days so the Pending Flows pill keeps them reachable after the bubbles are cleared.
 * `messages` must be chronological; `pendingActionIds` are the tenant's PENDING actions.
 */
export function selectPendingCarryOver(
  messages: CarryOverCandidate[],
  pendingActionIds: ReadonlySet<string>
): CarryOverCandidate[] {
  const byKey = new Map<string, CarryOverCandidate>();

  messages.forEach((msg, index) => {
    if (msg.role !== 'assistant' || !msg.uiWidget) return;
    const type = String(msg.uiWidget['type'] ?? '');
    const data = widgetData(msg.uiWidget);

    if (type === 'GUIDED_QUESTIONS') {
      const workflowKey = String(data['workflowKey'] ?? '').trim();
      if (!isGuidedAnswered(messages, index, workflowKey)) {
        byKey.set(`guided:${workflowKey || msg.id}`, msg);
      }
      return;
    }

    if (!PENDING_ACTION_WIDGETS.has(type)) return;
    const pendingActionId = widgetPendingActionId(msg.uiWidget);
    if (pendingActionId) {
      if (data['executed'] !== true && pendingActionIds.has(pendingActionId)) {
        byKey.set(`action:${pendingActionId}`, msg);
      }
      return;
    }
    if (type === 'AUTOPILOT_CARD' && data['tier'] === 'APPROVAL' && data['status'] === 'NEW') {
      byKey.set(`autopilot:${String(data['suggestionId'] ?? msg.id)}`, msg);
    }
  });

  return [...byKey.values()]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .slice(-MAX_CARRY_OVER);
}
