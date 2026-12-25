import { StoreCollectionsController } from './store-collections.controller';

describe('retail-only StoreCollection projection', () => {
  const owner = { user: { id: 'seller' } };
  const service = { getUserCollections: jest.fn(), getCollection: jest.fn() };
  const controller = new StoreCollectionsController(service as any);
  beforeEach(() => jest.clearAllMocks());

  it('treats seller browsing public catalog as a guest and discards owner-only filters', async () => {
    await controller.getUserStoreCollections('seller', undefined, '20', 'private', 'true', 'true', 'public', owner);
    expect(service.getUserCollections).toHaveBeenCalledWith('seller', undefined, expect.objectContaining({
      scope: 'store', visibility: 'public', includeDeleted: false, onlyDeleted: false,
    }));
    await controller.getStoreCollection('collection', owner, 'public');
    expect(service.getCollection).toHaveBeenCalledWith('collection', undefined, 'store');
  });

  it('preserves the Studio owner view and explicit owner filters by default', async () => {
    await controller.getUserStoreCollections('seller', undefined, '20', 'private', 'true', undefined, undefined, owner);
    expect(service.getUserCollections).toHaveBeenCalledWith('seller', 'seller', expect.objectContaining({
      scope: 'store', visibility: 'private', includeDeleted: true, onlyDeleted: false,
    }));
    await controller.getStoreCollection('collection', owner);
    expect(service.getCollection).toHaveBeenCalledWith('collection', 'seller', 'store');
  });
});
