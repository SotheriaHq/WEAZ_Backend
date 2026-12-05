import type { IncomingHttpHeaders } from 'http';

/**
 * One browser-origin policy for the HTTP API (CORS, `main.ts`) and the
 * realtime socket (`EventsGateway`).
 *
 * The two used to keep separate lists: the socket always added the localhost
 * development origins, even in production, while HTTP dropped them there.
 */

export const DEV_BROWSER_ORIGINS: readonly string[] = Object.freeze([
  'http://localhost:3000',
  'http://localhost:5173',
  'http://localhost:4173', // Vite preview default
  'http://localhost:4174', // Vite alt preview
]);

export type OriginPolicyInput = {
  /** Comma-separated `CORS_ALLOWED_ORIGINS`. */
  configuredOrigins?: string | null;
  /** `NODE_ENV`; the development origins are added only outside production. */
  nodeEnv?: string | null;
  /** `CORS_ALLOW_PRIVATE_NETWORK` already parsed to a boolean. */
  allowPrivateNetwork?: boolean;
};

export type OriginPolicy = {
  readonly allowedOrigins: readonly string[];
  readonly allowPrivateNetwork: boolean;
  isAllowed(origin: string): boolean;
};

export const parseOrigin = (origin: string): URL | null => {
  try {
    return new URL(origin);
  } catch {
    return null;
  }
};

export const isLoopbackHostname = (hostname: string): boolean => {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
};

export const isPrivateNetworkHostname = (hostname: string): boolean => {
  const normalized = hostname.trim().toLowerCase();
  if (!normalized) return false;
  if (isLoopbackHostname(normalized)) return true;
  if (normalized === 'host.docker.internal') return true;

  if (/^10\./.test(normalized)) return true;
  if (/^192\.168\./.test(normalized)) return true;
  if (/^169\.254\./.test(normalized)) return true;

  const octets = normalized.split('.');
  if (octets.length === 4 && octets.every((part) => /^\d+$/.test(part))) {
    const first = Number(octets[0]);
    const second = Number(octets[1]);
    if (first === 172 && second >= 16 && second <= 31) {
      return true;
    }
  }

  return false;
};

export const isSameLoopbackOrigin = (
  incomingOrigin: string,
  allowedOrigin: string,
): boolean => {
  const incoming = parseOrigin(incomingOrigin);
  const allowed = parseOrigin(allowedOrigin);
  if (!incoming || !allowed) return false;

  if (
    !isLoopbackHostname(incoming.hostname) ||
    !isLoopbackHostname(allowed.hostname)
  ) {
    return false;
  }

  const incomingPort =
    incoming.port || (incoming.protocol === 'https:' ? '443' : '80');
  const allowedPort =
    allowed.port || (allowed.protocol === 'https:' ? '443' : '80');

  return incoming.protocol === allowed.protocol && incomingPort === allowedPort;
};

export function resolveAllowedOrigins(input: OriginPolicyInput): string[] {
  const allowedOrigins = String(input.configuredOrigins ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  const isProduction =
    String(input.nodeEnv ?? '')
      .trim()
      .toLowerCase() === 'production';
  if (!isProduction) {
    for (const origin of DEV_BROWSER_ORIGINS) {
      if (!allowedOrigins.includes(origin)) allowedOrigins.push(origin);
    }
  }
  return allowedOrigins;
}

export function createOriginPolicy(input: OriginPolicyInput): OriginPolicy {
  const allowedOrigins = Object.freeze(resolveAllowedOrigins(input));
  const allowPrivateNetwork = input.allowPrivateNetwork === true;
  return {
    allowedOrigins,
    allowPrivateNetwork,
    isAllowed(origin: string): boolean {
      const incoming = parseOrigin(origin);
      const incomingHost = incoming?.hostname ?? '';
      if (
        allowPrivateNetwork &&
        incomingHost &&
        isPrivateNetworkHostname(incomingHost)
      ) {
        return true;
      }
      return (
        allowedOrigins.includes(origin) ||
        allowedOrigins.some((allowed) => isSameLoopbackOrigin(origin, allowed))
      );
    },
  };
}

const firstHeader = (value: string | string[] | undefined): string =>
  (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim() ?? '';

/**
 * Whether a WebSocket/polling handshake may proceed.
 *
 * Socket.IO's `cors` option only shapes polling responses; a WebSocket upgrade
 * is never refused for its Origin. This closes that gap with the HTTP rules,
 * plus two cases browsers never produce from a foreign page:
 *
 * - no Origin header: native and server clients (same as HTTP CORS);
 * - an Origin naming this API host itself: React Native's WebSocket sets
 *   Origin to the target URL's own origin (`https://api.weaz.me`). A browser
 *   page on another site cannot claim that origin, nor set Host or
 *   X-Forwarded-Host on a WebSocket request.
 */
export function isRealtimeHandshakeAllowed(
  headers: IncomingHttpHeaders,
  policy: OriginPolicy,
): boolean {
  const origin = firstHeader(headers.origin);
  if (!origin) return true;
  if (policy.isAllowed(origin)) return true;
  const parsed = parseOrigin(origin);
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:'))
    return false;
  const ownHosts = [
    firstHeader(headers.host),
    firstHeader(headers['x-forwarded-host']),
  ]
    .filter(Boolean)
    .map((host) => host.toLowerCase());
  return ownHosts.includes(parsed.host.toLowerCase());
}
