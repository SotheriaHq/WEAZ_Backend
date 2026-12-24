import { BadRequestException } from '@nestjs/common';
import { SavedItemTypeDto } from './dto/create-saved-item.dto';
import { SavedItemsService } from './saved-items.service';

describe('SavedItemsService.checkSavedStatus', () => {
  const userId = '0b276284-a917-4c64-95f4-18a8c3cc0aa0';
  const targetId = 'bc692576-3808-4f74-8f4f-0dcfcadb1784';
  const findUnique = jest.fn();
  const service = new SavedItemsService({ savedItem: { findUnique } } as any);

  beforeEach(() => {
    findUnique.mockReset();
  });

  it('reports a saved item', async () => {
    findUnique.mockResolvedValue({ id: 'row' });
    await expect(
      service.checkSavedStatus(userId, SavedItemTypeDto.PRODUCT, targetId),
    ).resolves.toEqual({ isSaved: true });
  });

  it('reports an unsaved item', async () => {
    findUnique.mockResolvedValue(null);
    await expect(
      service.checkSavedStatus(userId, SavedItemTypeDto.DESIGN, targetId),
    ).resolves.toEqual({ isSaved: false });
  });

  it.each(['CATEGORY', 'BRAND', '', undefined])(
    'refuses the unsavable type %s without reaching the database',
    async (targetType) => {
      await expect(
        service.checkSavedStatus(userId, targetType as any, targetId),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(findUnique).not.toHaveBeenCalled();
    },
  );

  it.each(['not-a-uuid', '', undefined])(
    'refuses the malformed id %s without reaching the database',
    async (badId) => {
      await expect(
        service.checkSavedStatus(
          userId,
          SavedItemTypeDto.PRODUCT,
          badId as any,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(findUnique).not.toHaveBeenCalled();
    },
  );
});

describe('SavedItemsService public author identity', () => {
  it('uses the actual product brand and redacts the owner profile identity', async () => {
    const service = new SavedItemsService({
      savedItem: { findMany: jest.fn().mockResolvedValue([{ id: 'saved', targetId: 'product', targetType: 'PRODUCT' }]) },
      product: { findMany: jest.fn().mockResolvedValue([{
        id: 'product', name: 'Kaftan', price: 100, images: [],
        brand: {
          id: 'actual-brand', name: 'Public Atelier', logo: 'public-logo',
          owner: {
            id: 'user', type: 'BRAND', username: 'private-handle',
            brand: { name: 'Different brand' },
            userProfile: { firstName: 'Private', lastName: 'Person', showUsername: false },
          },
        },
      }]) },
    } as any);

    const [saved] = await service.getUserSavedItems('shopper');
    expect(saved.brand).toMatchObject({
      id: 'user', isBrand: true, brandFullName: 'Public Atelier', profileImage: 'public-logo',
      username: '', firstName: '', lastName: '',
    });
  });

  it('preserves the display name for an ordinary non-brand collection author', async () => {
    const service = new SavedItemsService({
      savedItem: { findMany: jest.fn().mockResolvedValue([{ id: 'saved', targetId: 'collection', targetType: 'COLLECTION' }]) },
      collection: { findMany: jest.fn().mockResolvedValue([{
        id: 'collection', title: 'Public collection', medias: [],
        owner: { id: 'user', type: 'REGULAR', username: 'shopper', brand: null,
          userProfile: { firstName: 'Public', lastName: 'Author', showUsername: true } },
      }]) },
    } as any);

    const [saved] = await service.getUserSavedItems('shopper');
    expect(saved.brand).toMatchObject({ isBrand: false, username: 'shopper', firstName: 'Public', lastName: 'Author' });
  });
});
