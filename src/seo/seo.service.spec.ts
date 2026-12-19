import { UserType } from '@prisma/client';

import { SeoService } from './seo.service';

describe('SeoService', () => {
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
  });
});
