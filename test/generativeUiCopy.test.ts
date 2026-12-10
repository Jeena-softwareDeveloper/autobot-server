import { describe, expect, it } from 'vitest';
import { enforceGenerativeUiCopy } from '../src/modules/engine/generativeUiCopy.js';

describe('enforceGenerativeUiCopy', () => {
  it('trims copy and caps item counts to the mobile budget', () => {
    const card = enforceGenerativeUiCopy({
      surfaceId: 'app_dashboard_x',
      title: 'Your Complete Shopify Store Performance Overview Today',
      subtitle: 'Synced just now from your connected Shopify store account',
      blocks: [
        {
          kind: 'metrics',
          items: Array.from({ length: 6 }, (_, i) => ({ label: `Metric ${i}`, value: String(i) }))
        },
        {
          kind: 'callout',
          text: 'Three orders are waiting for fulfilment and two customers asked about delivery dates today. Sorry for the delay!',
          tone: 'warning',
          actionLabel: 'Review all orders now',
          actionPrompt: 'Show pending orders'
        },
        {
          kind: 'rows',
          items: Array.from({ length: 9 }, (_, i) => ({
            id: `r${i}`,
            title: 'Order from a very loyal customer',
            badge: 'awaiting payment confirmation'
          }))
        },
        {
          kind: 'actions',
          buttons: [
            { label: 'Open', prompt: 'open' },
            { label: 'No prompt', prompt: '' },
            { label: 'A', prompt: 'a' },
            { label: 'B', prompt: 'b' },
            { label: 'C', prompt: 'c' },
            { label: 'D', prompt: 'd' }
          ]
        }
      ]
    });

    expect(card.title.split(' ').length).toBeLessThanOrEqual(5);
    expect(card.subtitle!.replace('…', '').split(' ').length).toBeLessThanOrEqual(8);
    const [metrics, callout, rows, actions] = card.blocks as Array<Record<string, any>>;
    expect(metrics!.items).toHaveLength(4);
    expect(callout!.text).toBe('Three orders are waiting for fulfilment and two customers asked about delivery dates today.');
    expect(callout!.actionLabel).toBe('Review all…');
    expect(rows!.items).toHaveLength(6);
    expect(rows!.items[0].title).toBe('Order from a very…');
    expect(rows!.items[0].badge).toBe('awaiting payment…');
    expect(actions!.buttons.map((b: { label: string }) => b.label)).toEqual(['Open', 'A', 'B', 'C']);
  });

  it('drops empty blocks and orphaned callout actions', () => {
    const card = enforceGenerativeUiCopy({
      surfaceId: 's',
      title: 'Pulse',
      blocks: [
        { kind: 'rows', items: [] },
        { kind: 'callout', text: 'All good.', tone: 'success', actionLabel: 'Open' },
        { kind: 'unknown' }
      ]
    });
    expect(card.blocks).toEqual([{ kind: 'callout', text: 'All good.', tone: 'success' }]);
  });
});
