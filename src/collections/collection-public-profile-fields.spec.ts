import { Prisma } from '@prisma/client';
import { CollectionsService } from './collections.service';

const INTERNAL = 'INTERNAL-ONLY';

const PUBLIC_COLUMNS: Record<string, Record<string, unknown>> = {
  User: { username: 'ada', type: 'BRAND' },
  UserProfile: {
    firstName: 'Ada',
    lastName: 'Obi',
    profileImage: 'https://media.example/ada.webp',
    profileImageId: null,
    showUsername: false,
    showLocation: false,
  },
  Brand: {
    name: 'Ada Atelier',
    description: 'Bridal wear',
    logo: 'https://media.example/logo.webp',
    banner: null,
    tags: ['Bridal'],
    country: 'Nigeria',
    state: 'Lagos',
    city: 'Ikeja',
    businessType: null,
    socialInstagram: null,
    socialFacebook: null,
    socialTwitter: null,
    socialWebsite: null,
    isStoreOpen: true,
    avgRating: 5,
    totalReviews: 1,
  },
};

function rowFor(model: string, id: string) {
  const definition = Prisma.dmmf.datamodel.models.find(
    (entry) => entry.name === model,
  );
  const columns = (definition?.fields ?? [])
    .filter((field) => field.kind !== 'object')
    .map((field) => [field.name, INTERNAL]);
  return { ...Object.fromEntries(columns), id, ...PUBLIC_COLUMNS[model] };
}

const person = (id: string): any => ({
  ...rowFor('User', id),
  userProfile: { ...rowFor('UserProfile', id), profileImageFile: null },
  brand: rowFor('Brand', `${id}-brand`),
});

const isColumn = (value: unknown) =>
  value === null ||
  typeof value !== 'object' ||
  value instanceof Date ||
  (Array.isArray(value) && value.every((entry) => typeof entry === 'string'));

function applySelect(row: any, args: any): any {
  if (Array.isArray(row)) return row.map((entry) => applySelect(entry, args));
  if (!row || typeof row !== 'object' || row instanceof Date) return row;
  const spec = args?.select ?? args?.include;
  if (!spec) return row;
  const result: any = args.select
    ? {}
    : Object.fromEntries(
        Object.entries(row).filter(([, value]) => isColumn(value)),
      );
  for (const [key, value] of Object.entries<any>(spec)) {
    if (!value || !(key in row)) continue;
    result[key] = value === true ? row[key] : applySelect(row[key], value);
  }
  return result;
}

function fixture() {
  const owner = person('owner');
  const visitor = person('visitor');
  const now = new Date('2026-12-15T00:00:00.000Z');
  const collection = {
    id: 'collection',
    ownerId: 'owner',
    title: 'Festive',
    status: 'PUBLISHED',
    visibility: 'PUBLIC',
    domain: 'DESIGN',
    tags: ['adire-global', 'approved-design', 'existing-commerce'],
    threadsCount: 1,
    collectionCollabsCount: 1,
    commentsCount: 0,
    coverMediaId: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
    owner,
    medias: [],
    products: [],
    reactions: [{ id: 'reaction', userId: 'visitor', user: visitor }],
    _count: { medias: 0 },
  };
  const access = {
    id: 'access',
    collectionId: 'collection',
    viewerId: 'visitor',
    state: 'PENDING',
    createdAt: now,
    updatedAt: now,
    viewer: visitor,
    collection,
  };
  const collab = {
    id: 'collab',
    collectionId: 'collection',
    patchingBrandId: 'visitor',
    weight: 1,
    createdAt: now,
    patchingBrand: visitor,
    collection,
  };
  const reaction = { id: 'reaction', userId: 'visitor', user: visitor };
  const one = (row: any) =>
    jest.fn((args: any) => Promise.resolve(applySelect(row, args)));
  const many = (row: any) =>
    jest.fn((args: any) => Promise.resolve([applySelect(row, args)]));
  const prisma: any = {
    collection: {
      findUnique: one(collection),
      findMany: many(collection),
      update: one(collection),
      count: jest.fn().mockResolvedValue(1),
    },
    storeCollection: { findFirst: one(collection), findMany: many(collection) },
    collectionMedia: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { threadsCount: 0 } }),
    },
    collectionAccess: { findMany: many(access) },
    contributionRequest: {
      findMany: many({ id: 'request', requester: visitor }),
    },
    collectionCollab: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: many(collab),
      create: one(collab),
      count: jest.fn().mockResolvedValue(1),
    },
    collectionReaction: {
      findMany: many(reaction),
      count: jest.fn().mockResolvedValue(1),
    },
    collectionMediaReaction: {
      findMany: many(reaction),
      count: jest.fn().mockResolvedValue(1),
    },
    user: { findUnique: one(visitor) },
    $executeRaw: jest.fn().mockResolvedValue(0),
  };
  prisma.$transaction = jest.fn((run: any) => run(prisma));
  const service = Object.create(CollectionsService.prototype) as any;
  service.prisma = prisma;
  service.uploadService = {
    getBatchAuthorizedDisplayUrls: jest.fn().mockResolvedValue(new Map()),
  };
  for (const guard of [
    'canViewCollection',
    'canViewStoreCollection',
    'canViewMedia',
  ]) {
    jest.spyOn(service, guard).mockResolvedValue(true);
  }
  jest.spyOn(service, 'assertOwner').mockResolvedValue(undefined);
  return { service, owner, collection };
}

