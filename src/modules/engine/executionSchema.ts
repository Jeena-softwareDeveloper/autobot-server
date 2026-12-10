import { AppError } from '../../utils/appError.js';
import type { CompiledActionMeta, CompiledPropMeta } from './compiledPieceLoader.js';

export type UnifiedErrorCode =
  | 'AUTH_EXPIRED'
  | 'MISSING_REQUIRED_PROP'
  | 'RATE_LIMIT'
  | 'MCP_UNREACHABLE'
  | 'UPSTREAM_API_ERROR'
  | 'UNKNOWN_ACTION'
  | 'INTEGRATION_NOT_CONNECTED'
  | 'UNKNOWN_INTEGRATION'
  | 'INTERNAL_ERROR';

/** What the client (chat, dashboard, workflow UI) should offer the owner to recover. */
export type UnifiedRecoveryAction =
  | 'RECONNECT_APP'
  | 'CONNECT_APP'
  | 'ASK_FOR_INPUT'
  | 'RETRY_LATER'
  | 'CHECK_MCP_SERVER'
  | 'PICK_ANOTHER_ACTION'
  | 'FIX_PAYLOAD'
  | 'RETRY';

export interface UnifiedErrorInfo {
  code: UnifiedErrorCode;
  statusCode: number;
  message: string;
  /** One line, imperative, shown under the error. */
  hint: string;
  recovery: UnifiedRecoveryAction;
}

export interface CoercedPropsResult {
  props: Record<string, unknown>;
  coercedKeys: string[];
  strippedKeys: string[];
  missingRequiredKeys: string[];
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim().replace(/,/g, '').replace(/^[₹$€£]/, '');
    if (trimmed.length === 0) {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function toBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return value === 1 ? true : value === 0 ? false : undefined;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on', 'haan', 'aama'].includes(normalized)) {
      return true;
    }
    if (['false', '0', 'no', 'off', 'illa', 'nahi'].includes(normalized)) {
      return false;
    }
  }
  return undefined;
}

function toArray(value: unknown): { value: unknown[]; coerced: boolean } {
  if (Array.isArray(value)) {
    return { value, coerced: false };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) return { value: parsed, coerced: true };
      } catch {
        // fall through to comma split
      }
    }
    return {
      value: trimmed
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0),
      coerced: true
    };
  }
  return { value: [value], coerced: true };
}

function toJsonValue(value: unknown): { value: unknown; coerced: boolean } {
  if (typeof value !== 'string') {
    return { value, coerced: false };
  }
  try {
    return { value: JSON.parse(value), coerced: true };
  } catch {
    return { value, coerced: false };
  }
}

function toIsoDate(value: unknown): { value: unknown; coerced: boolean } {
  if (value instanceof Date) {
    return { value: value.toISOString(), coerced: true };
  }
  if (typeof value === 'number' || typeof value === 'string') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      const iso = parsed.toISOString();
      return { value: iso, coerced: iso !== value };
    }
  }
  return { value, coerced: false };
}

/** Files arrive as a URL, a data URI / base64 string, or `{ url | base64, filename }`; pieces take the string. */
function toFileValue(value: unknown): { value: unknown; coerced: boolean } {
  if (typeof value === 'string') {
    return { value: value.trim(), coerced: value !== value.trim() };
  }
  if (isPlainRecord(value)) {
    const candidate = value['url'] ?? value['base64'] ?? value['data'] ?? value['fileId'];
    if (typeof candidate === 'string' && candidate.trim()) {
      return { value: candidate.trim(), coerced: true };
    }
  }
  return { value, coerced: false };
}

function toText(value: unknown): { value: unknown; coerced: boolean } {
  if (typeof value === 'number' || typeof value === 'boolean') {
    return { value: String(value), coerced: true };
  }
  if (isPlainRecord(value) || Array.isArray(value)) {
    return { value: JSON.stringify(value), coerced: true };
  }
  return { value, coerced: false };
}

function coercePieceValue(prop: CompiledPropMeta, value: unknown): { value: unknown; coerced: boolean } {
  switch (prop.type) {
    case 'NUMBER': {
      const num = toFiniteNumber(value);
      return typeof num === 'number' && num !== value ? { value: num, coerced: true } : { value, coerced: false };
    }
    case 'CHECKBOX': {
      const flag = toBoolean(value);
      return typeof flag === 'boolean' && flag !== value ? { value: flag, coerced: true } : { value, coerced: false };
    }
    case 'ARRAY':
    case 'MULTI_SELECT_DROPDOWN':
    case 'STATIC_MULTI_SELECT_DROPDOWN':
      return toArray(value);
    case 'JSON':
    case 'OBJECT':
      return toJsonValue(value);
    case 'DATE_TIME':
      return toIsoDate(value);
    case 'FILE':
      return toFileValue(value);
    case 'SHORT_TEXT':
    case 'LONG_TEXT':
      return toText(value);
    default:
      return { value, coerced: false };
  }
}

