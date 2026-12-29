import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { CollectionStatus, CollectionVisibility } from '@prisma/client';
import { CollectionsService } from './collections.service';

describe('CollectionsService brand catalog access', () => {
  const createService = (
    prisma: any,
    brandAccessService?: any,
    categoriesService?: any,
  ) =>
    new CollectionsService(
      prisma,
      {} as any,
      {} as any,
      {
        getPublicDisplayUrl: (file: any) => file?.s3Url ?? null,
        getBatchPublicSignedUrls: jest.fn().mockResolvedValue(new Map()),
        getBatchAuthorizedDisplayUrls: jest.fn().mockResolvedValue(new Map()),
      } as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      categoriesService,
      undefined,
      undefined,
      undefined,
      brandAccessService,
    );

  it('projects only authoritative brand identity in consumer views', async () => {
    const service = createService({}) as any;
    const account = {
      id: 'owner_1',
      type: 'BRAND',
      username: 'private-handle',
      userProfile: {
        firstName: 'Personal',
        lastName: 'Alias',
        showUsername: false,
        profileImage: 'https://images.example.test/personal.png',
        profileImageFile: { id: 'personal-file' },
      },
      brand: { id: 'brand_1', name: 'Public Atelier' },
    };

    expect(service.mapPublicCollectionOwner(account)).toMatchObject({
      brandFullName: 'Public Atelier',
      firstName: '',
      lastName: '',
      username: null,
      profileImage: null,
      profileImageId: null,
      profileImageFile: null,
    });
    await expect(service.buildFeedBrandAvatar(account)).resolves.toBeNull();
    expect(service.mapCollectionOwner(account)).toMatchObject({
      firstName: 'Personal',
      lastName: 'Alias',
      username: 'private-handle',
    });
    expect(service.mapPublicCollectionOwner({ ...account, type: 'USER', brand: null }))
      .toMatchObject({ firstName: 'Personal', lastName: 'Alias' });
    expect(service.mapPublicCollectionOwner({
      ...account,
      brand: { ...account.brand, logo: 'https://images.example.test/logo.png' },
      userProfile: { ...account.userProfile, showUsername: true },
    })).toMatchObject({
      username: 'private-handle',
      profileImage: 'https://images.example.test/logo.png',
      profileImageFile: null,
    });
  });

  it('projects one batched authorized brand logo into nested and legacy Runway fields without raw or private fallback', async () => {
    const service = createService({}) as any;
    const privateOwner = { id: 'owner_1', type: 'BRAND', username: 'hidden',
      userProfile: { showUsername: false, profileImage: 'https://fixture.invalid/private-profile',
        profileImageFile: { id: 'private-file', s3Url: 'https://fixture.invalid/private-profile' } },
      brand: { id: 'brand_1', name: 'Public Atelier', logo: 'https://fixture.invalid/raw-logo' } };
    const readLogos = jest.fn().mockResolvedValue(new Map([['brand_1', {
      fileId: 'canonical-logo-id', displayUrl: 'https://fixture.invalid/authorized-logo', width: 400, height: 400,
    }]]));
    service.uploadService.getBatchPublicBrandLogoAssets = readLogos;
    const media = { id: 'media_1', fileUploadId: 'cover-id', mediaType: 'IMAGE', file: {
      id: 'cover-id', s3Url: 'https://fixture.invalid/design', processingStatus: 'READY', originalDeletedAt: null,
    } };
    const row = { id: 'design_1', owner: privateOwner, title: 'Fixture', medias: [media], createdAt: new Date(),
      updatedAt: new Date(), tags: [], coverMediaId: media.id, _count: {} };
    const result = await service.buildMarketFeedItems([row, { ...row, id: 'design_2' }]);
    expect(readLogos).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(2);
    for (const item of result) expect(item).toMatchObject({
      brand: { avatar: { id: 'canonical-logo-id', fileId: 'canonical-logo-id', status: 'READY',
        displayUrl: 'https://fixture.invalid/authorized-logo' } },
      brandLogo: 'https://fixture.invalid/authorized-logo', brandLogoFileId: 'canonical-logo-id',
    });
    expect(JSON.stringify(result)).not.toContain('raw-logo');
    expect(JSON.stringify(result)).not.toContain('private-profile');
    readLogos.mockResolvedValue(new Map());
    const missing = await service.buildMarketFeedItems([row]);
    expect(missing[0]).toMatchObject({ brand: { avatar: null }, brandLogo: null, brandLogoFileId: null });
    expect(JSON.stringify(missing)).not.toContain('raw-logo');
    expect(JSON.stringify(missing)).not.toContain('private-profile');
  });

  it('parses quoted bulk CSV fields and trims surrounding whitespace', () => {
    const rows = (createService({}) as any).parseBulkCsv({
      buffer: Buffer.from(' name ,description\n"Aso, blue", soft cotton \n\n'),
    });
    expect(rows).toEqual([{ name: 'Aso, blue', description: 'soft cotton' }]);
  });

  it('does not let a CSV prototype header change the row prototype', () => {
    const rows = (createService({}) as any).parseBulkCsv({
      buffer: Buffer.from('__proto__,name\nmalicious,Aso\n'),
    });
    expect(rows[0].name).toBe('Aso');
    expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype);
    expect(({} as any).malicious).toBeUndefined();
  });

  it('allows an active catalog manager to update a store collection', async () => {
    const prisma = {
      storeCollection: {
        findUnique: jest.fn().mockResolvedValue({
          ownerId: 'owner_1',
          deletedAt: null,
        }),
      },
    };
    const brandAccessService = {
      resolveBrandIdFromBrandOrOwnerId: jest.fn().mockResolvedValue('brand_1'),
      assertCanManageCatalog: jest.fn().mockResolvedValue(undefined),
    };
    const service = createService(prisma, brandAccessService);

    await expect(
      (service as any).assertOwner(
        'collection_1',
        'catalog_manager_1',
        'STORE',
      ),
    ).resolves.toEqual({
      ownerId: 'owner_1',
      deletedAt: null,
      domain: 'STORE',
    });
    expect(brandAccessService.assertCanManageCatalog).toHaveBeenCalledWith(
      'catalog_manager_1',
      'brand_1',
      'catalog.write',
    );
  });

  it('resolves collection creation to the brand owner for an active catalog manager', async () => {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'catalog_manager_1',
          type: 'REGULAR',
          isEmailVerified: true,
        }),
      },
      brand: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'brand_1',
          ownerId: 'owner_1',
        }),
      },
    };
    const brandAccessService = {
      getPrimaryBrandContext: jest.fn().mockResolvedValue({
        activeBrandId: 'brand_1',
        memberships: [],
      }),
      assertCanManageCatalog: jest.fn().mockResolvedValue(undefined),
    };
    const service = createService(prisma, brandAccessService);

    await expect(
      (service as any).resolveCatalogOwnerContext('catalog_manager_1'),
    ).resolves.toEqual({
      actorUserId: 'catalog_manager_1',
      ownerId: 'owner_1',
      brandId: 'brand_1',
    });
    expect(brandAccessService.assertCanManageCatalog).toHaveBeenCalledWith(
      'catalog_manager_1',
      'brand_1',
      'catalog.write',
    );
  });

  it('requires catalog.delete to delete a store collection', async () => {
    const prisma = {
      storeCollection: {
        findUnique: jest.fn().mockResolvedValue({
          ownerId: 'owner_1',
          deletedAt: null,
          status: 'DRAFT',
          visibility: 'PUBLIC',
          tags: [],
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      storeCollectionProduct: {
        findMany: jest.fn().mockResolvedValueOnce([{ productId: '22222222-2222-4222-8222-222222222222' }]).mockResolvedValue([]),
        updateMany: jest.fn(),
      },
      cartItem: {
        deleteMany: jest.fn(),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn(async (run: (tx: unknown) => unknown) =>
        run(prisma),
      ),
    };
    const brandAccessService = {
      resolveBrandIdFromBrandOrOwnerId: jest.fn().mockResolvedValue('brand_1'),
      assertCanManageCatalog: jest.fn().mockResolvedValue(undefined),
    };
    const service = createService(prisma, brandAccessService);

    await expect(
      service.deleteCollection(
        '11111111-1111-4111-8111-111111111111',
        'catalog_manager_1',
        'store',
      ),
    ).resolves.toEqual(expect.objectContaining({ success: true }));
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.cartItem.deleteMany).not.toHaveBeenCalled();
    expect(prisma.storeCollection.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ deletedAt: expect.any(Date) }),
    }));
    const deletedAt = new Date('2026-12-21T11:00:00Z');
    const deleteExpiresAt = new Date('2026-12-22T11:00:00Z');
    prisma.storeCollection.findUnique.mockResolvedValue({
      ownerId: 'owner_1', status: 'DRAFT', visibility: 'PUBLIC', tags: [], deletedAt, deleteExpiresAt,
    });
    await expect(service.deleteCollection('11111111-1111-4111-8111-111111111111', 'catalog_manager_1', 'store'))
      .resolves.toEqual({ success: true, deletedAt: deletedAt.toISOString(), restoreBy: deleteExpiresAt.toISOString() });
    expect(prisma.storeCollection.update).toHaveBeenCalledTimes(1);
    expect(prisma.cartItem.deleteMany).not.toHaveBeenCalled();
    expect(brandAccessService.assertCanManageCatalog).toHaveBeenCalledWith(
      'catalog_manager_1',
      'brand_1',
      'catalog.delete',
    );
  });

  it('keeps legacy ownerId collection routes working for the owner user', async () => {
    const prisma = {
      storeCollection: {
        findUnique: jest.fn().mockResolvedValue({
          ownerId: 'owner_1',
          deletedAt: null,
        }),
      },
    };
    const service = createService(prisma);

    await expect(
      (service as any).assertOwner('collection_1', 'owner_1', 'STORE'),
    ).resolves.toEqual({
      ownerId: 'owner_1',
      deletedAt: null,
      domain: 'STORE',
    });
  });

  it('rejects a regular user for another brand collection', async () => {
    const prisma = {
      storeCollection: {
        findUnique: jest.fn().mockResolvedValue({
          ownerId: 'owner_1',
          deletedAt: null,
        }),
      },
    };
    const service = createService(prisma);

    await expect(
      (service as any).assertOwner('collection_1', 'regular_1', 'STORE'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('includes owner-visible review statuses in the brand content list', async () => {
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'owner_1' }) },
      collection: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      collectionReaction: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const service = createService(prisma);

    await service.getUserCollections('owner_1', 'owner_1', {
      visibility: 'all',
      scope: 'design',
    });

    expect(prisma.collection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          ownerId: 'owner_1',
          domain: 'DESIGN',
          deletedAt: null,
          status: {
            in: [
              CollectionStatus.PUBLISHED,
              CollectionStatus.IN_REVIEW,
              CollectionStatus.CHANGES_REQUESTED,
              CollectionStatus.REJECTED,
              CollectionStatus.FAILED,
            ],
          },
        }),
      }),
    );
  });

  it('keeps visitor brand content reads published-only', async () => {
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'owner_1' }) },
      collection: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const service = createService(prisma);

    await service.getUserCollections('owner_1', 'viewer_1', {
      visibility: 'all',
      scope: 'design',
    });

    expect(prisma.collection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          ownerId: 'owner_1',
          domain: 'DESIGN',
          deletedAt: null,
          status: 'PUBLISHED',
        }),
      }),
    );
  });

  it.each(['public', 'private', 'all', 'invalid', undefined])(
    'uses only public published design collections for an anonymous %s request',
    async (visibility) => {
      const prisma = {
        user: { findUnique: jest.fn().mockResolvedValue({ id: 'owner_1' }) },
        collection: { findMany: jest.fn().mockResolvedValue([]) },
        collectionReaction: { findMany: jest.fn().mockResolvedValue([]) },
      };
      const service = createService(prisma);
      await service.getUserCollections('owner_1', undefined, {
        visibility: visibility as 'public' | 'private' | 'all' | undefined,
        scope: 'design',
      });
      const where = prisma.collection.findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({
        ownerId: 'owner_1',
        status: CollectionStatus.PUBLISHED,
        visibility: CollectionVisibility.PUBLIC,
        deletedAt: null,
      });
      expect(where).not.toHaveProperty('accesses');
      expect(where).not.toHaveProperty('OR');
    },
  );

  it.each(['private', 'all'] as const)(
    'requires the exact signed-in viewer approval for %s collections',
    async (visibility) => {
      const previous = process.env.FEATURE_PRIVATE_COLLECTIONS;
      process.env.FEATURE_PRIVATE_COLLECTIONS = 'true';
      try {
        const prisma = {
          user: { findUnique: jest.fn().mockResolvedValue({ id: 'owner_1' }) },
          collection: { findMany: jest.fn().mockResolvedValue([]) },
          collectionReaction: { findMany: jest.fn().mockResolvedValue([]) },
        };
        const service = createService(prisma);
        await service.getUserCollections('owner_1', 'viewer_1', {
          visibility,
          scope: 'design',
        });
        const where = prisma.collection.findMany.mock.calls[0][0].where;
        expect(where).toMatchObject({
          ownerId: 'owner_1',
          status: CollectionStatus.PUBLISHED,
          deletedAt: null,
        });
        const privateClause = {
          visibility: CollectionVisibility.PRIVATE,
          accesses: { some: { viewerId: 'viewer_1', state: 'APPROVED' } },
        };
        if (visibility === 'private') {
          expect(where).toMatchObject(privateClause);
        } else {
          expect(where.OR).toEqual([
            { visibility: CollectionVisibility.PUBLIC },
            privateClause,
          ]);
        }
      } finally {
        if (previous === undefined) {
          delete process.env.FEATURE_PRIVATE_COLLECTIONS;
        } else {
          process.env.FEATURE_PRIVATE_COLLECTIONS = previous;
        }
      }
    },
  );

  it('treats an invalid non-owner visibility as public only', async () => {
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'owner_1' }) },
      collection: { findMany: jest.fn().mockResolvedValue([]) },
      collectionReaction: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = createService(prisma);
    await service.getUserCollections('owner_1', 'viewer_1', {
      visibility: 'invalid' as 'public',
      scope: 'design',
    });
    expect(prisma.collection.findMany.mock.calls[0][0].where).toMatchObject({
      status: CollectionStatus.PUBLISHED,
      visibility: CollectionVisibility.PUBLIC,
    });
  });

  it('preserves the owner private collection filter and review statuses', async () => {
    const previous = process.env.FEATURE_PRIVATE_COLLECTIONS;
    process.env.FEATURE_PRIVATE_COLLECTIONS = 'true';
    try {
      const prisma = {
        user: { findUnique: jest.fn().mockResolvedValue({ id: 'owner_1' }) },
        collection: { findMany: jest.fn().mockResolvedValue([]) },
        collectionReaction: { findMany: jest.fn().mockResolvedValue([]) },
      };
      const service = createService(prisma);
      await service.getUserCollections('owner_1', 'owner_1', {
        visibility: 'private',
        scope: 'design',
      });
      const where = prisma.collection.findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({
        ownerId: 'owner_1',
        visibility: CollectionVisibility.PRIVATE,
        status: {
          in: expect.arrayContaining([
            CollectionStatus.PUBLISHED,
            CollectionStatus.IN_REVIEW,
            CollectionStatus.CHANGES_REQUESTED,
          ]),
        },
      });
      expect(where).not.toHaveProperty('accesses');
    } finally {
      if (previous === undefined) {
        delete process.env.FEATURE_PRIVATE_COLLECTIONS;
      } else {
        process.env.FEATURE_PRIVATE_COLLECTIONS = previous;
      }
    }
  });

  describe('taxonomy metadata validation', () => {
    const categoryId = '11111111-1111-4111-8111-111111111111';
    const otherCategoryId = '22222222-2222-4222-8222-222222222222';
    const categoryTypeId = '33333333-3333-4333-8333-333333333333';

    it('rejects a garment type that does not belong to the selected category', async () => {
      const prisma = {
        collectionCategoryType: {
          findUnique: jest.fn().mockResolvedValue({
            id: categoryTypeId,
            categoryId: otherCategoryId,
            isActive: true,
          }),
        },
      };
      const service = createService(prisma);

      await expect(
        (service as any).assertCategoryTypeMatchesCategory(
          categoryId,
          categoryTypeId,
        ),
      ).rejects.toThrow('Sub-category does not belong to selected category');
    });

    it('allows draft helpers to remain flexible but rejects publish without structured filters', async () => {
      const prisma = {
        entityFilter: {
          findMany: jest.fn().mockResolvedValue([]),
        },
      };
      const categoriesService = {
        validateEntityFilterValues: jest.fn().mockResolvedValue([]),
      };
      const service = createService(prisma, undefined, categoriesService);

      await expect(
        (service as any).assertStructuredFiltersForPublish(
          'COLLECTION',
          'collection-1',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('accepts complete structured filters for publish validation', async () => {
      const prisma = {};
      const categoriesService = {
        validateEntityFilterValues: jest
          .fn()
          .mockResolvedValue(['filter-style']),
      };
      const service = createService(prisma, undefined, categoriesService);

      await expect(
        (service as any).assertStructuredFiltersForPublish(
          'COLLECTION',
          'collection-1',
          ['filter-style'],
        ),
      ).resolves.toEqual(['filter-style']);
      expect(categoriesService.validateEntityFilterValues).toHaveBeenCalledWith(
        'COLLECTION',
        ['filter-style'],
      );
    });
  });

  describe('market feed DTO', () => {
    const readyFile = {
      id: 'file_1',
      s3Url: 'https://cdn.wiez.test/file-1.jpg',
      fileType: 'POST_IMAGE',
      mimeType: 'image/jpeg',
      processingStatus: 'READY',
      originalDeletedAt: null,
      width: 1200,
      height: 1600,
      variants: [
        {
          variantKind: 'CARD',
          format: 'WEBP',
          s3Url: 'https://cdn.wiez.test/file-1-card.webp',
        },
        {
          variantKind: 'THUMB',
          format: 'WEBP',
          s3Url: 'https://cdn.wiez.test/file-1-thumb.webp',
        },
      ],
    };

    const createCollection = (overrides: Record<string, any> = {}) => ({
      id: 'collection_1',
      title: 'Aso oke jacket',
      description: 'Editorial look',
      coverMediaId: 'media_1',
      minPrice: null,
      maxPrice: null,
      saleMinPrice: null,
      saleMaxPrice: null,
      saleStartAt: null,
      saleEndAt: null,
      sizingMode: 'NONE',
      customMeasurementKeys: [],
      customOrderEnabled: true,
      tags: ['aso-oke'],
      commentsCount: 2,
      collectionCollabsCount: 1,
      createdAt: new Date('2026-05-08T10:00:00.000Z'),
      updatedAt: new Date('2026-05-08T11:00:00.000Z'),
      owner: {
        id: 'owner_1',
        username: 'brandhandle',
        type: 'BRAND',
        userProfile: {
          firstName: 'Ada',
          lastName: 'Brand',
          profileImage: null,
          profileImageId: null,
          profileImageFile: null,
        },
        brand: { id: 'brand_1', name: 'Ada Atelier', logo: null },
      },
      medias: [
        {
          id: 'media_1',
          fileUploadId: 'file_1',
          mediaType: 'POST_IMAGE',
          orderIndex: 0,
          threadsCount: 4,
          commentsCount: 3,
          file: readyFile,
        },
      ],
      _count: { reactions: 5, comments: 2, collectionCollabs: 1 },
      ...overrides,
    });

    it('returns strict DTO media without signed URLs', async () => {
      const prisma = {
        collection: {
          findMany: jest.fn().mockResolvedValue([createCollection()]),
        },
      };
      const uploadService = {
        getBatchPublicSignedUrls: jest.fn(),
        getPublicDisplayUrl: jest.fn((file: any) => file?.s3Url ?? null),
      };
      const service = new CollectionsService(
        prisma as any,
        {} as any,
        {} as any,
        uploadService as any,
        {} as any,
      );

      const result = await service.getMarketFeed({ countsPolicy: 'combined' });

      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toEqual(
        expect.objectContaining({
          id: 'media_1',
          collectionId: 'collection_1',
          designId: 'collection_1',
          legacyCollectionId: 'collection_1',
          entityType: 'DESIGN',
          sourceType: 'DESIGN',
          primaryMedia: expect.objectContaining({
            id: 'media_1',
            fileId: 'file_1',
            status: 'READY',
            displayUrl: 'https://cdn.wiez.test/file-1-card.webp',
            thumbnailUrl: 'https://cdn.wiez.test/file-1-thumb.webp',
            aspectRatio: 0.75,
          }),
          mediaUrl: 'https://cdn.wiez.test/file-1-card.webp',
          stats: expect.objectContaining({
            likes: 5,
            comments: 5,
            threads: 4,
          }),
        }),
      );
      expect(uploadService.getBatchPublicSignedUrls).not.toHaveBeenCalled();
    });

    it('drops media that is not READY', async () => {
      const prisma = {
        collection: {
          findMany: jest.fn().mockResolvedValue([
            createCollection({
              medias: [
                {
                  id: 'media_1',
                  fileUploadId: 'file_1',
                  mediaType: 'POST_IMAGE',
                  orderIndex: 0,
                  threadsCount: 0,
                  commentsCount: 0,
                  file: { ...readyFile, processingStatus: 'PENDING' },
                },
              ],
            }),
          ]),
        },
      };
      const service = createService(prisma);

      const result = await service.getMarketFeed();

      expect(result.items).toEqual([]);
      expect(prisma.collection.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: 'PUBLISHED',
            visibility: 'PUBLIC',
            deletedAt: null,
            medias: expect.any(Object),
          }),
        }),
      );
    });

    it('keeps unknown dimensions nullable instead of reporting a square aspect', async () => {
      const prisma = {
        collection: {
          findMany: jest.fn().mockResolvedValue([
            createCollection({
              medias: [
                {
                  id: 'media_1',
                  fileUploadId: 'file_1',
                  mediaType: 'POST_IMAGE',
                  orderIndex: 0,
                  threadsCount: 0,
                  commentsCount: 0,
                  file: { ...readyFile, width: null, height: null },
                },
              ],
            }),
          ]),
        },
      };
      const service = createService(prisma);

      const result = await service.getMarketFeed();

      expect(result.items[0].primaryMedia).toEqual(
        expect.objectContaining({
          width: null,
          height: null,
          aspectRatio: null,
        }),
      );
    });

    it('drops media with empty display URL', async () => {
      const prisma = {
        collection: {
          findMany: jest.fn().mockResolvedValue([
            createCollection({
              medias: [
                {
                  id: 'media_1',
                  fileUploadId: 'file_1',
                  mediaType: 'POST_IMAGE',
                  orderIndex: 0,
                  threadsCount: 0,
                  commentsCount: 0,
                  file: { ...readyFile, s3Url: '', variants: [] },
                },
              ],
            }),
          ]),
        },
      };
      const service = createService(prisma);

      const result = await service.getMarketFeed();

      expect(result.items).toEqual([]);
    });

    it('queries only public published non-deleted design collections', async () => {
      const prisma = {
        collection: {
          findMany: jest.fn().mockResolvedValue([]),
        },
      };
      const service = createService(prisma);

      await service.getMarketFeed();

      expect(prisma.collection.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            domain: 'DESIGN',
            status: 'PUBLISHED',
            visibility: 'PUBLIC',
            deletedAt: null,
          }),
        }),
      );
    });

    it('keeps one feed item per collection even when a collection has duplicate media rows', async () => {
      const prisma = {
        collection: {
          findMany: jest.fn().mockResolvedValue([
            createCollection({
              medias: [
                {
                  id: 'media_1',
                  fileUploadId: 'file_1',
                  mediaType: 'POST_IMAGE',
                  orderIndex: 0,
                  threadsCount: 4,
                  commentsCount: 3,
                  file: readyFile,
                },
                {
                  id: 'media_2',
                  fileUploadId: 'file_1',
                  mediaType: 'POST_IMAGE',
                  orderIndex: 1,
                  threadsCount: 0,
                  commentsCount: 0,
                  file: readyFile,
                },
              ],
            }),
          ]),
        },
      };
      const service = createService(prisma);

      const result = await service.getMarketFeed();

      expect(result.items).toHaveLength(1);
      expect(result.items[0].mediaItems).toHaveLength(2);
      expect(result.items[0]).not.toHaveProperty('s3Key');
      expect(result.items[0].primaryMedia).not.toHaveProperty('s3Key');
    });

    it('uses stable cursor ordering', async () => {
      const prisma = {
        collection: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              createCollection(),
              createCollection({ id: 'collection_2' }),
            ]),
        },
      };
      const service = createService(prisma);

      const result = await service.getMarketFeed({
        cursor: 'ec9b80d6-8d93-4abb-b8cc-aa17e731f588',
        limit: 1,
      });

      expect(prisma.collection.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          cursor: { id: 'ec9b80d6-8d93-4abb-b8cc-aa17e731f588' },
          skip: 1,
          orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        }),
      );
      expect(result.hasNextPage).toBe(true);
      expect(result.nextCursor).toBe('collection_1');
    });

    describe('runway pinned search feed', () => {
      const buildPrisma = (rows: any[], anchorRow: any = null) => ({
        collection: {
          findFirst: jest.fn().mockResolvedValue(anchorRow),
          findMany: jest.fn().mockResolvedValue(rows),
        },
      });

      it('requires a non-empty query and returns a clean EMPTY_QUERY state', async () => {
        const prisma = buildPrisma([]);
        const service = createService(prisma);

        const result = await service.getRunwayPinnedFeed({ query: '   ' });

        expect(result.feedMode).toBe('searchPinned');
        expect(result.items).toEqual([]);
        expect(result.hasMore).toBe(false);
        expect(result.exhaustedReason).toBe('EMPTY_QUERY');
        expect(prisma.collection.findMany).not.toHaveBeenCalled();
      });

      it('returns only public published non-deleted design content with ready media', async () => {
        const prisma = buildPrisma([createCollection({ id: 'm_col' })]);
        const service = createService(prisma);

        const result = await service.getRunwayPinnedFeed({
          query: 'aso oke',
          limit: 10,
        });

        expect(result.items).toHaveLength(1);
        expect(result.items[0].collectionId).toBe('m_col');
        expect(result.hasMore).toBe(false);
        expect(result.exhaustedReason).toBe('NO_MORE_MATCHES');
        expect(prisma.collection.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              AND: expect.arrayContaining([
                expect.objectContaining({
                  domain: 'DESIGN',
                  status: 'PUBLISHED',
                  visibility: 'PUBLIC',
                  deletedAt: null,
                }),
              ]),
            }),
            orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
          }),
        );
      });

      it('places a visible anchor first and excludes it from the matched query', async () => {
        const anchorRow = createCollection({ id: 'anchor_col' });
        const prisma = buildPrisma(
          [createCollection({ id: 'm_col' })],
          anchorRow,
        );
        const service = createService(prisma);
        const anchorId = '11111111-1111-4111-8111-111111111111';

        const result = await service.getRunwayPinnedFeed({
          query: 'aso oke',
          anchorDesignId: anchorId,
          limit: 10,
        });

        expect(result.anchorIncluded).toBe(true);
        expect(result.items[0].collectionId).toBe('anchor_col');
        expect(result.items[1].collectionId).toBe('m_col');
        const matchedWhere = prisma.collection.findMany.mock.calls[0][0].where;
        expect(matchedWhere.AND).toEqual(
          expect.arrayContaining([{ id: { not: anchorId } }]),
        );
      });

      it('keeps the same approved compound-tag matches when searching from either visible anchor', async () => {
        const freed = createCollection({ id: '11111111-1111-4111-8111-111111111111', title: 'Adire robe', tags: [] });
        const average = createCollection({ id: '22222222-2222-4222-8222-222222222222', title: 'Adire tailoring', tags: [] });
        const tots = createCollection({ id: '33333333-3333-4333-8333-333333333333', title: 'Weekend dress', description: 'Editorial', tags: ['adire-global'] });
        const banned = createCollection({ id: '44444444-4444-4444-8444-444444444444', title: 'Banned tag garment', description: 'Editorial', tags: ['adire-banned'] });
        const unrelated = createCollection({ id: '55555555-5555-4555-8555-555555555555', title: 'Unrelated', description: 'Editorial', tags: ['madire-global'] });
        const rows = [freed, average, tots, banned, unrelated];
        const tagRows = [
          { normalizedName: 'adire-global', status: 'APPROVED', isBanned: false, aliasOfTagId: null },
          { normalizedName: 'madire-global', status: 'APPROVED', isBanned: false, aliasOfTagId: null },
          { normalizedName: 'adire-banned', status: 'APPROVED', isBanned: true, aliasOfTagId: null },
          { normalizedName: 'adire-pending', status: 'PENDING', isBanned: false, aliasOfTagId: null },
          { normalizedName: 'adire-alias', status: 'APPROVED', isBanned: false, aliasOfTagId: 'alias' },
        ];
        const prisma = {
          collection: {
            findFirst: jest.fn(async ({ where }: any) => rows.find(row => row.id === where.AND[1].id) ?? null),
            findMany: jest.fn(async ({ where }: any) => {
              const match = where.AND.find((clause: any) => clause.OR?.some((item: any) => item.title));
              const tags = match.OR.find((clause: any) => clause.tags)?.tags.hasSome ?? [];
              const excluded = where.AND.find((clause: any) => clause.id?.not)?.id.not;
              return rows.filter(row => row.id !== excluded && (row.title.toLowerCase().includes('adire') || row.tags.some((tag: string) => tags.includes(tag))));
            }),
          },
          tag: { findMany: jest.fn(async ({ where }: any) => tagRows.filter(tag =>
            tag.status === where.status && tag.isBanned === where.isBanned && tag.aliasOfTagId === where.aliasOfTagId &&
            (where.normalizedName?.in?.includes(tag.normalizedName) || where.OR?.some((part: any) =>
              part.normalizedName.in?.includes(tag.normalizedName) || (part.normalizedName.contains && tag.normalizedName.includes(part.normalizedName.contains))
            ))).map(tag => ({ normalizedName: tag.normalizedName }))) },
        };
        const service = createService(prisma);
        const fromFreed = await service.getRunwayPinnedFeed({ query: 'Adire', anchorDesignId: freed.id, limit: 10 });
        const fromTots = await service.getRunwayPinnedFeed({ query: 'Adire', anchorDesignId: tots.id, limit: 10 });
        expect(fromFreed.items.map(item => item.collectionId)).toEqual([freed.id, average.id, tots.id]);
        expect(fromTots.items.map(item => item.collectionId)).toEqual([tots.id, freed.id, average.id]);
        for (const [request] of prisma.collection.findMany.mock.calls) {
          expect(request.where.AND[0]).toMatchObject({ domain: 'DESIGN', status: 'PUBLISHED', visibility: 'PUBLIC', deletedAt: null, medias: { some: expect.anything() } });
          expect(request.where.AND[1].OR).toEqual(expect.arrayContaining([{ tags: { hasSome: ['adire-global'] } }]));
        }
        expect(prisma.collection.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }] }));
        expect(prisma.tag.findMany).toHaveBeenCalledWith(expect.objectContaining({
          where: expect.objectContaining({ status: 'APPROVED', isBanned: false, aliasOfTagId: null, OR: expect.any(Array) }),
        }));
      });

      it('does not widen a multi-token pinned query to an unrelated compound tag', async () => {
        const prisma = {
          tag: { findMany: jest.fn().mockResolvedValue([
            { normalizedName: 'adire-global' }, { normalizedName: 'adire-indigo' }, { normalizedName: 'indigo' }, { normalizedName: 'madire-indigo' },
          ]) },
        };
        const service = createService(prisma) as any;
        expect([...await service.approvedPinnedDesignTags(['adire','indigo'])]).toEqual(['adire-indigo','indigo']);
      });

      it('does not leak an anchor that is not visible', async () => {
        const prisma = buildPrisma([], null);
        const service = createService(prisma);
        const anchorId = '22222222-2222-4222-8222-222222222222';

        const result = await service.getRunwayPinnedFeed({
          query: 'aso oke',
          anchorDesignId: anchorId,
          limit: 10,
        });

        expect(result.anchorIncluded).toBe(false);
        expect(result.items).toEqual([]);
        expect(result.exhaustedReason).toBe('ANCHOR_NOT_VISIBLE');
      });

      it('never adds a non-uuid anchor to the matched filter (avoids uuid cast errors)', async () => {
        const prisma = buildPrisma([createCollection({ id: 'm_col' })]);
        const service = createService(prisma);

        const result = await service.getRunwayPinnedFeed({
          query: 'aso oke',
          anchorDesignId: 'not-a-uuid',
          limit: 10,
        });

        expect(result.anchorIncluded).toBe(false);
        expect(prisma.collection.findFirst).not.toHaveBeenCalled();
        const matchedWhere = prisma.collection.findMany.mock.calls[0][0].where;
        const hasIdExclusion = matchedWhere.AND.some(
          (clause: any) => clause?.id?.not !== undefined,
        );
        expect(hasIdExclusion).toBe(false);
      });

      it('emits a keyset nextCursor and hasMore when more rows exist', async () => {
        const rows = Array.from({ length: 3 }, (_, index) =>
          createCollection({ id: `m_col_${index}` }),
        );
        const prisma = buildPrisma(rows);
        const service = createService(prisma);

        const result = await service.getRunwayPinnedFeed({
          query: 'aso oke',
          limit: 2,
        });

        expect(result.items).toHaveLength(2);
        expect(result.hasMore).toBe(true);
        expect(typeof result.nextCursor).toBe('string');
        expect(result.exhaustedReason).toBe('NONE');
      });

      it('rejects a malformed cursor safely', async () => {
        const prisma = buildPrisma([]);
        const service = createService(prisma);

        const result = await service.getRunwayPinnedFeed({
          query: 'aso oke',
          cursor: 'not-a-valid-cursor',
          limit: 10,
        });

        expect(result.items).toEqual([]);
        expect(result.hasMore).toBe(false);
        expect(result.exhaustedReason).toBe('INVALID_CURSOR');
        expect(prisma.collection.findMany).not.toHaveBeenCalled();
      });

      it('round-trips a keyset cursor into a forward keyset filter', async () => {
        const rows = Array.from({ length: 3 }, (_, index) =>
          createCollection({ id: `m_col_${index}` }),
        );
        const prisma = buildPrisma(rows);
        const service = createService(prisma);

        const first = await service.getRunwayPinnedFeed({
          query: 'aso oke',
          limit: 2,
        });
        expect(first.nextCursor).toBeTruthy();

        const second = await service.getRunwayPinnedFeed({
          query: 'aso oke',
          cursor: first.nextCursor as string,
          limit: 2,
        });

        const secondWhere = prisma.collection.findMany.mock.calls[1][0].where;
        const hasKeyset = secondWhere.AND.some(
          (clause: any) => Array.isArray(clause.OR) && clause.OR.length === 2,
        );
        expect(hasKeyset).toBe(true);
        expect(prisma.collection.findMany.mock.calls[1][0]).not.toHaveProperty(
          'skip',
        );
        expect(second).toBeDefined();
      });
    });
  });
});

