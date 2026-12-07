import * as jwt from 'jsonwebtoken';


type CountableClaims = { sub?: unknown; exp?: unknown };

const BEARER = /^Bearer\s+(.+)$/i;

export function extractAccessToken(
  req: Record<string, any>,
  cookieName: string,
): string | null {
  const cookies = req?.cookies as Record<string, unknown> | undefined;
  const fromCookie = cookies?.[cookieName];
  if (typeof fromCookie === 'string' && fromCookie.trim()) {
    return fromCookie.trim();
  }

  const header = req?.headers?.authorization;
  if (typeof header === 'string') {
    const match = BEARER.exec(header.trim());
    if (match?.[1]?.trim()) return match[1].trim();
  }

  return null;
}

const VERIFIED_CACHE_MAX = 1000;
const verifiedCache = new Map<string, { userId: string; expiresAtMs: number }>();

function rememberVerified(token: string, userId: string, expiresAtMs: number) {
  if (verifiedCache.size >= VERIFIED_CACHE_MAX) {
    const oldest = verifiedCache.keys().next().value;
    if (oldest !== undefined) verifiedCache.delete(oldest);
  }
  verifiedCache.set(token, { userId, expiresAtMs });
}

export function resetVerifiedTokenCache() {
  verifiedCache.clear();
}

export function resolveVerifiedUserId(
  token: string | null,
  secrets: readonly string[],
): string | null {
  if (!token) return null;

  const now = Date.now();
  const cached = verifiedCache.get(token);
  if (cached) {
    if (cached.expiresAtMs > now) return cached.userId;
    verifiedCache.delete(token);
  }

  for (const secret of secrets) {
    try {
      const claims = jwt.verify(token, secret) as CountableClaims;
      const sub = claims?.sub;
      if (typeof sub !== 'string' || !sub.trim()) {
        return null;
      }

      const userId = sub.trim();
      const exp = typeof claims.exp === 'number' ? claims.exp * 1000 : 0;
      rememberVerified(token, userId, exp > now ? exp : now + 60_000);
      return userId;
    } catch {
      // Wrong secret during rotation, expired, tampered, malformed — all mean
      // "not identified". Try the next secret, then fall back to IP.
    }
  }

  return null;
}

export function buildTracker(userId: string | null, ip: string): string {
  return userId ? `user:${userId}` : `ip:${ip}`;
}
