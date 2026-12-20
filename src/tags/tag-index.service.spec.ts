import { BadRequestException } from '@nestjs/common';
import { TagStatus } from '@prisma/client';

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
