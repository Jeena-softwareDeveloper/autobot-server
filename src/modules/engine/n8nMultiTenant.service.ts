import { env } from '../../config/env.js';
import { prisma } from '../../config/prisma.js';
import { decryptSecret } from '../../utils/crypto.js';
import { AppError } from '../../utils/appError.js';
import { ensureEngineTablesOnce } from './universalIntegrations.js';

interface N8nConnectionConfig {
  baseUrl: string;
  apiKey: string | null;
  source: 'tenant' | 'platform';
}

export interface N8nWorkflowSummary {
  id: string;
  name: string;
  active: boolean;
  tags: string[];
  webhookPath: string | null;
  updatedAt?: string;
}

async function resolveTenantN8nConfig(tenantId: string): Promise<N8nConnectionConfig | null> {
  await ensureEngineTablesOnce();
  const integration = await prisma.tenantIntegration.findFirst({
    where: {
      tenantId,
      appKey: { in: ['n8n', 'n8n_workflows', 'n8n-workflows'] },
      status: 'CONNECTED'
    }
  });

  if (integration) {
    const meta =
      integration.metadataJson && typeof integration.metadataJson === 'object'
        ? (integration.metadataJson as Record<string, unknown>)
        : {};
    const urlRaw =
      (typeof meta['baseUrl'] === 'string' && meta['baseUrl']) ||
      (typeof meta['url'] === 'string' && meta['url']) ||
      env.N8N_BASE_URL;
    const apiKey = integration.apiKeyEncrypted
      ? decryptSecret(integration.apiKeyEncrypted)
      : integration.accessTokenEncrypted
        ? decryptSecret(integration.accessTokenEncrypted)
        : env.N8N_API_KEY ?? null;
    if (urlRaw) {
      return {
        baseUrl: urlRaw.replace(/\/+$/, ''),
        apiKey,
        source: 'tenant'
      };
    }
  }

  if (env.N8N_BASE_URL) {
    return {
      baseUrl: env.N8N_BASE_URL.replace(/\/+$/, ''),
      apiKey: env.N8N_API_KEY ?? null,
      source: 'platform'
    };
  }

  return null;
}

