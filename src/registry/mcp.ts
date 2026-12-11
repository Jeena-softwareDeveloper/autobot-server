import { MCPClient } from '@mastra/mcp';
import { z } from 'zod';
import { json, query, queryOne } from '../db/pool';
import { tryDecrypt } from '../lib/crypto';
import { AppError } from '../lib/errors';

interface McpRow {
  id: string;
  name: string;
  transportType: string;
  url: string | null;
  headersEncrypted: string | null;
  isEnabled: boolean;
}

function toJsonSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') return {};
  try {
    return z.toJSONSchema(schema as z.ZodType) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function loadServer(tenantId: string, serverId: string): Promise<McpRow> {
  const row = await queryOne<McpRow>(
    `select id, name, "transportType", url, "headersEncrypted", "isEnabled" from "TenantMcpServer" where "tenantId" = $1 and id = $2`,
    [tenantId, serverId]
  );
  if (!row || !row.isEnabled) throw AppError.notFound('MCP server not found or disabled', 'MCP_SERVER_NOT_FOUND');
  // Tenant-supplied stdio commands would run on this host, so only remote (HTTP/SSE) servers are allowed.
  if (!row.url) throw AppError.badRequest('Only remote (URL) MCP servers are supported', 'MCP_TRANSPORT_UNSUPPORTED');
  return row;
}

function clientFor(row: McpRow): MCPClient {
  const headers = row.headersEncrypted ? (JSON.parse(tryDecrypt(row.headersEncrypted) ?? '{}') as Record<string, string>) : {};
  return new MCPClient({
    id: `tenant-mcp-${row.id}`,
    servers: { [row.name]: { url: new URL(row.url!), requestInit: { headers } } },
    timeout: 30_000
  });
}

export async function callMcpTool(
  tenantId: string,
  serverId: string,
  toolName: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const row = await loadServer(tenantId, serverId);
  const client = clientFor(row);
  try {
    const tools = await client.listTools();
    const tool = Object.entries(tools).find(([key]) => key === `${row.name}_${toolName}` || key.endsWith(`_${toolName}`))?.[1];
    if (!tool?.execute) throw AppError.notFound(`MCP tool "${toolName}" not found on ${row.name}`, 'MCP_TOOL_NOT_FOUND');
    const output = await tool.execute(args as never, {} as never);
    return output && typeof output === 'object' ? (output as Record<string, unknown>) : { output };
  } finally {
    await client.disconnect().catch(() => undefined);
  }
}

/** Refreshes the cached tool list the registry turns into app actions. */
export async function syncMcpServer(tenantId: string, serverId: string): Promise<number> {
  const row = await loadServer(tenantId, serverId);
  const client = clientFor(row);
  try {
    const tools = await client.listTools();
    const list = Object.entries(tools).map(([key, tool]) => ({
      name: key.startsWith(`${row.name}_`) ? key.slice(row.name.length + 1) : key,
      description: tool.description ?? '',
      inputSchema: toJsonSchema((tool as { inputSchema?: unknown }).inputSchema)
    }));
    await query(
      `update "TenantMcpServer" set "lastToolsJson" = $3::jsonb, "lastSyncedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [tenantId, serverId, json(list)]
    );
    return list.length;
  } finally {
    await client.disconnect().catch(() => undefined);
  }
}
