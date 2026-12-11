import { AppError } from '../lib/errors';
import { render } from '../lib/template';
import { findLeadRow, serializeLead } from '../domain/leads';

type Resolver = (tenantId: string, value: unknown) => Promise<unknown>;

/** Named data loaders an action can request in its `resolve` metadata (e.g. `"lead": "{{inputs.leadId}}"`). */
const resolvers: Record<string, Resolver> = {
  lead: async (tenantId, id) => {
    const row = typeof id === 'string' && id ? await findLeadRow(tenantId, id) : null;
    if (!row) throw AppError.notFound('Lead not found', 'LEAD_NOT_FOUND');
    return serializeLead(row);
  }
};

export async function runResolvers(
  tenantId: string,
  spec: Record<string, string>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, template] of Object.entries(spec)) {
    const resolver = resolvers[name];
    if (!resolver) throw new AppError(500, 'UNKNOWN_RESOLVER', `Registry metadata uses unknown resolver "${name}"`);
    out[name] = await resolver(tenantId, render(template, ctx));
  }
  return out;
}
