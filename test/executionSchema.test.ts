import { describe, expect, it } from 'vitest';
import type { CompiledActionMeta, CompiledPropMeta } from '../src/modules/engine/compiledPieceLoader.js';
import {
  classifyExecutionError,
  coercePropsToJsonSchema,
  coercePropsToPieceSchema
} from '../src/modules/engine/executionSchema.js';
import { AppError } from '../src/utils/appError.js';

function prop(type: string, required = false, extra: Partial<CompiledPropMeta> = {}): CompiledPropMeta {
  return { type, displayName: type, description: '', required, ...extra };
}

const sendInvoice: CompiledActionMeta = {
  key: 'send_invoice',
  name: 'Send invoice',
  description: '',
  requireAuth: true,
  props: {
    amount: prop('NUMBER', true),
    paid: prop('CHECKBOX'),
    tags: prop('ARRAY'),
    meta: prop('JSON'),
    dueAt: prop('DATE_TIME'),
    note: prop('LONG_TEXT'),
    channel: prop('STATIC_DROPDOWN', true, { defaultValue: 'email' })
  }
};

describe('coercePropsToPieceSchema', () => {
  it('coerces chat strings into the piece prop types', () => {
    const res = coercePropsToPieceSchema({
      actionKey: 'send_invoice',
      actionMeta: sendInvoice,
      rawProps: {
        amount: '₹1,250.50',
        paid: 'haan',
        tags: 'vip, repeat',
        meta: '{"source":"chat"}',
        dueAt: '2026-12-31',
        note: 42
      }
    });
    expect(res.props['amount']).toBe(1250.5);
    expect(res.props['paid']).toBe(true);
    expect(res.props['tags']).toEqual(['vip', 'repeat']);
    expect(res.props['meta']).toEqual({ source: 'chat' });
    expect(typeof res.props['dueAt']).toBe('string');
    expect(String(res.props['dueAt'])).toMatch(/^2026-12-31T/);
    expect(res.props['note']).toBe('42');
    expect(res.props['channel']).toBe('email');
    expect(res.missingRequiredKeys).toEqual([]);
  });

  it('strips unknown keys and reports missing required props', () => {
    const res = coercePropsToPieceSchema({
      actionKey: 'send_invoice',
      actionMeta: sendInvoice,
      rawProps: { bogus: 1 }
    });
    expect(res.strippedKeys).toContain('bogus');
    expect(res.props).not.toHaveProperty('bogus');
    expect(res.missingRequiredKeys).toEqual(['amount']);
  });

  it('passes props through untouched when no metadata exists', () => {
    const res = coercePropsToPieceSchema({ actionKey: 'x', actionMeta: null, rawProps: { a: '1' } });
    expect(res.props).toEqual({ a: '1' });
  });
});

describe('coercePropsToJsonSchema', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['limit', 'query'],
    properties: {
      limit: { type: 'integer' },
      query: { type: 'string' },
      includeArchived: { type: 'boolean' },
      ids: { type: 'array', items: { type: 'string' } },
      since: { type: 'string', format: 'date' },
      region: { type: 'string', default: 'IN' }
    }
  };

  it('coerces MCP tool inputs to the JSON schema', () => {
    const res = coercePropsToJsonSchema({
      schema,
      rawProps: { limit: '10.7', query: 'unpaid', includeArchived: 'false', ids: 'a,b', since: '2026-12-01T10:00:00Z', extra: 1 }
    });
    expect(res.props['limit']).toBe(10);
    expect(res.props['includeArchived']).toBe(false);
    expect(res.props['ids']).toEqual(['a', 'b']);
    expect(res.props['since']).toBe('2026-12-01');
    expect(res.strippedKeys).toContain('extra');
    expect(res.missingRequiredKeys).toEqual([]);
  });

  it('flags missing required MCP inputs', () => {
    const res = coercePropsToJsonSchema({ schema, rawProps: { limit: 5 } });
    expect(res.missingRequiredKeys).toEqual(['query']);
  });
});

describe('classifyExecutionError', () => {
  it('maps 401s and token errors to AUTH_EXPIRED with a reconnect recovery', () => {
    const info = classifyExecutionError(Object.assign(new Error('Request failed'), { statusCode: 401 }));
    expect(info.code).toBe('AUTH_EXPIRED');
    expect(info.recovery).toBe('RECONNECT_APP');
    expect(classifyExecutionError(new Error('invalid_grant: token revoked')).code).toBe('AUTH_EXPIRED');
  });

  it('maps 429s to RATE_LIMIT', () => {
    const info = classifyExecutionError(Object.assign(new Error('slow down'), { status: 429 }));
    expect(info).toMatchObject({ code: 'RATE_LIMIT', recovery: 'RETRY_LATER' });
  });

  it('maps MCP network failures to MCP_UNREACHABLE only for MCP calls', () => {
    const err = Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' });
    expect(classifyExecutionError(err, { isMcp: true })).toMatchObject({
      code: 'MCP_UNREACHABLE',
      recovery: 'CHECK_MCP_SERVER'
    });
    expect(classifyExecutionError(err).code).not.toBe('MCP_UNREACHABLE');
  });

  it('maps missing-prop AppErrors to MISSING_REQUIRED_PROP', () => {
    const info = classifyExecutionError(AppError.badRequest('amount is required', 'MISSING_REQUIRED_PROP'));
    expect(info).toMatchObject({ code: 'MISSING_REQUIRED_PROP', recovery: 'ASK_FOR_INPUT' });
  });

  it('gives every code a single-line hint', () => {
    const samples = [
      classifyExecutionError(Object.assign(new Error('x'), { status: 503 })),
      classifyExecutionError(Object.assign(new Error('x'), { status: 422 })),
      classifyExecutionError(new Error('boom'))
    ];
    for (const s of samples) {
      expect(s.hint.length).toBeGreaterThan(0);
      expect(s.hint).not.toContain('\n');
    }
    expect(samples.map((s) => s.recovery)).toEqual(['RETRY_LATER', 'FIX_PAYLOAD', 'RETRY']);
  });
});
