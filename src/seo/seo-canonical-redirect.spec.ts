import { describe, expect, it } from '@jest/globals';
import { UserType } from '@prisma/client';
import { resolveCanonicalRedirect } from './seo-canonical-redirect';
import { SeoController } from './seo.controller';

const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const BRAND_USER_ID = '22222222-2222-4222-8222-222222222222';

describe('resolveCanonicalRedirect', () => {
  const current = process.env;
  beforeEach(() => { process.env = { ...current, WEB_APP_URL: 'https://aru.example' }; });
  afterEach(() => { process.env = current; });
  it('redirects legacy product IDs to slug URLs', async () => {
    const prisma = {
      product: {
        findFirst: jest.fn().mockResolvedValue({ slug: 'summer-dress', thumbnail: 'https://images.example/dress.webp', images: [] }),
      },
      user: { findUnique: jest.fn() },
    };

    const result = await resolveCanonicalRedirect(prisma as any, `/products/${PRODUCT_ID}`);

    expect(result).toEqual({
      location: `https://aru.example/p/summer-dress`,
      statusCode: 301,
    });
  });

  it.each([' padded-slug ', '..', 'bad/slug', 'bad%slug'])('keeps a legacy UUID when alias cannot resolve exactly (%s)', async (slug) => {
    const prisma = {
      product: { findFirst: jest.fn().mockResolvedValue({ slug, thumbnail: 'https://images.example/dress.webp', images: [] }) },
      user: { findUnique: jest.fn() },
    };
    expect(await resolveCanonicalRedirect(prisma as any, `/products/${PRODUCT_ID}`)).toBeNull();
  });

  it('does not redirect without a currently selectable usable product', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const prisma = { product: { findFirst } };
    expect(await resolveCanonicalRedirect(prisma as any, `/products/${PRODUCT_ID}`)).toBeNull();
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ isActive: true, publicationStatus: 'PUBLISHED', deletedAt: null, archivedAt: null }),
    }));
    findFirst.mockResolvedValue({slug:'blank-cover', thumbnail:' ', images:[]});
    expect(await resolveCanonicalRedirect(prisma as any, `/products/${PRODUCT_ID}`)).toBeNull();
  });

  it('marks both the previously public redirect and withdrawn response non-cacheable', async () => {
    const findFirst = jest.fn().mockResolvedValueOnce({ slug:'summer-dress', thumbnail:'https://images.example/dress.webp', images:[] }).mockResolvedValueOnce(null);
    const controller = new SeoController({} as any, {product:{findFirst}} as any);
    const res: any = { setHeader:jest.fn(), redirect:jest.fn(), status:jest.fn(()=>res), send:jest.fn() };
    await controller.canonicalRedirect(`/products/${PRODUCT_ID}`, res);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control','no-store');
    expect(res.redirect).toHaveBeenCalledWith(301,'https://aru.example/p/summer-dress');
    await controller.canonicalRedirect(`/products/${PRODUCT_ID}`, res);
    expect(res.setHeader).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(204);
  });

  it('redirects brand profile IDs to storefront slugs', async () => {
    const prisma = {
      product: { findFirst: jest.fn() },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          type: UserType.BRAND,
          username: 'acme',
        }),
      },
    };

    const result = await resolveCanonicalRedirect(prisma as any, `/profile/${BRAND_USER_ID}`);

    expect(result).toEqual({
      location: 'https://aru.example/brand/acme',
      statusCode: 301,
    });
  });

  it('ignores non-UUID legacy paths', async () => {
    const prisma = {
      product: { findFirst: jest.fn() },
      user: { findUnique: jest.fn() },
    };

    const result = await resolveCanonicalRedirect(prisma as any, '/products/publish_task_1');

    expect(result).toBeNull();
    expect(prisma.product.findFirst).not.toHaveBeenCalled();
  });
});