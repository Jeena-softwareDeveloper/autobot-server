-- Add the NEEDS_REAUTH state so a revoked OAuth token can be surfaced to the UI.
ALTER TYPE "OAuthStatus" ADD VALUE IF NOT EXISTS 'NEEDS_REAUTH';