const responses: Array<[string, (service: any) => Promise<any>]> = [
  ['collection list', (s) => s.listCollections({})],
  ['design detail', (s) => s.getCollection('collection')],
  ['store collection detail', (s) => s.getStoreCollection('collection')],
  ['collection reactions', (s) => s.getReactions('collection')],
  ['media reactions', (s) => s.getMediaReactions('media')],
  ['collection collabs', (s) => s.getCollectionCollabs('collection', {})],
  ['brand collabs', (s) => s.getBrandCollectionCollabs('visitor', {})],
  ['new collab', (s) => s.createCollectionCollab('collection', 'visitor')],
  ['access requests', (s) => s.listAccessRequests('collection', 'owner')],
  ['approved viewers', (s) => s.listApprovedViewers('collection', 'owner')],
  ['brand access requests', (s) => s.listBrandAccessRequests('owner')],
  [
    'contribution requests',
    (s) => s.getContributionRequests('collection', 'owner'),
  ],
];

describe('collection responses carry only public profile fields', () => {
  it.each(responses)('%s', async (_name, call) => {
    const body = JSON.stringify(await call(fixture().service));
    expect(body).toContain('Ada Atelier');
    expect(body).not.toContain(INTERNAL);
  });

  it.each(responses.slice(0, 8))('protects the public brand identity: %s', async (_name, call) => {
    const body = JSON.stringify(await call(fixture().service));
    expect(body).toContain('Ada Atelier');
    for (const value of ['"firstName":"Ada"', '"lastName":"Obi"', '"username":"ada"', 'https://media.example/ada.webp']) expect(body).not.toContain(value);
  });

  it('keeps pending tags private and shows them publicly after approval', async () => {
    const { service } = fixture();
    let approved = false;
    service.prisma.tag = {
      findMany: jest.fn(async ({ where }) =>
        where.status === 'APPROVED'
          ? [
              { normalizedName: 'approved-design' },
              ...(approved ? [{ normalizedName: 'adire-global' }] : []),
            ]
          : approved ? [] : [{ normalizedName: 'adire-global' }],
      ),
    };

    expect((await service.getCollection('collection', 'visitor')).tags)
      .toEqual(['approved-design']);
    expect((await service.getCollection('collection', 'owner')).tags)
      .toContain('adire-global');
    expect((await service.listCollections({})).items[0].tags)
      .toEqual(['approved-design']);
    expect((await service.getStoreCollection('collection', 'visitor')).tags)
      .toEqual(['approved-design', 'existing-commerce']);

    approved = true;
    expect((await service.getCollection('collection', 'visitor')).tags)
      .toEqual(['adire-global', 'approved-design']);
    expect((await service.getStoreCollection('collection', 'visitor')).tags)
      .toEqual(['adire-global', 'approved-design', 'existing-commerce']);
  });

  it('maps a fully loaded row down to the public shape', () => {
    const { service, owner } = fixture();
    const mapped = service.mapCollectionOwner(owner);
    expect(JSON.stringify(mapped)).not.toContain(INTERNAL);
    expect(mapped.brand).toEqual({
      id: 'owner-brand',
      ...PUBLIC_COLUMNS.Brand,
    });
  });
});

describe('Store collection owner draft preview', () => {
  it('shows an inactive linked draft product and cover to the owner only', async () => {
    const { service, collection } = fixture();
    const thumbnail = 'https://media.example/draft-cover.webp';
    Object.assign(collection, {
      status: 'DRAFT',
      visibility: 'PRIVATE',
      products: [
        { id: 'link', productId: 'product', product: {
          id: 'product', publicationStatus: 'DRAFT', isActive: false,
          deletedAt: null, archivedAt: null, thumbnail, images: [],
        } },
        { id: 'archived-link', productId: 'archived', product: {
          id: 'archived', publicationStatus: 'PUBLISHED', isActive: true,
          deletedAt: null, archivedAt: new Date(), thumbnail, images: [],
        } },
      ],
    });

    const ownedList = await service.getUserStoreCollections('owner', 'owner');
    expect(ownedList.items[0]).toMatchObject({
      itemCount: 1,
      coverImage: thumbnail,
      products: [{ product: { id: 'product' } }],
    });
    const ownedDetail = await service.getStoreCollection('collection', 'owner');
    expect(ownedDetail).toMatchObject({
      coverImageUrl: thumbnail,
      products: [{ product: { id: 'product' } }],
    });
    expect((await service.getUserStoreCollections('owner', 'visitor')).items).toEqual([]);
    expect(service.prisma.storeCollection.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: 'PUBLISHED', visibility: 'PUBLIC' }),
    }));
  });
});
