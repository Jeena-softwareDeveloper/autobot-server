import { z } from 'zod';
import type { EnginePieceDefinition } from './types.js';

const SHOPIFY_API_VERSION = '2025-10';

export const shopifyPiece: EnginePieceDefinition = {
  appKey: 'shopify',
  displayName: 'Shopify',
  description: 'Sync Shopify store orders, products, and customer counts.',
  category: 'COMMERCE',
  authType: 'API_KEY',
  credentialFields: [
    {
      key: 'shopName',
      label: 'Shop Subdomain',
      required: true,
      placeholder: 'my-store (from my-store.myshopify.com)'
    },
    {
      key: 'apiKey',
      label: 'Admin API Access Token',
      required: true,
      secret: true,
      placeholder: 'shpat_...'
    }
  ],
  actions: [
    {
      key: 'list_orders',
      name: 'List Recent Orders',
      description: 'Fetch recent orders from the connected Shopify store.',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(25).optional(),
        status: z.enum(['open', 'closed', 'cancelled', 'any']).optional()
      }),
      execute: async (input, credentials) => {
        const shopName = String(credentials.metadata['shopName'] ?? credentials.externalAccountId ?? '');
        const token = credentials.apiKey ?? credentials.accessToken;
        if (!shopName || !token) throw new Error('Shopify shopName and Admin API token are required');
        const limit = Number(input['limit'] ?? 10);
        const status = String(input['status'] ?? 'any');
        const res = await fetch(
          `https://${encodeURIComponent(shopName)}.myshopify.com/admin/api/${SHOPIFY_API_VERSION}/orders.json?limit=${limit}&status=${status}`,
          {
            headers: { 'X-Shopify-Access-Token': token },
            signal: AbortSignal.timeout(12000)
          }
        );
        if (!res.ok) throw new Error(`Shopify HTTP ${res.status}`);
        return (await res.json()) as Record<string, unknown>;
      }
    },
    {
      key: 'list_products',
      name: 'List Products',
      description: 'Fetch products from the connected Shopify catalog.',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(25).optional()
      }),
      execute: async (input, credentials) => {
        const shopName = String(credentials.metadata['shopName'] ?? credentials.externalAccountId ?? '');
        const token = credentials.apiKey ?? credentials.accessToken;
        if (!shopName || !token) throw new Error('Shopify shopName and Admin API token are required');
        const limit = Number(input['limit'] ?? 10);
        const res = await fetch(
          `https://${encodeURIComponent(shopName)}.myshopify.com/admin/api/${SHOPIFY_API_VERSION}/products.json?limit=${limit}`,
          {
            headers: { 'X-Shopify-Access-Token': token },
            signal: AbortSignal.timeout(12000)
          }
        );
        if (!res.ok) throw new Error(`Shopify HTTP ${res.status}`);
        return (await res.json()) as Record<string, unknown>;
      }
    }
  ]
};

export const hubspotPiece: EnginePieceDefinition = {
  appKey: 'hubspot',
  displayName: 'HubSpot CRM',
  description: 'Sync leads, contacts, and deals with HubSpot CRM.',
  category: 'CRM',
  authType: 'OAUTH2',
  authUrl: 'https://app.hubspot.com/oauth/authorize',
  tokenUrl: 'https://api.hubapi.com/oauth/v1/token',
  scopes: [
    'crm.objects.contacts.read',
    'crm.objects.contacts.write',
    'crm.objects.deals.read',
    'crm.objects.deals.write'
  ],
  resolveAccountInfo: async (accessToken) => {
    try {
      const res = await fetch(
        `https://api.hubapi.com/oauth/v1/access-tokens/${encodeURIComponent(accessToken)}`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (res.ok) {
        const data = (await res.json()) as { hub_id?: number; hub_domain?: string; user?: string };
        return {
          externalAccountId: String(data.hub_id ?? 'hubspot'),
          accountLabel: data.hub_domain ?? data.user ?? 'HubSpot CRM'
        };
      }
    } catch {
      return { externalAccountId: 'hubspot', accountLabel: 'HubSpot CRM' };
    }
    return { externalAccountId: 'hubspot', accountLabel: 'HubSpot CRM' };
  },
  actions: [
    {
      key: 'create_contact',
      name: 'Create or Update Contact',
      description: 'Create or update a contact record in HubSpot CRM.',
      inputSchema: z.object({
        email: z.string().email().optional(),
        firstname: z.string().trim().min(1),
        phone: z.string().trim().optional(),
        company: z.string().trim().optional()
      }),
      execute: async (input, credentials) => {
        if (!credentials.accessToken) throw new Error('Missing HubSpot access token');
        const res = await fetch('https://api.hubapi.com/crm/v3/objects/contacts', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${credentials.accessToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            properties: {
              firstname: input['firstname'],
              ...(input['email'] ? { email: input['email'] } : {}),
              ...(input['phone'] ? { phone: input['phone'] } : {}),
              ...(input['company'] ? { company: input['company'] } : {})
            }
          }),
          signal: AbortSignal.timeout(12000)
        });
        const raw = await res.text().catch(() => '');
        if (!res.ok) throw new Error(`HubSpot HTTP ${res.status}: ${raw.slice(0, 200)}`);
        return JSON.parse(raw) as Record<string, unknown>;
      }
    },
    {
      key: 'list_deals',
      name: 'List Deals',
      description: 'Fetch latest CRM deals from HubSpot.',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(20).optional()
      }),
      execute: async (input, credentials) => {
        if (!credentials.accessToken) throw new Error('Missing HubSpot access token');
        const limit = Number(input['limit'] ?? 10);
        const res = await fetch(`https://api.hubapi.com/crm/v3/objects/deals?limit=${limit}`, {
          headers: { Authorization: `Bearer ${credentials.accessToken}` },
          signal: AbortSignal.timeout(12000)
        });
        if (!res.ok) throw new Error(`HubSpot HTTP ${res.status}`);
        return (await res.json()) as Record<string, unknown>;
      }
    }
  ]
};
