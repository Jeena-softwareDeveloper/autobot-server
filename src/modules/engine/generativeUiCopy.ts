/**
 * Mobile copy budget for GENERATIVE_UI cards. Applied to every card (LLM `render_dynamic_ui`
 * output and server-built live dashboards) so blocks never wrap into tall, clipped layouts.
 */
export const GENERATIVE_UI_LIMITS = {
  titleWords: 5,
  subtitleWords: 8,
  calloutWords: 15,
  metricLabelWords: 3,
  metricValueChars: 14,
  rowTitleWords: 4,
  rowSubtitleWords: 6,
  badgeWords: 2,
  actionLabelWords: 2,
  buttonLabelWords: 3,
  maxMetrics: 4,
  maxRows: 6,
  maxBars: 6,
  maxButtons: 4,
  maxBlocks: 6
} as const;

export function clampWords(text: unknown, maxWords: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const words = clean.split(' ');
  return words.length <= maxWords ? clean : `${words.slice(0, maxWords).join(' ')}…`;
}

function clampChars(text: unknown, maxChars: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`;
}

/** Only the first sentence of a callout survives; models like to append apologies and caveats. */
function firstSentence(text: unknown): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  const match = /^(.+?[.!?])(\s|$)/.exec(clean);
  return match?.[1] ?? clean;
}

type Rec = Record<string, unknown>;

function optionalText(value: unknown, maxWords: number): string | undefined {
  const out = clampWords(value, maxWords);
  return out ? out : undefined;
}

function normalizeBlock(block: Rec): Rec | null {
  const L = GENERATIVE_UI_LIMITS;
  const items = Array.isArray(block['items']) ? (block['items'] as Rec[]) : [];
  switch (block['kind']) {
    case 'metrics':
      return items.length
        ? {
            ...block,
            items: items.slice(0, L.maxMetrics).map((it) => ({
              ...it,
              label: clampWords(it['label'], L.metricLabelWords),
              value: clampChars(it['value'], L.metricValueChars)
            }))
          }
        : null;
    case 'bars':
      return items.length
        ? {
            ...block,
            items: items.slice(0, L.maxBars).map((it) => ({ ...it, label: clampWords(it['label'], L.rowTitleWords) }))
          }
        : null;
    case 'rows':
      return items.length
        ? {
            ...block,
            items: items.slice(0, L.maxRows).map((it) => {
              const row: Rec = { ...it, title: clampWords(it['title'], L.rowTitleWords) };
              const subtitle = optionalText(it['subtitle'], L.rowSubtitleWords);
              const badge = optionalText(it['badge'], L.badgeWords);
              const actionLabel = optionalText(it['actionLabel'], L.actionLabelWords);
              if (subtitle) row['subtitle'] = subtitle;
              else delete row['subtitle'];
              if (badge) row['badge'] = badge;
              else delete row['badge'];
              if (actionLabel) row['actionLabel'] = actionLabel;
              else delete row['actionLabel'];
              return row;
            })
          }
        : null;
    case 'callout': {
      const text = clampWords(firstSentence(block['text']), L.calloutWords);
      if (!text) return null;
      const out: Rec = { ...block, text };
      const actionLabel = optionalText(block['actionLabel'], L.actionLabelWords);
      if (actionLabel && typeof block['actionPrompt'] === 'string' && block['actionPrompt'].trim()) {
        out['actionLabel'] = actionLabel;
      } else {
        delete out['actionLabel'];
        delete out['actionPrompt'];
      }
      return out;
    }
    case 'actions': {
      const buttons = (Array.isArray(block['buttons']) ? (block['buttons'] as Rec[]) : [])
        .filter((b) => typeof b['prompt'] === 'string' && b['prompt'].trim())
        .slice(0, L.maxButtons)
        .map((b) => ({ ...b, label: clampWords(b['label'], L.buttonLabelWords) }));
      return buttons.length ? { ...block, buttons } : null;
    }
    default:
      return null;
  }
}

/** Returns a copy of the card with every field inside its mobile budget and empty blocks dropped. */
export function enforceGenerativeUiCopy<T extends { title: string; subtitle?: string; blocks: unknown[] }>(card: T): T {
  const blocks = (card.blocks as Rec[])
    .map((b) => (b && typeof b === 'object' ? normalizeBlock(b) : null))
    .filter((b): b is Rec => b !== null)
    .slice(0, GENERATIVE_UI_LIMITS.maxBlocks);
  const subtitle = optionalText(card.subtitle, GENERATIVE_UI_LIMITS.subtitleWords);
  const out = { ...card, title: clampWords(card.title, GENERATIVE_UI_LIMITS.titleWords), blocks } as T;
  if (subtitle) out.subtitle = subtitle;
  else delete out.subtitle;
  return out;
}
