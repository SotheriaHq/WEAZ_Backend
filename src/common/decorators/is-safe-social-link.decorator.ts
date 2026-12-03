import { Matches } from 'class-validator';

/**
 * A brand social value as store setup sends it: a handle (`@brand`), a bare
 * domain or path (`brand.com`, `instagram.com/brand`), or an http(s) URL.
 *
 * These values become links on the brand page and in the SEO bot page, so a
 * value may name no other scheme (`javascript:`, `data:`, an app deep link)
 * and may hold no whitespace, control character, quote or angle bracket.
 * Control characters matter: URL parsers strip a leading one, so
 * `\x01javascript:` would otherwise slip past the scheme check.
 */
export const SAFE_SOCIAL_LINK_PATTERN =
  // eslint-disable-next-line no-control-regex
  /^(?:https?:\/\/[^\s\x00-\x1f\x7f<>"'`\\]+|(?![a-z][a-z0-9+.-]*:)[^\s\x00-\x1f\x7f<>"'`\\]+)$/i;

export function IsSafeSocialLink(label: string): PropertyDecorator {
  return Matches(SAFE_SOCIAL_LINK_PATTERN, {
    message: `${label} must be a handle, a domain or an http(s) link`,
  });
}
