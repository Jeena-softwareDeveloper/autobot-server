interface MetaGraphErrorEnvelope {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
  };
}

/** Extracts a concise human-readable error message from a Meta Graph API JSON error body. */
export function parseMetaErrorMessage(rawBody: string): string | null {
  if (!rawBody) {
    return null;
  }

  try {
    const parsed = JSON.parse(rawBody) as MetaGraphErrorEnvelope;
    const message = parsed.error?.message?.trim();
    return message && message.length > 0 ? message : null;
  } catch {
    return null;
  }
}
