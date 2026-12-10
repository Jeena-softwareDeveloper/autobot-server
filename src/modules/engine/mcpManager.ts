import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Prisma } from '@prisma/client';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import { decryptSecret, encryptSecret } from '../../utils/crypto.js';
import { redactSecretText } from '../../utils/secretRedaction.js';
import { assertPublicEndpointUrl } from '../../utils/urlSecurity.js';
import { ensureEngineTablesOnce } from './universalIntegrations.js';

export type McpTransportType = 'HTTP' | 'SSE' | 'STDIO';

export interface McpToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface TenantMcpToolDescriptor {
  serverId: string;
  serverName: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

function parseHeaders(headersEncrypted: string | null): Record<string, string> {
  if (!headersEncrypted) {
    return {};
  }
  try {
    const decrypted = decryptSecret(headersEncrypted);
    const parsed = JSON.parse(decrypted) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') {
          out[k] = v;
        }
      }
      return out;
    }
  } catch {
    return {};
  }
  return {};
}

async function createConnectedClient(server: {
  id: string;
  name: string;
  transportType: string;
  url: string | null;
  command: string | null;
  argsJson: Prisma.JsonValue;
  headersEncrypted: string | null;
}): Promise<{ client: Client; close: () => Promise<void> }> {
  const client = new Client(
    { name: 'jeenora-ai-server', version: '1.0.0' },
    { capabilities: {} }
  );

  const headers = parseHeaders(server.headersEncrypted);
  const type = server.transportType.toUpperCase();

  if (type === 'STDIO') {
    if (!server.command?.trim()) {
      throw AppError.badRequest('STDIO MCP server requires a command', 'INVALID_MCP_CONFIG');
    }
    const args = Array.isArray(server.argsJson)
      ? server.argsJson.map((v) => String(v))
      : [];
    const transport = new StdioClientTransport({
      command: server.command.trim(),
      args
    });
    await client.connect(transport);
    return {
      client,
      close: async () => {
        await client.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
      }
    };
  }

  if (!server.url?.trim()) {
    throw AppError.badRequest('MCP server URL is required', 'INVALID_MCP_CONFIG');
  }
  const targetUrl = assertPublicEndpointUrl(server.url.trim());

  if (type === 'SSE') {
    const transport = new SSEClientTransport(targetUrl, {
      requestInit: Object.keys(headers).length > 0 ? { headers } : undefined
    });
    await client.connect(transport);
    return {
      client,
      close: async () => {
        await client.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
      }
    };
  }

  const transport = new StreamableHTTPClientTransport(targetUrl, {
    requestInit: Object.keys(headers).length > 0 ? { headers } : undefined
  });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    }
  };
}

