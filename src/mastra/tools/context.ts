import type { RequestContext } from '@mastra/core/request-context';
import type { UiWidget } from '../../registry/widgets';

export interface ChatTurn {
  tenantId: string;
  profileId: string;
  widgets: UiWidget[];
  invalidateScreens: Set<string>;
}

export const CHAT_TURN_KEY = 'chatTurn';

export function chatTurn(context: { requestContext?: RequestContext<any> } | undefined): ChatTurn {
  const turn = context?.requestContext?.get(CHAT_TURN_KEY) as ChatTurn | undefined;
  if (!turn) throw new Error('Jeenu tools must run inside a tenant chat turn');
  return turn;
}

export function emit(turn: ChatTurn, widget: UiWidget, invalidate: string[] = []): void {
  turn.widgets.push(widget);
  for (const screen of invalidate) turn.invalidateScreens.add(screen);
}
