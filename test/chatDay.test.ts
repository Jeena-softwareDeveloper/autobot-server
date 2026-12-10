import { describe, expect, it } from 'vitest';
import {
  istChatDayKey,
  istChatDayStart,
  isFromEarlierIstDay,
  selectPendingCarryOver,
  type CarryOverCandidate
} from '../src/modules/jeenu/chatDay.js';

const IST_23_50 = new Date('2026-12-10T18:20:00.000Z');
const IST_00_05_NEXT = new Date('2026-12-10T18:35:00.000Z');

let seq = 0;
function msg(partial: Partial<CarryOverCandidate> & Pick<CarryOverCandidate, 'role'>): CarryOverCandidate {
  seq += 1;
  return {
    id: `m${seq}`,
    sessionId: 's1',
    text: '',
    intent: null,
    uiWidget: null,
    createdAt: new Date(IST_23_50.getTime() + seq * 1000),
    ...partial
  };
}

describe('IST chat day', () => {
  it('rolls over at IST midnight, not UTC midnight', () => {
    expect(istChatDayKey(IST_23_50)).toBe('2026-12-10');
    expect(istChatDayKey(IST_00_05_NEXT)).toBe('2026-12-11');
    expect(istChatDayStart(IST_00_05_NEXT).toISOString()).toBe('2026-12-10T18:30:00.000Z');
  });

  it('treats a session from 23:50 IST as an earlier day five minutes after midnight', () => {
    expect(isFromEarlierIstDay(IST_23_50, IST_00_05_NEXT)).toBe(true);
    expect(isFromEarlierIstDay(IST_00_05_NEXT, new Date('2026-12-11T12:00:00.000Z'))).toBe(false);
  });
});

describe('selectPendingCarryOver', () => {
  it('keeps approvals that are still PENDING and drops resolved ones', () => {
    const pending = msg({ role: 'assistant', uiWidget: { type: 'ACTION_PREVIEW', data: { pendingActionId: 'p1' } } });
    const resolved = msg({ role: 'assistant', uiWidget: { type: 'ACTION_PREVIEW', data: { pendingActionId: 'p2' } } });
    const executed = msg({
      role: 'assistant',
      uiWidget: { type: 'META_AD_PREVIEW', data: { pendingActionId: 'p3', executed: true } }
    });
    const result = selectPendingCarryOver([pending, resolved, executed], new Set(['p1', 'p3']));
    expect(result.map((m) => m.id)).toEqual([pending.id]);
  });

  it('keeps unanswered guided questions and drops answered or superseded ones', () => {
    const answered = msg({
      role: 'assistant',
      uiWidget: { type: 'GUIDED_QUESTIONS', data: { workflowKey: 'meta_ad' } }
    });
    const answer = msg({ role: 'user', text: '[Submitted Answers · meta_ad] budget 300' });
    const open = msg({ role: 'assistant', uiWidget: { type: 'GUIDED_QUESTIONS', data: { workflowKey: 'invoice' } } });
    const superseded = msg({ role: 'assistant', uiWidget: { type: 'GUIDED_QUESTIONS', data: { workflowKey: 'promo' } } });
    const newer = msg({ role: 'assistant', uiWidget: { type: 'GUIDED_QUESTIONS', data: { workflowKey: 'promo' } } });
    const result = selectPendingCarryOver([answered, answer, open, superseded, newer], new Set());
    expect(result.map((m) => m.id)).toEqual([open.id, newer.id]);
  });

  it('does not treat an answer in another session as answering this form', () => {
    const form = msg({ role: 'assistant', uiWidget: { type: 'GUIDED_QUESTIONS', data: { workflowKey: 'x' } } });
    const otherSessionAnswer = msg({ role: 'user', sessionId: 's2', text: '[Submitted Answers · x]' });
    expect(selectPendingCarryOver([form, otherSessionAnswer], new Set()).map((m) => m.id)).toEqual([form.id]);
  });

  it('keeps NEW autopilot approval cards and ignores info cards and plain bubbles', () => {
    const approval = msg({
      role: 'assistant',
      uiWidget: { type: 'AUTOPILOT_CARD', data: { suggestionId: 'a1', tier: 'APPROVAL', status: 'NEW' } }
    });
    const info = msg({
      role: 'assistant',
      uiWidget: { type: 'AUTOPILOT_CARD', data: { suggestionId: 'a2', tier: 'INFO', status: 'NEW' } }
    });
    const done = msg({
      role: 'assistant',
      uiWidget: { type: 'AUTOPILOT_CARD', data: { suggestionId: 'a3', tier: 'APPROVAL', status: 'DONE' } }
    });
    const bubble = msg({ role: 'assistant', text: 'Hello' });
    const result = selectPendingCarryOver([approval, info, done, bubble], new Set());
    expect(result.map((m) => m.id)).toEqual([approval.id]);
  });

  it('dedupes repeated cards for the same pending action, keeping the latest', () => {
    const first = msg({ role: 'assistant', uiWidget: { type: 'ACTION_PREVIEW', data: { pendingActionId: 'p9' } } });
    const second = msg({ role: 'assistant', uiWidget: { type: 'ACTION_PREVIEW', data: { pendingActionId: 'p9' } } });
    expect(selectPendingCarryOver([first, second], new Set(['p9'])).map((m) => m.id)).toEqual([second.id]);
  });
});
