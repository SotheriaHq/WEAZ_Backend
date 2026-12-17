export type BrandLinkPlatform = 'instagram' | 'facebook' | 'twitter' | 'tiktok' | 'website';

export type BrandOutboundLink = { href: string; hostname: string };

const PLATFORM_HOSTS: Record<Exclude<BrandLinkPlatform, 'website'>, readonly string[]> = {
  instagram: ['instagram.com', 'www.instagram.com'],
  facebook: ['facebook.com', 'www.facebook.com', 'm.facebook.com'],
  twitter: ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'],
  tiktok: ['tiktok.com', 'www.tiktok.com'],
};

const HANDLE = /^@?[a-z0-9._-]{1,60}$/i;
const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
// eslint-disable-next-line no-control-regex
const DISALLOWED_CHARACTERS = /[\s\x00-\x1f\x7f<>"'\x60\\]/;

export function parseBrandOutboundLink(
  platform: BrandLinkPlatform,
  input: unknown,
): BrandOutboundLink | null {
  if (typeof input !== 'string') return null;
  const value = input.trim();
  if (!value || value.length > 2048 || DISALLOWED_CHARACTERS.test(value) || value.startsWith('/')) return null;

  const hosts = platform === 'website' ? null : PLATFORM_HOSTS[platform];
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(value);
  if (hasScheme && !/^https:\/\//i.test(value)) return null;
  if (!hasScheme && hosts && HANDLE.test(value) && !hosts.includes(value.toLowerCase())) {
    const handle = value.replace(/^@/, '');
    if (handle === '.' || handle === '..') return null;
    const path = platform === 'tiktok' ? '@' + handle : handle;
    return { href: 'https://' + hosts[0] + '/' + path, hostname: hosts[0] };
  }
  if (!hasScheme && value.startsWith('@')) return null;

  try {
    const url = new URL(hasScheme ? value : 'https://' + value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !HOSTNAME.test(url.hostname) || (hosts && !hosts.includes(url.hostname))) return null;
    return { href: url.pathname === '/' && !url.search && !url.hash ? url.origin : url.href, hostname: url.hostname };
  } catch {
    return null;
  }
}
