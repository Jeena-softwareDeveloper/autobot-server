import { randomUUID } from 'node:crypto';

export type TemplateContext = Record<string, unknown>;

/**
 * Resolves a dotted path. Supports array indexes (`data.0.id`), filters on arrays
 * (`data.granular_scopes[scope=whatsapp_business_management]`) and `*` to map over arrays.
 */
export function getPath(source: unknown, path: string): unknown {
  if (!path) return source;
  const segments = path.match(/[^.[\]]+(?:\[[^\]]+\])?/g) ?? [];
  let current: unknown = source;
  for (let i = 0; i < segments.length; i += 1) {
    if (current === null || current === undefined) return undefined;
    const raw = segments[i]!;
    const filter = raw.match(/^([^[]+)\[([^=\]]+)=([^\]]*)\]$/);
    if (raw === '*') {
      if (!Array.isArray(current)) return undefined;
      const rest = segments.slice(i + 1).join('.');
      return current.map((item) => getPath(item, rest)).filter((v) => v !== undefined);
    }
    if (filter) {
      const list = (current as Record<string, unknown>)[filter[1]!];
      current = Array.isArray(list)
        ? list.find((item) => String((item as Record<string, unknown>)?.[filter[2]!]) === filter[3])
        : undefined;
      continue;
    }
    current = (current as Record<string, unknown>)[raw];
  }
  return current;
}

/** First defined value across `a|b|c` alternative paths. */
export function getFirstPath(source: unknown, paths: string): unknown {
  for (const p of paths.split('|')) {
    const value = getPath(source, p.trim());
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

type Filter = (value: unknown, arg?: string) => unknown;

const filters: Record<string, Filter> = {
  times: (v, arg) => (v === undefined || v === '' ? v : Math.round(Number(v) * Number(arg ?? 1))),
  json: (v) => (v === undefined ? v : JSON.stringify(v)),
  digits: (v) => (v === undefined ? v : String(v).replace(/\D+/g, '')),
  default: (v, arg) => (v === undefined || v === null || v === '' ? arg : v),
  strip: (v, arg) => (typeof v === 'string' && arg ? v.split(arg).join('') : v),
  upper: (v) => (typeof v === 'string' ? v.toUpperCase() : v),
  lower: (v) => (typeof v === 'string' ? v.toLowerCase() : v)
};

function evaluate(expression: string, ctx: TemplateContext): unknown {
  const [head, ...pipes] = expression.split('|').map((s) => s.trim());
  let value: unknown = head === 'uuid' ? randomUUID() : getPath(ctx, head ?? '');
  for (const pipe of pipes) {
    const idx = pipe.indexOf(':');
    const name = idx === -1 ? pipe : pipe.slice(0, idx);
    const arg = idx === -1 ? undefined : pipe.slice(idx + 1);
    const fn = filters[name];
    if (fn) value = fn(value, arg);
  }
  return value;
}

const WHOLE = /^\{\{\s*([^{}]+?)\s*\}\}$/;
const PART = /\{\{\s*([^{}]+?)\s*\}\}/g;

export interface RenderOptions {
  /** URL-encode interpolated values, except values read from `env.*`. */
  encodeValues?: boolean;
}

export function renderString(template: string, ctx: TemplateContext, options: RenderOptions = {}): unknown {
  const whole = template.match(WHOLE);
  if (whole && !options.encodeValues) return evaluate(whole[1]!, ctx);
  return template.replace(PART, (_, expr: string) => {
    const value = evaluate(expr, ctx);
    if (value === undefined || value === null) return '';
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return options.encodeValues && !expr.trim().startsWith('env.') ? encodeURIComponent(text) : text;
  });
}

/** Deep-renders a metadata value. Keys whose value renders to empty are dropped. */
export function render(template: unknown, ctx: TemplateContext, options: RenderOptions = {}): unknown {
  if (typeof template === 'string') return renderString(template, ctx, options);
  if (Array.isArray(template)) return template.map((item) => render(item, ctx, options));
  if (template && typeof template === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(template)) {
      const rendered = render(value, ctx, options);
      if (rendered !== undefined && rendered !== null && rendered !== '') out[key] = rendered;
    }
    return out;
  }
  return template;
}

export function isTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return value !== undefined && value !== null && value !== '' && value !== false && value !== 'false';
}

/** Replaces `{{a.b}}` placeholders in plain message text (workflow copy, personas). */
export function fillText(text: string, ctx: TemplateContext): string {
  return String(renderString(text, ctx, {}) ?? '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
