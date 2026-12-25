import { BadRequestException } from '@nestjs/common';
import { brandSocialProfileUpdate, parseBrandSocialProfileInput } from './brand-social-profile-input';

describe('deterministic social profile format, not ownership', () => {
  it.each([
    ['instagram','@Maker.ng','https://instagram.com/Maker.ng'],
    ['instagram','https://www.instagram.com/Maker.ng/?igsh=test#bio','https://instagram.com/Maker.ng'],
    ['instagram','instagram.com/maker','https://instagram.com/maker'],
    ['twitter','https://mobile.twitter.com/Brand_1?ref=share','https://x.com/Brand_1'],
    ['twitter','@Brand_1','https://x.com/Brand_1'],
    ['tiktok','https://www.tiktok.com/@maker.ng/?from=web','https://tiktok.com/@maker.ng'],
    ['tiktok','maker','https://tiktok.com/@maker'],
    ['website','www.maker.ng','https://www.maker.ng'],
    ['website','https://maker.ng/collections?colour=red','https://maker.ng/collections?colour=red'],
  ] as const)('accepts and normalizes %s %s', (platform,input,expected) => {
    expect(parseBrandSocialProfileInput(platform,input)).toBe(expected);
  });

  it.each([
    ['instagram','https://instagram.com/p/post'],
    ['instagram','https://instagram.com/reels'],
    ['instagram','https://instagram.com/p/../maker'],
    ['instagram','https://instagram.com/%6daker'],
    ['instagram','https://instagram.com:443/maker'],
    ['instagram','https://instagram.com.evil.com/maker'],
    ['instagram','https://instagram.com@evil.com/maker'],
    ['instagram','https://@instagram.com/maker'],
    ['instagram','https://twitter.com/maker'],
    ['instagram','twitter.com'],
    ['instagram','@a..b'],
    ['twitter','https://x.com/maker/status/1'],
    ['twitter','https://x.com/intent'],
    ['twitter','@name.with.dot'],
    ['twitter','@sixteencharacters'],
    ['tiktok','https://vm.tiktok.com/short'],
    ['tiktok','https://tiktok.com/maker'],
    ['tiktok','https://tiktok.com/@maker/video/1'],
    ['tiktok','@name.'],
    ['website','http://maker.ng'],
    ['website','https://192.168.1.10'],
    ['website','https://brand.local'],
    ['website','https://xn--e1afmkfd.xn--p1ai'],
    ['website','https://maker.ng@localhost'],
    ['website','https://maker.ng:443/private'],
    ['website','https://brand.ng\\@private.local'],
  ] as const)('rejects misleading or non-profile %s %s', (platform,input) => {
    expect(parseBrandSocialProfileInput(platform,input)).toBeNull();
  });

  it('omits unchanged historical values; changed invalid link fails and blank clears', () => {
    const legacy = 'https://instagram.com/p/old-post';
    expect(brandSocialProfileUpdate('instagram',legacy,legacy)).toBeUndefined();
    expect(brandSocialProfileUpdate('instagram',undefined,legacy)).toBeUndefined();
    expect(brandSocialProfileUpdate('instagram','',legacy)).toBeNull();
    expect(() => brandSocialProfileUpdate('instagram','https://instagram.com/p/new',legacy)).toThrow(BadRequestException);
    expect(brandSocialProfileUpdate('instagram','@maker',legacy)).toBe('https://instagram.com/maker');
  });
});
