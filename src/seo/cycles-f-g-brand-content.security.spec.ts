import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { BagEligibilityService } from '../bagging/bag-eligibility.service';
import { UpdateBrandProfileDto } from '../brands/dto/update-brand-profile.dto';
import {
  brandVerificationApprovedEmail,
  collectionPublishedEmail,
} from '../email/email.templates';
import { parseBrandOutboundLink } from '../common/utils/brand-outbound-link';
import { UpdateStoreProfileDto } from '../store/dto/update-store-profile.dto';
import { serializeJsonLdForHtml, toPublicHttpUrl } from './seo-schema.helpers';
import { BOT_HTML_CONTENT_SECURITY_POLICY, SeoController } from './seo.controller';
import { SeoService } from './seo.service';
import type { SeoPageMeta } from './seo.types';


const BREAKOUT = '</script><script>fetch("/api/v1/auth/me")</script>';

function botMeta(jsonLd: Record<string, unknown>): SeoPageMeta {
  return {
    canonicalUrl: 'https://weaz.me/brand/x',
    title: 'Brand',
    description: 'Brand',
    robots: 'index, follow',
    httpStatus: 200,
    og: {
      title: 'Brand',
      description: 'Brand',
      image: '',
      type: 'website',
      url: 'https://weaz.me/brand/x',
    },
    twitter: { card: 'summary', title: 'Brand', description: 'Brand', image: '' },
    jsonLd,
  } as unknown as SeoPageMeta;
}