export class McpManagerService {
  async listServers(tenantId: string) {
    await ensureEngineTablesOnce();
    const rows = await prisma.tenantMcpServer.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' }
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      transportType: row.transportType,
      url: row.url,
      command: row.command,
      args: Array.isArray(row.argsJson) ? row.argsJson : [],
      hasHeaders: Boolean(row.headersEncrypted),
      isEnabled: row.isEnabled,
      tools: Array.isArray(row.lastToolsJson) ? (row.lastToolsJson as unknown as McpToolSchema[]) : [],
      lastSyncedAt: row.lastSyncedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    }));
  }

  async registerServer(
    tenantId: string,
    input: {
      name: string;
      transportType: McpTransportType;
      url?: string;
      command?: string;
      args?: string[];
      headers?: Record<string, string>;
      allowUnsafeStdio?: boolean;
    }
  ) {
    await ensureEngineTablesOnce();
    if (input.transportType === 'STDIO' && !input.allowUnsafeStdio) {
      throw AppError.forbidden(
        'STDIO MCP transport is restricted to platform administrators; use HTTP or SSE MCP endpoints',
        'MCP_STDIO_RESTRICTED'
      );
    }
    if (input.transportType === 'HTTP' || input.transportType === 'SSE') {
      if (!input.url) {
        throw AppError.badRequest('URL is required for HTTP/SSE MCP server', 'INVALID_MCP_CONFIG');
      }
      assertPublicEndpointUrl(input.url);
    }

    const headersEncrypted =
      input.headers && Object.keys(input.headers).length > 0
        ? encryptSecret(JSON.stringify(input.headers))
        : null;

    const server = await prisma.tenantMcpServer.upsert({
      where: {
        tenantId_name: {
          tenantId,
          name: input.name.trim()
        }
      },
      update: {
        transportType: input.transportType,
        url: input.url?.trim() ?? null,
        command: input.command?.trim() ?? null,
        argsJson: (input.args ?? []) as Prisma.InputJsonValue,
        headersEncrypted,
        isEnabled: true
      },
      create: {
        tenantId,
        name: input.name.trim(),
        transportType: input.transportType,
        url: input.url?.trim() ?? null,
        command: input.command?.trim() ?? null,
        argsJson: (input.args ?? []) as Prisma.InputJsonValue,
        headersEncrypted,
        isEnabled: true
      }
    });

    const tools = await this.discoverServerTools(tenantId, server.id).catch((err) => {
      logger.warn({ err, tenantId, serverId: server.id }, 'Initial MCP tool discovery deferred');
      return [] as McpToolSchema[];
    });

    return {
      id: server.id,
      name: server.name,
      transportType: server.transportType,
      url: server.url,
      isEnabled: server.isEnabled,
      tools
    };
  }

  async discoverServerTools(tenantId: string, serverId: string): Promise<McpToolSchema[]> {
    await ensureEngineTablesOnce();
    const server = await prisma.tenantMcpServer.findFirst({
      where: { id: serverId, tenantId }
    });
    if (!server) {
      throw AppError.notFound('MCP server not found', 'MCP_SERVER_NOT_FOUND');
    }

    const conn = await createConnectedClient(server);
    try {
      const result = await conn.client.listTools();
      const tools: McpToolSchema[] = (result.tools ?? []).map(
        (t: { name: string; description?: string | null; inputSchema?: unknown }) => ({
          name: t.name,
          description: t.description ?? `MCP tool ${t.name}`,
        inputSchema:
          t.inputSchema && typeof t.inputSchema === 'object'
            ? (t.inputSchema as unknown as Record<string, unknown>)
            : { type: 'object', properties: {} }
      }));

      await prisma.tenantMcpServer.update({
        where: { id: server.id },
        data: {
          lastToolsJson: tools as unknown as Prisma.InputJsonValue,
          lastSyncedAt: new Date()
        }
      });

      return tools;
    } finally {
      await conn.close();
    }
  }

  async listTenantMcpTools(tenantId: string): Promise<TenantMcpToolDescriptor[]> {
    await ensureEngineTablesOnce();
    const servers = await prisma.tenantMcpServer.findMany({
      where: { tenantId, isEnabled: true }
    });

    const out: TenantMcpToolDescriptor[] = [];
    for (const server of servers) {
      const tools = Array.isArray(server.lastToolsJson)
        ? (server.lastToolsJson as unknown as McpToolSchema[])
        : [];
      for (const tool of tools) {
        if (!tool?.name) {
          continue;
        }
        out.push({
          serverId: server.id,
          serverName: server.name,
          toolName: tool.name,
          description: tool.description || tool.name,
          inputSchema: tool.inputSchema ?? { type: 'object', properties: {} }
        });
      }
    }
    return out;
  }

  async callTenantMcpTool(
    tenantId: string,
    serverId: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    await ensureEngineTablesOnce();
    const server = await prisma.tenantMcpServer.findFirst({
      where: { id: serverId, tenantId, isEnabled: true }
    });
    if (!server) {
      throw AppError.notFound('Connected MCP server not found', 'MCP_SERVER_NOT_FOUND');
    }

    const conn = await createConnectedClient(server);
    try {
      const result = await conn.client.callTool({
        name: toolName,
        arguments: args
      });
      return result as unknown as Record<string, unknown>;
    } finally {
      await conn.close();
    }
  }

  async deleteServer(tenantId: string, serverId: string): Promise<{ deleted: true }> {
    await ensureEngineTablesOnce();
    const deleted = await prisma.tenantMcpServer.deleteMany({
      where: { id: serverId, tenantId }
    });
    if (deleted.count === 0) {
      throw AppError.notFound('MCP server not found', 'MCP_SERVER_NOT_FOUND');
    }
    return { deleted: true };
  }
}

export const mcpManager = new McpManagerService();
