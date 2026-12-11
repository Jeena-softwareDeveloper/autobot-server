import type { OAuthProvider } from '@prisma/client';
import type { z } from 'zod';

export type PieceAuthType = 'OAUTH2' | 'API_KEY' | 'SECRET_TEXT' | 'CUSTOM';

export type PieceCategory =
  | 'MARKETING'
  | 'COMMUNICATION'
  | 'PRODUCTIVITY'
  | 'COMMERCE'
  | 'CRM';

export interface PieceCredentialField {
  key: string;
  label: string;
  required: boolean;
  secret?: boolean;
  placeholder?: string;
}

export interface DecryptedPieceCredentials {
  tenantId: string;
  appKey: string;
  accessToken: string | null;
  refreshToken: string | null;
  apiKey: string | null;
  externalAccountId: string | null;
  metadata: Record<string, unknown>;
}

export interface PieceActionDefinition<
  TSchema extends z.ZodObject<z.ZodRawShape> = z.ZodObject<z.ZodRawShape>
> {
  key: string;
  name: string;
  description: string;
  requiresApproval?: boolean;
  previewType?: 'META_AD_PREVIEW' | 'SOCIAL_POST_PREVIEW';
  inputSchema: TSchema;
  execute: (
    input: z.infer<TSchema>,
    credentials: DecryptedPieceCredentials
  ) => Promise<Record<string, unknown>>;
}

export interface EnginePieceDefinition {
  appKey: string;
  displayName: string;
  description: string;
  /** One-line value prop shown on the app card. */
  tagline?: string;
  category: PieceCategory;
  authType: PieceAuthType;
  authUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
  extraAuthParams?: Record<string, string>;
  credentialFields?: PieceCredentialField[];
  actions: PieceActionDefinition[];
  /** Pre-vault `OAuthConnection` row that older modules still read; kept in sync on connect/disconnect. */
  legacyOAuthProvider?: OAuthProvider;
  /** 1-tap managed activation with platform keys; throws when the platform cannot serve it. */
  autoCreate?: (ctx: { tenantId: string; profileId: string }) => Promise<{
    metadata: Record<string, unknown>;
    accountLabel: string;
  }>;
  /** Whether `autoCreate` can currently succeed (platform keys configured). Defaults to true. */
  isAutoCreateAvailable?: () => Promise<boolean>;
  resolveAccountInfo?: (
    accessToken: string,
    extraMetadata?: Record<string, unknown>
  ) => Promise<{ externalAccountId: string; accountLabel: string; metadata?: Record<string, unknown> }>;
}
