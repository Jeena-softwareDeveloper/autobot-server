import type {
  BotConfig,
  OAuthConnection,
  OAuthProvider,
  Profile,
  SubscriptionPlan,
  Tenant,
  TenantRole
} from '@prisma/client';
import { LRUCache } from 'lru-cache';

export type CachedTenantMembership = {
  tenantId: string;
  profileId: string;
  role: TenantRole;
};

export type CachedOAuthSummary = Omit<
  OAuthConnection,
  'accessTokenEncrypted' | 'refreshTokenEncrypted'
>;

const CACHE_OPTIONS = {
  max: 5000,
  ttl: 60000
} as const;

export const profileCache = new LRUCache<string, Profile>(CACHE_OPTIONS);
export const tenantCache = new LRUCache<string, Tenant>(CACHE_OPTIONS);
export const tenantMemberCache = new LRUCache<string, CachedTenantMembership>(CACHE_OPTIONS);
export const botConfigCache = new LRUCache<string, BotConfig>(CACHE_OPTIONS);
export const oauthConnectionCache = new LRUCache<string, CachedOAuthSummary[]>(CACHE_OPTIONS);
export const activePlansCache = new LRUCache<string, SubscriptionPlan[]>({
  max: 10,
  ttl: 60000
});

export function tenantMemberCacheKey(tenantId: string, profileId: string): string {
  return `${tenantId}:${profileId}`;
}

export function oauthCacheKey(tenantId: string, provider?: OAuthProvider): string {
  return provider ? `${tenantId}:${provider}` : tenantId;
}

export function invalidateProfileCache(profileId: string): void {
  profileCache.delete(profileId);
}

export function invalidateTenantCache(tenantId: string): void {
  tenantCache.delete(tenantId);
}

export function invalidateTenantMemberCache(tenantId: string, profileId: string): void {
  tenantMemberCache.delete(tenantMemberCacheKey(tenantId, profileId));
}

export function invalidateBotConfigCache(tenantId: string): void {
  botConfigCache.delete(tenantId);
}

export function invalidateOAuthCache(tenantId: string): void {
  oauthConnectionCache.delete(oauthCacheKey(tenantId));
}

export function invalidateActivePlansCache(): void {
  activePlansCache.clear();
}
