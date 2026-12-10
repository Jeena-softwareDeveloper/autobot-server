// Ported & adapted from nod-main/src/shared/public-address.ts + link-preview.ts
import { isIP } from 'node:net';

export function isPublicIpv4Address(address: string): boolean {
  const octets = address.split('.').map(Number);
  if (
    octets.length !== 4 ||
    octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return false;
  }
  const [a = 0, b = 0, c = 0] = octets;
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && ((b === 0 && (c === 0 || c === 2)) || b === 168 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

export function isPublicAddress(url: URL): boolean {
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    (url.port && !['80', '443'].includes(url.port))
  ) {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (
    !host.includes('.') ||
    /(?:^|\.)(?:localhost|local|internal|test|invalid|example)$/.test(host) ||
    (/^\d+\.\d+\.\d+\.\d+$/.test(host) && !isPublicIpv4Address(host)) ||
    isIP(host) === 6 ||
    host.includes(':')
  ) {
    return false;
  }
  return true;
}

export function publicMediaUrl(value: string): string | null {
  if (value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (!isPublicAddress(url)) return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function hasSensitiveParams(params: URLSearchParams, sensitive: RegExp): boolean {
  for (const [key, param] of params) {
    if (
      sensitive.test(key) ||
      /^[A-Za-z\d_-]{40,}$/.test(param) ||
      /^eyJ[A-Za-z\d_-]*\.[A-Za-z\d_-]+\.[A-Za-z\d_-]*$/.test(param)
    ) {
      return true;
    }
  }
  return false;
}

export function publicActionUrl(value: string): string | null {
  if (value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !isPublicAddress(url)) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (
      /^(?:auth|login|accounts)\./i.test(host) ||
      ['connect.composio.dev', 'app.composio.dev'].includes(host)
    ) {
      return null;
    }
    const decoded = decodeURIComponent(url.pathname + url.hash);
    if (
      /(?:^|[/#])(?:vault|credentials|credential-requests|payments|payment-requests|approvals?|consent|reset|auth|oauth|authorize|login|signin|reset-password|password-reset|invite|invitation|unsubscribe|logout|signout)(?:\/|$|[?#])/i.test(
        decoded
      ) ||
      /\/api\/artifacts(?:\/|$)/i.test(decoded)
    ) {
      return null;
    }
    if (
      /(?:access[_-]?token|refresh[_-]?token|password|secret|session|authorization|api[_-]?key)=/i.test(
        decoded
      )
    ) {
      return null;
    }
    const sensitive =
      /(?:token|secret|password|passcode|credential|signature|session|authorization|(?:^|[_-])(?:key|auth|sig|jwt|state|nonce|grant|challenge)(?:$|[_-]))/i;
    if (hasSensitiveParams(url.searchParams, sensitive)) return null;
    if (url.pathname.split('/').some((part) => /^[A-Za-z\d_-]{64,}$/.test(part))) return null;
    const hash = url.hash.startsWith('#') ? url.hash.slice(1) : '';
    if (hash) {
      const decodedHash = decodeURIComponent(hash);
      if (
        decodedHash
          .split(/[/?&#=]/)
          .some(
            (part) =>
              /^[A-Za-z\d_-]{64,}$/.test(part) ||
              /^eyJ[A-Za-z\d_-]*\.[A-Za-z\d_-]+\.[A-Za-z\d_-]*$/.test(part)
          )
      ) {
        return null;
      }
      const queryIndex = hash.indexOf('?');
      if (
        queryIndex >= 0 &&
        hasSensitiveParams(new URLSearchParams(hash.slice(queryIndex + 1)), sensitive)
      ) {
        return null;
      }
      if (hash.includes('=') && hasSensitiveParams(new URLSearchParams(hash), sensitive)) {
        return null;
      }
    }
    return url.href;
  } catch {
    return null;
  }
}

export function assertPublicEndpointUrl(rawUrl: string): URL {
  const parsed = URL.parse(rawUrl.trim());
  if (!parsed || !isPublicAddress(parsed)) {
    throw new Error(
      'Endpoint URL must be a valid public HTTP(S) host without embedded credentials or private/localhost network addresses.'
    );
  }
  return parsed;
}
