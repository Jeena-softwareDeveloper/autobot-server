export interface DomainEvent {
  tenantId: string;
  type: string;
  leadId?: string | null;
  data?: Record<string, unknown>;
}

type Listener = (event: DomainEvent) => Promise<void>;
const listeners: Listener[] = [];

export function onDomainEvent(listener: Listener): void {
  listeners.push(listener);
}

/** Fire-and-forget: listeners (workflow triggers, cancellations) never block the request. */
export function emitDomainEvent(event: DomainEvent): void {
  for (const listener of listeners) {
    listener(event).catch((error) => console.error(`[events] ${event.type} listener failed:`, error));
  }
}