function isEmptyValue(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim().length === 0) ||
    (Array.isArray(value) && value.length === 0)
  );
}

/** Coerces chat/workflow/dashboard inputs to a compiled piece action's prop schema. */
export function coercePropsToPieceSchema(params: {
  actionKey: string;
  rawProps: Record<string, unknown> | null | undefined;
  actionMeta: CompiledActionMeta | null;
}): CoercedPropsResult {
  const input = isPlainRecord(params.rawProps) ? params.rawProps : {};
  const actionMeta = params.actionMeta;
  const props: Record<string, unknown> = {};
  const coercedKeys: string[] = [];
  const strippedKeys: string[] = [];
  const missingRequiredKeys: string[] = [];

  if (!actionMeta) {
    return { props: { ...input }, coercedKeys, strippedKeys, missingRequiredKeys };
  }

  for (const [key, rawValue] of Object.entries(input)) {
    const prop = actionMeta.props[key];
    if (!prop) {
      strippedKeys.push(key);
      continue;
    }
    if (rawValue === undefined) {
      continue;
    }
    if (rawValue === null && !prop.required) {
      strippedKeys.push(key);
      continue;
    }
    const { value, coerced } = rawValue === null ? { value: null, coerced: false } : coercePieceValue(prop, rawValue);
    props[key] = value;
    if (coerced) {
      coercedKeys.push(key);
    }
  }

  for (const [key, prop] of Object.entries(actionMeta.props)) {
    if (!prop.required || prop.type === 'MARKDOWN') {
      continue;
    }
    if (prop.defaultValue !== undefined && props[key] === undefined) {
      props[key] = prop.defaultValue;
      continue;
    }
    if (isEmptyValue(props[key])) {
      missingRequiredKeys.push(key);
    }
  }

  return { props, coercedKeys, strippedKeys, missingRequiredKeys };
}

function jsonSchemaType(schema: Record<string, unknown>): string | null {
  const type = schema['type'];
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) return (type.find((t) => t !== 'null') as string | undefined) ?? null;
  if (Array.isArray(schema['enum'])) return 'string';
  return null;
}

function coerceJsonSchemaValue(schema: Record<string, unknown>, value: unknown): { value: unknown; coerced: boolean } {
  const type = jsonSchemaType(schema);
  switch (type) {
    case 'number':
    case 'integer': {
      const num = toFiniteNumber(value);
      if (typeof num !== 'number') return { value, coerced: false };
      const out = type === 'integer' ? Math.trunc(num) : num;
      return { value: out, coerced: out !== value };
    }
    case 'boolean': {
      const flag = toBoolean(value);
      return typeof flag === 'boolean' && flag !== value ? { value: flag, coerced: true } : { value, coerced: false };
    }
    case 'array':
      return toArray(value);
    case 'object':
      return toJsonValue(value);
    case 'string':
      if (schema['format'] === 'date-time' || schema['format'] === 'date') {
        const iso = toIsoDate(value);
        if (iso.coerced && schema['format'] === 'date' && typeof iso.value === 'string') {
          return { value: iso.value.slice(0, 10), coerced: true };
        }
        return iso;
      }
      return toText(value);
    default:
      return { value, coerced: false };
  }
}

/** Coerces inputs to an MCP tool's JSON Schema (`inputSchema`). */
export function coercePropsToJsonSchema(params: {
  rawProps: Record<string, unknown> | null | undefined;
  schema: Record<string, unknown> | null | undefined;
}): CoercedPropsResult {
  const input = isPlainRecord(params.rawProps) ? params.rawProps : {};
  const schema = isPlainRecord(params.schema) ? params.schema : {};
  const properties = isPlainRecord(schema['properties']) ? schema['properties'] : {};
  const required = Array.isArray(schema['required']) ? schema['required'].map(String) : [];
  const allowsExtra = schema['additionalProperties'] !== false;

  const props: Record<string, unknown> = {};
  const coercedKeys: string[] = [];
  const strippedKeys: string[] = [];

  for (const [key, rawValue] of Object.entries(input)) {
    const propSchema = properties[key];
    if (!isPlainRecord(propSchema)) {
      if (allowsExtra) {
        props[key] = rawValue;
      } else {
        strippedKeys.push(key);
      }
      continue;
    }
    if (rawValue === undefined || rawValue === null) {
      if (rawValue === null) strippedKeys.push(key);
      continue;
    }
    const { value, coerced } = coerceJsonSchemaValue(propSchema, rawValue);
    props[key] = value;
    if (coerced) coercedKeys.push(key);
  }

  for (const key of required) {
    const propSchema = properties[key];
    if (props[key] === undefined && isPlainRecord(propSchema) && propSchema['default'] !== undefined) {
      props[key] = propSchema['default'];
    }
  }
  const missingRequiredKeys = required.filter((key) => isEmptyValue(props[key]));

  return { props, coercedKeys, strippedKeys, missingRequiredKeys };
}