describe('CYCLE-G-G10-01 SEO bot HTML keeps brand text inside the JSON-LD block', () => {
  const service = new SeoService({} as any, {} as any, {} as any);

  it('never lets a brand value close the script element', () => {
    const jsonLd = {
      '@type': 'ClothingStore',
      name: BREAKOUT,
      description: `a & b <img src=x onerror=alert(1)>   ${BREAKOUT}`,
    };
    const html = service.buildBotHtml(botMeta(jsonLd));

    expect(html.match(/<script/gi)).toHaveLength(1);
    expect(html.match(/<\/script>/gi)).toHaveLength(1);
    expect(html).not.toContain('<img');

    const block = html.split('<script type="application/ld+json">')[1].split('</script>')[0];
    expect(JSON.parse(block)).toEqual(jsonLd);
  });

  it('encodes every HTML-significant character as a JSON escape', () => {
    const out = serializeJsonLdForHtml({ v: '<>&  ' });
    expect(out).toBe('{"v":"\\u003c\\u003e\\u0026\\u2028\\u2029"}');
  });

  it('keeps only absolute http(s) links for sameAs', () => {
    expect(toPublicHttpUrl('https://instagram.com/brand')).toBe('https://instagram.com/brand');
    expect(toPublicHttpUrl('http://brand.com')).toBe('http://brand.com/');
    for (const bad of ['javascript:alert(1)', 'data:text/html,<b>', '@brand', 'brand.com', '', null, undefined]) {
      expect(toPublicHttpUrl(bad)).toBeNull();
    }
  });

  it('serves the bot page with a policy that allows no script, style or frame', async () => {
    const meta = botMeta({ name: BREAKOUT });
    const seoService = {
      resolvePageMeta: jest.fn().mockResolvedValue(meta),
      buildBotHtml: jest.fn().mockReturnValue('<!doctype html>'),
    };
    const controller = new SeoController(seoService as any, {} as any);
    const headers: Record<string, string> = {};
    const res: any = {
      setHeader: jest.fn((k: string, v: string) => {
        headers[k] = v;
      }),
      status: jest.fn(() => res),
      type: jest.fn(() => res),
      send: jest.fn(() => res),
    };

    await controller.renderBotHtml('/brand/x', res);

    expect(headers['Content-Security-Policy']).toBe(BOT_HTML_CONTENT_SECURITY_POLICY);
    expect(BOT_HTML_CONTENT_SECURITY_POLICY).toContain("default-src 'none'");
    expect(BOT_HTML_CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'");
    expect(BOT_HTML_CONTENT_SECURITY_POLICY).not.toMatch(/script-src|unsafe-inline/);
  });
});

describe('CYCLE-G-G10-02 brand social links accept only handles, domains and http(s)', () => {
  const storeErrors = (field: string, value: string) =>
    validateSync(plainToInstance(UpdateStoreProfileDto, { [field]: value })).filter(
      (e) => e.property === field,
    );
  const brandErrors = (field: string, value: string) =>
    validateSync(plainToInstance(UpdateBrandProfileDto, { [field]: value })).filter(
      (e) => e.property === field,
    );

  it.each([
    ['socialInstagram', '@aru.brand'],
    ['socialInstagram', 'aru_brand'],
    ['socialInstagram', 'instagram.com/aru'],
    ['socialTiktok', '@aru'],
    ['socialTiktok', 'https://tiktok.com/@maker'],
    ['socialTiktok', 'https://www.tiktok.com/@maker'],
    ['socialTwitter', 'https://x.com/aru'],
    ['socialWebsite', 'aru.com'],
    ['socialWebsite', 'https://aru.com/shop?ref=1'],
  ])('store setup still accepts %s = %s', (field, value) => {
    expect(storeErrors(field, value)).toHaveLength(0);
  });

  it.each([
    ['socialWebsite', 'javascript:alert(1)'],
    ['socialWebsite', 'JaVaScRiPt:alert(1)'],
    ['socialWebsite', 'data:text/html,<script>alert(1)</script>'],
    ['socialWebsite', 'intent://scan#Intent;scheme=zxing;end'],
    ['socialWebsite', 'https://aru.com/"onmouseover="alert(1)'],
    ['socialInstagram', 'vbscript:msgbox'],
    ['socialFacebook', '<img src=x>'],
    ['socialTwitter', 'aru com'],
    ['socialWebsite', '\u0001javascript:alert(1)'],
    ['socialWebsite', 'https://aru.com/\u0000x'],
  ])('store setup rejects %s = %s', (field, value) => {
    expect(storeErrors(field, value)).not.toHaveLength(0);
  });

  it('requires matching social hosts on both write paths', () => {
    for (const errors of [storeErrors, brandErrors]) {
      expect(errors('socialInstagram', 'https://www.instagram.com/maker')).toHaveLength(0);
      expect(errors('socialInstagram', 'https://example.org/maker')).not.toHaveLength(0);
      expect(errors('socialInstagram', 'http://instagram.com/maker')).not.toHaveLength(0);
      expect(errors('socialTwitter', 'https://x.com/maker')).toHaveLength(0);
    }
  });

  it('restricts TikTok to its official profile hosts and keeps handles canonical', () => {
    expect(storeErrors('socialTiktok', 'https://example.org/@maker')).not.toHaveLength(0);
    expect(storeErrors('socialTiktok', 'http://tiktok.com/@maker')).not.toHaveLength(0);
    expect(parseBrandOutboundLink('tiktok', '@maker')).toEqual({
      href: 'https://tiktok.com/@maker',
      hostname: 'tiktok.com',
    });
  });

  it('brand profile accepts HTTPS and rejects other schemes', () => {
    expect(brandErrors('socialWebsite', 'https://aru.com')).toHaveLength(0);
    expect(brandErrors('socialWebsite', 'aru.com')).toHaveLength(0);
    expect(brandErrors('socialWebsite', 'http://aru.com')).not.toHaveLength(0);
    expect(brandErrors('socialWebsite', 'ftp://aru.com')).not.toHaveLength(0);
    expect(brandErrors('socialWebsite', 'javascript:alert(1)')).not.toHaveLength(0);
  });
});

describe('CYCLE-G-G10-03 emails escape names the brand wrote', () => {
  it('escapes brand and design names in the HTML part only', () => {
    const approved = brandVerificationApprovedEmail('<b>Evil</b> & Co', 'ARU');
    expect(approved.html).toContain('&lt;b&gt;Evil&lt;/b&gt; &amp; Co');
    expect(approved.html).not.toContain('<b>Evil</b>');
    expect(approved.text).toContain('<b>Evil</b> & Co');

    const published = collectionPublishedEmail('<i>B</i>', '<i>D</i>', 'https://weaz.me/d/1', 'ARU');
    expect(published.html).not.toContain('<i>B</i>');
    expect(published.html).not.toContain('<i>D</i>');
  });
});

describe('CYCLE-F-F04-01 bag shows the canonical price checkout charges', () => {
  const service = new BagEligibilityService({} as any, {} as any, {} as any, {} as any);
  const price = (product: Record<string, unknown>) =>
    (service as any).effectiveProductPrice(product) as number;

  it('ignores a zero sale price', () => {
    expect(price({ price: '15000.00', salePrice: '0' })).toBe(15000);
  });

  it('ignores a sale price that is not below the list price', () => {
    expect(price({ price: '15000.00', salePrice: '15000.00' })).toBe(15000);
    expect(price({ price: '15000.00', salePrice: '18000.00' })).toBe(15000);
  });

  it('uses a valid sale inside its window and ignores it outside', () => {
    const past = new Date(Date.now() - 86_400_000);
    const future = new Date(Date.now() + 86_400_000);
    expect(price({ price: '15000.00', salePrice: '12000.50', saleStartAt: past, saleEndAt: future })).toBe(12000.5);
    expect(price({ price: '15000.00', salePrice: '12000.50', saleStartAt: future })).toBe(15000);
    expect(price({ price: '15000.00', salePrice: '12000.50', saleEndAt: past })).toBe(15000);
  });
});