describe('design draft identity at publication', () => {
  it('publishes only the selected design and keeps a different draft with the same title', async () => {
    const categoryId = '2d950712-98eb-4ce6-8c1d-70c86138df12';
    const categoryTypeId = '5d20c7fe-4c91-4a3e-a499-752762bed9ae';
    const draft = {
      id: 'selected', ownerId: 'owner', title: 'Evening collection',
      domain: 'DESIGN', status: 'DRAFT', visibility: 'PUBLIC', type: 'WOMEN',
      tags: ['evening'], categoryId, categoryTypeId, draftVersion: 1, deletedAt: null,
    };
    const sibling = { ...draft, id: 'different-draft' };
    const records = new Map([[draft.id, draft], [sibling.id, sibling]]);
    const update = jest.fn(async ({ where, data }) => {
      const saved = { ...records.get(where.id)!, ...data };
      records.set(where.id, saved);
      return saved;
    });
    const updateMany = jest.fn();
    const tx = {
      adminAuditLog: { findMany: jest.fn().mockResolvedValue([]) },
      collection: { update, updateMany },
      collectionCategory: { findUnique: jest.fn().mockResolvedValue({ isActive: true }) },
      collectionCategoryType: { findUnique: jest.fn().mockResolvedValue({
        categoryId, isActive: true, category: { isActive: true },
      }) },
      brand: { findUnique: jest.fn().mockResolvedValue({ id: 'brand' }) },
      collectionMedia: { count: jest.fn().mockResolvedValue(4) },
    };
    const service = Object.assign(Object.create(CollectionsService.prototype), {
      prisma: {
        adminAuditLog: { findMany: jest.fn().mockResolvedValue([]) },
        collection: { findUnique: jest.fn().mockResolvedValue(draft) },
        $transaction: jest.fn().mockImplementation((work) => work(tx)),
      },
      assertOwner: jest.fn().mockResolvedValue(undefined),
      assertDraftVersionUnchanged: jest.fn().mockResolvedValue(undefined),
      enforceDraftSessionLock: jest.fn().mockResolvedValue(undefined),
      assertActiveCategory: jest.fn().mockResolvedValue(undefined),
      assertCategoryTypeMatchesCategory: jest.fn().mockResolvedValue(undefined),
      assertAudienceForPublish: jest.fn(),
      assertStructuredFiltersForPublish: jest.fn().mockResolvedValue([]),
      assertDesignCustomOrderPublishReady: jest.fn().mockResolvedValue(undefined),
      lockDesignMutation: jest.fn().mockResolvedValue(draft),
    });
    await expect(service.finalizeCollection('selected', 'owner', {
      action: 'publish', draftVersion: 1,
    }, 'design')).resolves.toMatchObject({ id: 'selected', status: 'PUBLISHED' });
    expect(records.get('different-draft')).toEqual(sibling);
    expect(update).toHaveBeenCalledTimes(1);
    expect(updateMany).not.toHaveBeenCalled();
  });
});
