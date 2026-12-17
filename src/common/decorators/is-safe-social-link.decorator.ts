import { ValidateBy } from 'class-validator';
import { parseBrandOutboundLink, type BrandLinkPlatform } from '../utils/brand-outbound-link';

export function IsSafeSocialLink(platform: BrandLinkPlatform): PropertyDecorator {
  return ValidateBy({
    name: 'isSafeSocialLink',
    validator: {
      validate: (value: unknown) => typeof value === 'string' &&
        (value.trim().length === 0 || parseBrandOutboundLink(platform, value) !== null),
      defaultMessage: () => platform === 'website'
        ? 'Website must be a domain or an HTTPS link'
        : 'Use a handle or an HTTPS link to the selected social platform',
    },
  });
}
