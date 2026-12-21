import { BadRequestException } from '@nestjs/common';
import { TagStatus } from '@prisma/client';

import { TagsService } from './tags.service';
import { TagIndexService } from './tag-index.service';

describe('TagIndexService pending creator registration', () => {
  const actorId = '2d3f38ec-ff82-4d9f-a502-6b044847eb43';

  function setup(existing: any[] = []) {
    const tx = {
      tag: {
        upsert: jest.fn(async ({ create }) => create),
      },
    };
    const prisma = {
      tag: {
        findMany: jest.fn().mockResolvedValue(existing),
      },
      tagBinding: {},
      $transaction: jest.fn(async (callback: (client: typeof tx) => unknown) =>
        callback(tx),
      ),
    };
    return {
      prisma,
      tx,
      service: new TagIndexService(prisma as any),
    };
  }

  it('creates normalized pending tags with creator attribution and no binding', async () => {
    const { service, prisma, tx } = setup();

    const result = await service.registerPendingCreatorTags(
      [' #Aso   Ebi!! ', 'aso-ebi', 'abcdefghijklmnopqrstuvwxMORE'],
      actorId,
    );

    expect(result).toEqual(['aso-ebi', 'abcdefghijklmnopqrstuvwx']);
    expect(tx.tag.upsert).toHaveBeenCalledTimes(2);
    expect(tx.tag.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { normalizedName: 'aso-ebi' },
        create: expect.objectContaining({
          normalizedName: 'aso-ebi',
          status: TagStatus.PENDING,
          createdById: actorId,
          usageCount: 0,
        }),
      }),
    );
    expect((prisma.tagBinding as any).createMany).toBeUndefined();
  });

  it.each([null, 'other-creator'])(
    'rejects another or unowned pending tag before persistence (%s)',
    async (createdById) => {
      const { service, prisma } = setup([
        { normalizedName: 'adire', status: TagStatus.PENDING, isBanned: false, createdById },
      ]);
      await expect(service.registerPendingCreatorTags(['Adire'], actorId))
        .rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );

  it.each([TagStatus.PENDING, TagStatus.APPROVED])(
    'accepts the creator’s own pending tag and globally approved tags (%s)',
    async (status) => {
      const { service } = setup([
        {
          normalizedName: 'adire',
          status,
          isBanned: false,
          createdById: status === TagStatus.PENDING ? actorId : 'other-creator',
        },
      ]);
      await expect(service.registerPendingCreatorTags(['Adire'], actorId))
        .resolves.toEqual(['adire']);
    },
  );

  it('rejects pending ownership established by a concurrent registration', async () => {
    const { service, tx } = setup();
    tx.tag.upsert.mockResolvedValueOnce({
      normalizedName: 'adire',
      status: TagStatus.PENDING,
      isBanned: false,
      createdById: 'other-creator',
    });
    await expect(service.registerPendingCreatorTags(['Adire'], actorId))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects banned or rejected tags before design persistence', async () => {
    const { service, prisma } = setup([
      {
        normalizedName: 'blocked-tag',
        status: TagStatus.REJECTED,
        isBanned: true,
        createdById: null,
      },
    ]);

    await expect(
      service.registerPendingCreatorTags(['blocked tag'], actorId),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('public hashtag alias visibility', () => {
  it.each([TagStatus.PENDING, TagStatus.REJECTED])(
    'does not expose a canonical tag in %s through an approved alias',
    async (status) => {
      const prisma = {
        tag: {
          findUnique: jest.fn()
            .mockResolvedValueOnce({
              id: 'alias',
              normalizedName: 'adire',
              aliasOfTagId: 'canonical',
              status: TagStatus.APPROVED,
              isBanned: false,
            })
            .mockResolvedValueOnce({
              normalizedName: 'adire-global',
              status,
              isBanned: status === TagStatus.REJECTED,
              createdById: 'creator',
            }),
        },
        tagBinding: { findMany: jest.fn() },
      };
      const service = new TagsService(prisma as any, {
        normalizeTagName: (name: string) => name,
      } as any);
      await expect(service.getTagFeed('adire')).rejects.toMatchObject({
        message: 'Tag not found',
      });
      expect(prisma.tagBinding.findMany).not.toHaveBeenCalled();
    },
  );
});

describe('approved hashtag reuse projection', () => {
  it('queries exact canonical approved names once and returns only matched names in caller order', async () => {
    const prisma = { tag: { findMany: jest.fn().mockResolvedValue([{ normalizedName: 'adire' }, { normalizedName: 'aso-ebi' }]) } };
    const service = new TagIndexService(prisma as any);
    await expect(service.approvedReusableTagNames(' #Aso Ebi, pending,blocked, adire,adire,unknown'))
      .resolves.toEqual(['aso-ebi', 'adire']);
    expect(prisma.tag.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.tag.findMany).toHaveBeenCalledWith({
      where: {
        normalizedName: { in: ['aso-ebi', 'pending', 'blocked', 'adire', 'unknown'] },
        status: TagStatus.APPROVED,
        isBanned: false,
        aliasOfTagId: null,
      },
      select: { normalizedName: true },
    });
  });

  it('returns empty input without a query and rejects oversized batches', async () => {
    const prisma = { tag: { findMany: jest.fn() } };
    const service = new TagIndexService(prisma as any);
    await expect(service.approvedReusableTagNames('')).resolves.toEqual([]);
    await expect(service.approvedReusableTagNames(Array.from({ length: 101 }, () => 'tag').join(',')))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.tag.findMany).not.toHaveBeenCalled();
  });
});
