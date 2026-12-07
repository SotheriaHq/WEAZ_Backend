import { Matches } from 'class-validator';

export const SAFE_SOCIAL_LINK_PATTERN =
  // eslint-disable-next-line no-control-regex
  /^(?:https?:\/\/[^\s\x00-\x1f\x7f<>"'`\\]+|(?![a-z][a-z0-9+.-]*:)[^\s\x00-\x1f\x7f<>"'`\\]+)$/i;

export function IsSafeSocialLink(label: string): PropertyDecorator {
  return Matches(SAFE_SOCIAL_LINK_PATTERN, {
    message: `${label} must be a handle, a domain or an http(s) link`,
  });
}
