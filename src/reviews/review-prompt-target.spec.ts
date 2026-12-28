import { ReviewTargetType } from '@prisma/client';
import { withReviewPromptTarget } from './review-prompt-target';

const prompt = (targetType: ReviewTargetType, extra: Record<string, unknown> = {}) =>
  withReviewPromptTarget({
    id: 'prompt',
    targetType,
    orderItem: null,
    customOrder: null,
    product: null,
    collection: null,
    legacyCollection: null,
    brand: { name: 'Fixture Brand', logo: 'logo.webp' },
    ...extra,
  } as unknown as Parameters<typeof withReviewPromptTarget>[0]);

describe('withReviewPromptTarget', () => {
  it('names a piece as it was when it was bought', () => {
    const result = prompt(ReviewTargetType.PRODUCT, {
      orderItem: { nameAtPurchase: 'Ankara Midi Dress', thumbnailAtPurchase: 'then.webp' },
      product: { name: 'Renamed Dress', thumbnail: 'now.webp' },
    });
    expect(result).toEqual({
      id: 'prompt',
      targetType: ReviewTargetType.PRODUCT,
      targetName: 'Ankara Midi Dress',
      targetImage: 'then.webp',
    });
  });

  it('falls back to the piece itself for an older order', () => {
    expect(
      prompt(ReviewTargetType.PRODUCT, {
        orderItem: { nameAtPurchase: ' ', thumbnailAtPurchase: null },
        product: { name: 'Ankara Midi Dress', thumbnail: null },
      }),
    ).toMatchObject({ targetName: 'Ankara Midi Dress', targetImage: null });
  });

  it('names the collection, the custom piece and the brand', () => {
    expect(prompt(ReviewTargetType.COLLECTION, { collection: { title: 'Harmattan' } }).targetName).toBe('Harmattan');
    expect(
      prompt(ReviewTargetType.DESIGN, {
        customOrder: { sourceTitleSnapshot: 'Ada Eze', sourcePrimaryMediaUrlSnapshot: 'ada.webp' },
      }),
    ).toMatchObject({ targetName: 'Ada Eze', targetImage: 'ada.webp' });
    expect(prompt(ReviewTargetType.BRAND)).toMatchObject({ targetName: 'Fixture Brand', targetImage: 'logo.webp' });
  });

  it('says nothing when the name is gone', () => {
    expect(prompt(ReviewTargetType.COLLECTION).targetName).toBeNull();
  });
});