async function fetchN8nApi<T>(
  cfg: N8nConnectionConfig,
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...(init.headers as Record<string, string> | undefined)
  };
  if (cfg.apiKey) {
    headers['X-N8N-API-KEY'] = cfg.apiKey;
  }

  const res = await fetch(`${cfg.baseUrl}${path}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(15_000)
  });

  const text = await res.text();
  if (!res.ok) {
    throw AppError.badRequest(
      `n8n API returned HTTP ${res.status}: ${text.slice(0, 300)}`,
      'N8N_API_ERROR'
    );
  }
  return text ? (JSON.parse(text) as T) : ({} as T);
}

function extractWebhookPath(workflow: Record<string, unknown>): string | null {
  const nodes = Array.isArray(workflow['nodes']) ? workflow['nodes'] : [];
  for (const node of nodes) {
    if (!node || typeof node !== 'object') {
      continue;
    }
    const rec = node as Record<string, unknown>;
    if (String(rec['type'] ?? '').toLowerCase().includes('webhook')) {
      const params =
        rec['parameters'] && typeof rec['parameters'] === 'object'
          ? (rec['parameters'] as Record<string, unknown>)
          : {};
      if (typeof params['path'] === 'string' && params['path'].trim()) {
        return params['path'].trim().replace(/^\/+/, '');
      }
    }
  }
  return null;
}

/**
 * Multi-Tenant n8n Layer:
 * Strictly scopes workflows per `tenantId` using `TenantWorkflow`, while allowing tenants
 * to either bind their own n8n server or run tenant-scoped webhook/REST flows on the VPS n8n.
 */
export const n8nMultiTenantService = {
  async listTenantWorkflows(tenantId: string) {
    await ensureEngineTablesOnce();
    const cfg = await resolveTenantN8nConfig(tenantId);
    const registered = await prisma.tenantWorkflow.findMany({
      where: { tenantId },
      orderBy: { updatedAt: 'desc' }
    });

    if (!cfg || !cfg.apiKey) {
      return {
        connected: Boolean(cfg),
        source: cfg?.source ?? null,
        workflows: registered.map((w) => ({
          id: w.n8nWorkflowId,
          name: w.name,
          description: w.description,
          active: w.isActive,
          webhookUrl: w.webhookUrl,
          triggerMode: w.triggerMode,
          registered: true
        }))
      };
    }

    const remoteList: N8nWorkflowSummary[] = [];
    try {
      const data = await fetchN8nApi<{ data?: Array<Record<string, unknown>> }>(
        cfg,
        '/api/v1/workflows?limit=50'
      );
      for (const wf of data.data ?? []) {
        const id = String(wf['id'] ?? '').trim();
        const name = String(wf['name'] ?? '').trim();
        if (!id || !name) {
          continue;
        }
        const tags = Array.isArray(wf['tags'])
          ? wf['tags'].map((t) =>
              typeof t === 'string' ? t : String((t as Record<string, unknown>)?.['name'] ?? '')
            )
          : [];
        remoteList.push({
          id,
          name,
          active: Boolean(wf['active']),
          tags: tags.filter(Boolean),
          webhookPath: extractWebhookPath(wf),
          updatedAt: typeof wf['updatedAt'] === 'string' ? wf['updatedAt'] : undefined
        });
      }
    } catch {
      // Fall back to DB-registered tenant workflows when live n8n polling is unavailable
    }

    // Tenant sees workflows registered to them OR (if using dedicated tenant n8n) all remote ones
    const registeredMap = new Map(registered.map((r) => [r.n8nWorkflowId, r]));
    const visibleRemote =
      cfg.source === 'tenant'
        ? remoteList
        : remoteList.filter((r) => registeredMap.has(r.id));

    const merged = visibleRemote.map((r) => {
      const saved = registeredMap.get(r.id);
      return {
        id: r.id,
        name: saved?.name ?? r.name,
        description: saved?.description ?? null,
        active: r.active,
        webhookUrl:
          saved?.webhookUrl ??
          (r.webhookPath ? `${cfg.baseUrl}/webhook/${r.webhookPath}` : null),
        triggerMode: saved?.triggerMode ?? (r.webhookPath ? 'WEBHOOK' : 'API'),
        registered: Boolean(saved),
        tags: r.tags
      };
    });

    for (const saved of registered) {
      if (!merged.some((m) => m.id === saved.n8nWorkflowId)) {
        merged.push({
          id: saved.n8nWorkflowId,
          name: saved.name,
          description: saved.description,
          active: saved.isActive,
          webhookUrl: saved.webhookUrl,
          triggerMode: saved.triggerMode,
          registered: true,
          tags: []
        });
      }
    }

    return {
      connected: true,
      source: cfg.source,
      workflows: merged
    };
  },

  async registerTenantWorkflow(params: {
    tenantId: string;
    n8nWorkflowId: string;
    name: string;
    description?: string;
    webhookUrl?: string;
    triggerMode?: 'WEBHOOK' | 'API';
  }) {
    await ensureEngineTablesOnce();
    return prisma.tenantWorkflow.upsert({
      where: {
        tenantId_n8nWorkflowId: {
          tenantId: params.tenantId,
          n8nWorkflowId: params.n8nWorkflowId.trim()
        }
      },
      create: {
        tenantId: params.tenantId,
        n8nWorkflowId: params.n8nWorkflowId.trim(),
        name: params.name.trim(),
        description: params.description?.trim() ?? null,
        webhookUrl: params.webhookUrl?.trim() ?? null,
        triggerMode: params.triggerMode ?? (params.webhookUrl ? 'WEBHOOK' : 'API'),
        isActive: true
      },
      update: {
        name: params.name.trim(),
        ...(params.description !== undefined ? { description: params.description.trim() } : {}),
        ...(params.webhookUrl !== undefined ? { webhookUrl: params.webhookUrl.trim() } : {}),
        ...(params.triggerMode ? { triggerMode: params.triggerMode } : {})
      }
    });
  },

  async removeTenantWorkflow(tenantId: string, n8nWorkflowId: string) {
    await ensureEngineTablesOnce();
    return prisma.tenantWorkflow.deleteMany({
      where: { tenantId, n8nWorkflowId: n8nWorkflowId.trim() }
    });
  },

  async triggerTenantWorkflow(params: {
    tenantId: string;
    n8nWorkflowId: string;
    payload?: Record<string, unknown>;
  }): Promise<{ ok: boolean; workflowId: string; response: unknown }> {
    await ensureEngineTablesOnce();
    const cfg = await resolveTenantN8nConfig(params.tenantId);
    const saved = await prisma.tenantWorkflow.findUnique({
      where: {
        tenantId_n8nWorkflowId: {
          tenantId: params.tenantId,
          n8nWorkflowId: params.n8nWorkflowId.trim()
        }
      }
    });

    if (cfg?.source !== 'tenant' && !saved) {
      throw AppError.forbidden(
        'This n8n workflow is not assigned to your workspace.',
        'N8N_WORKFLOW_FORBIDDEN'
      );
    }

    const enrichedPayload = {
      tenantId: params.tenantId,
      workflowId: params.n8nWorkflowId,
      ...(params.payload ?? {})
    };

    const webhookTarget = saved?.webhookUrl;
    if (webhookTarget) {
      const res = await fetch(webhookTarget, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(enrichedPayload),
        signal: AbortSignal.timeout(20_000)
      });
      const text = await res.text();
      if (!res.ok) {
        throw AppError.badRequest(
          `n8n webhook returned HTTP ${res.status}: ${text.slice(0, 300)}`,
          'N8N_WEBHOOK_FAILED'
        );
      }
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : { triggered: true };
      } catch {
        // keep text
      }
      return { ok: true, workflowId: params.n8nWorkflowId, response: parsed };
    }

    if (!cfg || !cfg.apiKey) {
      throw AppError.badRequest(
        'n8n is not connected or webhook URL is missing for this workflow.',
        'N8N_NOT_CONNECTED'
      );
    }

    // Look up workflow webhook path dynamically when called on tenant's n8n instance
    const wfDetails = await fetchN8nApi<Record<string, unknown>>(
      cfg,
      `/api/v1/workflows/${encodeURIComponent(params.n8nWorkflowId)}`
    );
    const hookPath = extractWebhookPath(wfDetails);
    if (hookPath) {
      const hookUrl = `${cfg.baseUrl}/webhook/${hookPath}`;
      const res = await fetch(hookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(enrichedPayload),
        signal: AbortSignal.timeout(20_000)
      });
      const text = await res.text();
      if (!res.ok) {
        throw AppError.badRequest(`n8n webhook failed (${res.status}): ${text.slice(0, 300)}`, 'N8N_WEBHOOK_FAILED');
      }
      return {
        ok: true,
        workflowId: params.n8nWorkflowId,
        response: text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : { triggered: true }
      };
    }

    const execResult = await fetchN8nApi<unknown>(
      cfg,
      `/api/v1/workflows/${encodeURIComponent(params.n8nWorkflowId)}/run`,
      {
        method: 'POST',
        body: JSON.stringify({ data: enrichedPayload })
      }
    );
    return { ok: true, workflowId: params.n8nWorkflowId, response: execResult };
  }
};
