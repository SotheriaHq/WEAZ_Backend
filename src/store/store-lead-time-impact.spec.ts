import { BadRequestException } from '@nestjs/common';
import { StoreService } from './store.service';

describe('StoreService.getCustomOrderLeadTimeImpact', () => {
  const build = () => {
    const service = Object.create(StoreService.prototype) as any;
    service.resolveBrandByIdOrOwner = jest
      .fn()
      .mockResolvedValue({ id: 'brand-1' });
    service.prisma = {
      customOrderConfiguration: {
        groupBy: jest.fn().mockResolvedValue([
          { sourceType: 'DESIGN', _count: { _all: 3 } },
          { sourceType: 'PRODUCT', _count: { _all: 1 } },
        ]),
        findMany: jest
          .fn()
          .mockResolvedValue([
            {
              id: 'c1',
              title: 'Agbada Set',
              sourceType: 'DESIGN',
              productionLeadDays: 7,
            },
          ]),
      },
    };
    return service;
  };

  it('counts designs and products above the new maximum for the brand', async () => {
    const service = build();
    await expect(
      service.getCustomOrderLeadTimeImpact('owner-1', '2-4'),
    ).resolves.toEqual({
      leadTime: '2-4',
      maxDays: 4,
      affectedCount: 4,
      designCount: 3,
      productCount: 1,
      affected: [
        {
          id: 'c1',
          title: 'Agbada Set',
          sourceType: 'DESIGN',
          productionLeadDays: 7,
        },
      ],
    });
    const where = { brandId: 'brand-1', productionLeadDays: { gt: 4 } };
    expect(
      service.prisma.customOrderConfiguration.groupBy,
    ).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(
      service.prisma.customOrderConfiguration.findMany,
    ).toHaveBeenCalledWith(expect.objectContaining({ where, take: 20 }));
  });

  it('rejects anything that is not a current lead time option', async () => {
    const service = build();
    await expect(
      service.getCustomOrderLeadTimeImpact('owner-1', '7-14'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.getCustomOrderLeadTimeImpact('owner-1', ''),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(
      service.prisma.customOrderConfiguration.groupBy,
    ).not.toHaveBeenCalled();
  });
});
