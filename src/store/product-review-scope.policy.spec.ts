import {
  productSavePublishDecision,
  publishedProductUpdateNeedsReview,
} from './product-review-scope.policy';

const product = {
  name: 'Navy Kaftan',
  description: 'Navy kaftan with silver trim',
  materials: 'Cotton',
  careInstructions: null,
  tags: ['traditional-wear', 'tailored-fit'],
  images: ['https://cdn/a.jpg', 'https://cdn/b.jpg'],
  thumbnail: 'https://cdn/a.jpg',
  categoryId: 'cat-1',
  categoryTypeId: 'type-1',
  gender: 'MENSWEAR',
  variants: [
    { color: 'Navy Silver', size: 'XS' },
    { color: 'Navy Silver', size: 'S' },
  ],
};

describe('publishedProductUpdateNeedsReview', () => {
  it('keeps a stock-only save live even when the full form is resent', () => {
    expect(
      publishedProductUpdateNeedsReview({
        product,
        dto: {
          name: 'Navy Kaftan',
          description: 'Navy kaftan with silver trim',
          materials: 'Cotton',
          tags: ['Tailored-Fit', 'traditional-wear'],
          categoryId: 'cat-1',
          categoryTypeId: 'type-1',
          gender: 'MENSWEAR',
          variants: [
            { color: 'Navy Silver', size: 'S' },
            { color: 'Navy Silver', size: 'XS' },
          ],
        },
        nextMediaUrls: ['https://cdn/a.jpg', 'https://cdn/b.jpg'],
      }),
    ).toBe(false);
  });

  it.each([
    ['title', { name: 'New title' }],
    ['description', { description: 'Different words' }],
    ['tags', { tags: ['traditional-wear', 'new-tag'] }],
    ['category', { categoryId: 'cat-2' }],
    ['a new variant label', { variants: [{ color: 'Red', size: 'XS' }] }],
    ['colour images', { colorImages: { Red: 'https://cdn/c.jpg' } }],
  ])('sends a change to %s back to review', (_label, dto) => {
    expect(
      publishedProductUpdateNeedsReview({
        product,
        dto: dto as any,
        nextMediaUrls: null,
      }),
    ).toBe(true);
  });

  it('sends changed or reordered media back to review', () => {
    expect(
      publishedProductUpdateNeedsReview({
        product,
        dto: {},
        nextMediaUrls: ['https://cdn/b.jpg', 'https://cdn/a.jpg'],
      }),
    ).toBe(true);
  });

  it('compares filter values with the current ones and fails safe without them', () => {
    expect(
      publishedProductUpdateNeedsReview({
        product,
        dto: { filterValueIds: ['f1', 'f2'] },
        nextMediaUrls: null,
        currentFilterValueIds: ['f2', 'f1'],
      }),
    ).toBe(false);
    expect(
      publishedProductUpdateNeedsReview({
        product,
        dto: { filterValueIds: ['f1'] },
        nextMediaUrls: null,
      }),
    ).toBe(true);
  });
});

describe('productSavePublishDecision', () => {
  const decide = (
    wasPublished: boolean,
    isActive: boolean | undefined,
    contentNeedsReview: boolean,
  ) =>
    productSavePublishDecision({ wasPublished, isActive, contentNeedsReview })
      .wantsPublish;

  it('sends a content edit of a live product to review with or without isActive', () => {
    expect(decide(true, true, true)).toBe(true);
    expect(decide(true, undefined, true)).toBe(true);
  });

  it('keeps a live product live for a stock or price save', () => {
    expect(decide(true, true, false)).toBe(false);
    expect(decide(true, undefined, false)).toBe(false);
  });

  it('publishes a draft only when asked, and never on unpublish', () => {
    expect(decide(false, true, false)).toBe(true);
    expect(decide(false, undefined, false)).toBe(false);
    expect(decide(true, false, true)).toBe(false);
  });
});