function statusFromError(err: unknown): number | undefined {
  if (err instanceof AppError) {
    return err.statusCode;
  }
  if (isPlainRecord(err)) {
    const response = isPlainRecord(err['response']) ? err['response'] : null;
    const direct = err['statusCode'] ?? err['status'] ?? response?.['status'];
    if (typeof direct === 'number') {
      return direct;
    }
    const data = isPlainRecord(err['data']) ? err['data'] : null;
    if (typeof data?.['status'] === 'number') {
      return data['status'] as number;
    }
  }
  return undefined;
}

function errorCode(err: unknown): string | undefined {
  if (err instanceof AppError) return err.code;
  if (isPlainRecord(err) && typeof err['code'] === 'string') return err['code'];
  if (err instanceof Error && isPlainRecord((err as Error & { cause?: unknown }).cause)) {
    const cause = (err as Error & { cause: Record<string, unknown> }).cause;
    return typeof cause['code'] === 'string' ? cause['code'] : undefined;
  }
  return undefined;
}

const MCP_NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/** Normalizes any execution failure into an actionable code, a one-line hint and a recovery action. */
export function classifyExecutionError(err: unknown, context?: { isMcp?: boolean }): UnifiedErrorInfo {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : 'Unknown execution error';
  const lower = message.toLowerCase();
  const status = statusFromError(err);
  const code = errorCode(err);

  if (code === 'MISSING_REQUIRED_PROP') {
    return { code: 'MISSING_REQUIRED_PROP', statusCode: 400, message, hint: 'Share the missing detail and Jeenu will retry.', recovery: 'ASK_FOR_INPUT' };
  }
  if (
    context?.isMcp &&
    (code === 'MCP_SERVER_NOT_FOUND' ||
      (code !== undefined && MCP_NETWORK_CODES.has(code)) ||
      /fetch failed|econnrefused|enotfound|timed? ?out|sse error|failed to connect|connection closed|socket hang up/.test(lower))
  ) {
    return {
      code: 'MCP_UNREACHABLE',
      statusCode: 502,
      message,
      hint: 'Check the MCP server URL is online, then retry.',
      recovery: 'CHECK_MCP_SERVER'
    };
  }
  if (status === 429 || lower.includes('rate limit') || lower.includes('too many requests') || lower.includes('quota')) {
    return { code: 'RATE_LIMIT', statusCode: 429, message, hint: 'Provider limit hit; retry in a few minutes.', recovery: 'RETRY_LATER' };
  }
  if (
    code === 'AUTH_EXPIRED' ||
    status === 401 ||
    lower.includes('invalid_grant') ||
    lower.includes('invalid_token') ||
    lower.includes('token expired') ||
    lower.includes('expired token') ||
    lower.includes('unauthorized') ||
    lower.includes('reauth')
  ) {
    return { code: 'AUTH_EXPIRED', statusCode: 401, message, hint: 'Reconnect this app to refresh access.', recovery: 'RECONNECT_APP' };
  }
  if (status === 403) {
    return {
      code: 'AUTH_EXPIRED',
      statusCode: 403,
      message,
      hint: 'Reconnect and grant the missing permission.',
      recovery: 'RECONNECT_APP'
    };
  }
  if (status === 400 && (lower.includes('required') || lower.includes('missing'))) {
    return { code: 'MISSING_REQUIRED_PROP', statusCode: 400, message, hint: 'Share the missing detail and Jeenu will retry.', recovery: 'ASK_FOR_INPUT' };
  }
  if (code === 'INTEGRATION_NOT_CONNECTED' || lower.includes('not connected')) {
    return { code: 'INTEGRATION_NOT_CONNECTED', statusCode: 400, message, hint: 'Connect this app first, then retry.', recovery: 'CONNECT_APP' };
  }
  if (code === 'UNKNOWN_ACTION' || lower.includes('unknown action')) {
    return { code: 'UNKNOWN_ACTION', statusCode: 404, message, hint: 'Pick an action this app supports.', recovery: 'PICK_ANOTHER_ACTION' };
  }
  if (code === 'UNKNOWN_INTEGRATION' || lower.includes('unknown integration')) {
    return { code: 'UNKNOWN_INTEGRATION', statusCode: 404, message, hint: 'Pick an app from the catalog.', recovery: 'PICK_ANOTHER_ACTION' };
  }
  if (status && status >= 500) {
    return { code: 'UPSTREAM_API_ERROR', statusCode: status, message, hint: 'Provider is having trouble; retry shortly.', recovery: 'RETRY_LATER' };
  }
  if (status && status >= 400) {
    return { code: 'UPSTREAM_API_ERROR', statusCode: status, message, hint: 'Provider rejected the request; check the details.', recovery: 'FIX_PAYLOAD' };
  }
  return { code: 'INTERNAL_ERROR', statusCode: 500, message, hint: 'Retry once; if it repeats, check the server log.', recovery: 'RETRY' };
}
