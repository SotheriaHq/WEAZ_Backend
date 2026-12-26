import { UserType } from '@prisma/client';

import { eligibleStoreCollectionWhere } from '../market/eligibility/market-eligibility';
import { SeoService } from './seo.service';

describe('SeoService', () => {
  it('describes Market commerce and public Size Charts without widening indexing', async () => {
    const service = new SeoService({} as any, {} as any, {} as any);
    const market = await service.resolvePageMeta('/market');
    expect(market.title).toBe('Market | ARU');
    expect(market.og.title).toBe(market.title);
    expect(market.description).toContain('products and collections');
    expect(market.canonicalUrl).toMatch(/\/market$/);
    const sizes = await service.resolvePageMeta('/size-charts?ignored=private');
    expect(sizes.title).toBe('Size Charts | ARU');
    expect(sizes.og.title).toBe(sizes.title);
    expect(sizes.canonicalUrl).toMatch(/\/size-charts$/);
    expect(sizes.robots).toBe('noindex,nofollow');
    expect(sizes.httpStatus).toBe(200);
    const unknown = await service.resolvePageMeta('/size-charts/unknown');
    expect(unknown.httpStatus).toBe(404);
    expect(unknown.robots).toBe('noindex,nofollow');
  });
  const current = process.env;

  beforeEach(() => {
    process.env = { ...current, APP_ENV: 'production', WEB_APP_URL: 'https://aru.example' };
    delete process.env.SEO_INDEXING_ENABLED;
  });

  afterEach(() => {
    process.env = current;
  });

  it('returns no sitemap inventory and skips catalog lookups when indexing is disabled', async () => {
    process.env.APP_ENV = 'sit';
    process.env.SEO_INDEXING_ENABLED = 'true';
    const findMany = jest.fn();
    const prisma = {
      user: { findMany },
      product: { findMany },
      design: { findMany },
      collection: { findMany },
      storeCollection: { findMany },
    };
    const service = new SeoService(prisma as any, {} as any, {} as any);

    expect(service.buildRobotsTxt()).toBe('User-agent: *\nDisallow: /\n');
    const sitemap = await service.buildSitemapXml();
    expect(sitemap).toContain('<urlset');
    expect(sitemap).toContain('</urlset>');
    expect(sitemap).not.toContain('<loc>');
    expect(findMany).not.toHaveBeenCalled();
  });

  it('applies the same private paths to each permitted crawler group', () => {
    const service = new SeoService({} as any, {} as any, {} as any);
    const robots = service.buildRobotsTxt();
    const groups = robots.trim().split('\n\n').slice(0, 3);

    expect(groups.map((group) => group.split('\n')[0])).toEqual([
      'User-agent: *',
      'User-agent: GPTBot',
      'User-agent: ClaudeBot',
    ]);
    for (const group of groups) {
      expect(group).toContain('\nAllow: /\n');
      expect(group).toContain('\nDisallow: /admin\n');
      expect(group).toContain('\nDisallow: /studio\n');
    }
    expect(robots).toContain('Sitemap: ');
  });

  it('builds the sitemap with a Prisma-safe brand username filter', async () => {
    const prisma = {
      user: {
        findMany: jest.fn().mockResolvedValue([
          {
            username: 'wiez-brand',
            updatedAt: new Date('2026-07-06T10:00:00.000Z'),
          },
        ]),
      },
      product: { findMany: jest.fn().mockResolvedValue([]) },
      design: { findMany: jest.fn().mockResolvedValue([]) },
      collection: { findMany: jest.fn().mockResolvedValue([]) },
      storeCollection: { findMany: jest.fn().mockResolvedValue([{ id: '7bbc0b78-bd45-4450-80df-312571834171', updatedAt: new Date('2026-07-06T10:00:00.000Z') }]) },
    };
    const service = new SeoService(prisma as any, {} as any, {} as any);

    const xml = await service.buildSitemapXml();

    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          type: UserType.BRAND,
          username: { not: '' },
        }),
      }),
    );
    expect(xml).toContain('https://aru.example/brand/wiez-brand');
    expect(prisma.storeCollection.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: eligibleStoreCollectionWhere(expect.any(Date) as Date),
      select: { id: true, updatedAt: true },
    }));
    expect(xml).toContain('https://aru.example/collections/7bbc0b78-bd45-4450-80df-312571834171');
    expect(prisma.collection.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.collection.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ domain: 'DESIGN' }),
    }));
  });
  it('uses public store collection eligibility to resolve the document title while keeping SIT noindex', async () => {
    process.env.APP_ENV = 'sit';
    process.env.SEO_INDEXING_ENABLED = 'true';
    const id = '7bbc0b78-bd45-4450-80df-312571834171';
    const findFirst = jest.fn().mockResolvedValue({ id, title: 'Festival Loom', description: 'Public test collection' });
    const legacy = jest.fn();
    const service = new SeoService({ storeCollection: { findFirst }, collection: { findFirst: legacy } } as any, {} as any, {} as any);
    const meta = await service.resolvePageMeta('/collections/' + id);
    expect(meta.title).toBe('Festival Loom | ARU');
    expect(meta.robots).toBe('noindex,nofollow');
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id, ...eligibleStoreCollectionWhere(expect.any(Date) as Date) },
      select: { id: true, title: true, description: true },
    }));
    expect(legacy).not.toHaveBeenCalled();
  });

  it('keeps missing or ineligible store collections not found and limits fallback to designs', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const legacy = jest.fn().mockResolvedValue(null);
    const service = new SeoService({ storeCollection: { findFirst }, collection: { findFirst: legacy } } as any, {} as any, {} as any);
    const meta = await service.resolvePageMeta('/collections/7bbc0b78-bd45-4450-80df-312571834171');
    expect(meta.title).toBe('Not Found | ARU');
    expect(meta.robots).toBe('noindex,nofollow');
    expect(legacy).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ domain: 'DESIGN', status: 'PUBLISHED', visibility: 'PUBLIC', deletedAt: null }),
    }));
  });
});
