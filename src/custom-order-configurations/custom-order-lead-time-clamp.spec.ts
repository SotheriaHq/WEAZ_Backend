import {
  clampCustomOrderProductionToStoreLeadTime,
  clampedRushLeadDays,
} from './custom-order-lead-time-clamp';

describe('clampCustomOrderProductionToStoreLeadTime', () => {
  const buildTx = (
    configurations: Array<{
      id: string;
      productionLeadDays: number;
      rushProductionLeadDays: number | null;
      currentVersion: number;
      snapshot: Record<string, unknown> | null;
    }>,
  ) => {
    const versions: Array<Record<string, any>> = [];
    const tx = {
      customOrderConfiguration: {
        findMany: jest.fn(async ({ where }: any) =>
          configurations
            .filter(
              (row) => row.productionLeadDays > where.productionLeadDays.gt,
            )
            .map(({ id, productionLeadDays, rushProductionLeadDays }) => ({
              id,
              productionLeadDays,
              rushProductionLeadDays,
            })),
        ),
        update: jest.fn(async ({ where, data }: any) => {
          const row = configurations.find((entry) => entry.id === where.id)!;
          row.productionLeadDays = data.productionLeadDays;
          row.rushProductionLeadDays = data.rushProductionLeadDays;
          if (data.currentVersion)
            row.currentVersion += data.currentVersion.increment;
          return { currentVersion: row.currentVersion };
        }),
      },
      customOrderConfigurationVersion: {
        findFirst: jest.fn(async ({ where }: any) => {
          const row = configurations.find(
            (entry) => entry.id === where.configurationId,
          )!;
          return row.snapshot ? { snapshotJson: row.snapshot } : null;
        }),
        create: jest.fn(async ({ data }: any) => {
          versions.push(data);
          return data;
        }),
      },
    };
    return { tx: tx as any, versions };
  };

  it('keeps rush shorter than the clamped production time', () => {
    expect(clampedRushLeadDays(null, 4)).toBeNull();
    expect(clampedRushLeadDays(2, 4)).toBe(2);
    expect(clampedRushLeadDays(3, 2)).toBe(1);
    expect(clampedRushLeadDays(2, 2)).toBe(1);
  });

  it('lowers every configuration above the new lead time and versions the change', async () => {
    const { tx, versions } = buildTx([
      {
        id: 'a',
        productionLeadDays: 7,
        rushProductionLeadDays: 3,
        currentVersion: 2,
        snapshot: {
          productionLeadDays: 7,
          rushProductionLeadDays: 3,
          title: 'Agbada',
        },
      },
      {
        id: 'b',
        productionLeadDays: 4,
        rushProductionLeadDays: null,
        currentVersion: 1,
        snapshot: { productionLeadDays: 4 },
      },
      {
        id: 'c',
        productionLeadDays: 5,
        rushProductionLeadDays: null,
        currentVersion: 1,
        snapshot: { productionLeadDays: 5 },
      },
    ]);

    const result = await clampCustomOrderProductionToStoreLeadTime(tx, {
      brandId: 'brand-1',
      shippingRules: { customOrderSettings: { leadTime: '2-4' } },
      actorId: 'owner-1',
    });

    expect(result).toEqual([
      { id: 'a', fromDays: 7, toDays: 4, version: 3 },
      { id: 'c', fromDays: 5, toDays: 4, version: 2 },
    ]);
    expect(tx.customOrderConfiguration.update).toHaveBeenCalledTimes(2);
    expect(versions).toEqual([
      expect.objectContaining({
        configurationId: 'a',
        version: 3,
        createdById: 'owner-1',
        snapshotJson: {
          productionLeadDays: 4,
          rushProductionLeadDays: 3,
          title: 'Agbada',
        },
      }),
      expect.objectContaining({
        configurationId: 'c',
        version: 2,
        snapshotJson: { productionLeadDays: 4, rushProductionLeadDays: null },
      }),
    ]);
  });

  it('does nothing when the store has no recognised lead time', async () => {
    const { tx } = buildTx([
      {
        id: 'a',
        productionLeadDays: 7,
        rushProductionLeadDays: null,
        currentVersion: 1,
        snapshot: {},
      },
    ]);
    await expect(
      clampCustomOrderProductionToStoreLeadTime(tx, {
        brandId: 'brand-1',
        shippingRules: { customOrderSettings: {} },
        actorId: 'owner-1',
      }),
    ).resolves.toEqual([]);
    expect(tx.customOrderConfiguration.findMany).not.toHaveBeenCalled();
  });

  it('clamps without a version bump when no snapshot exists', async () => {
    const { tx, versions } = buildTx([
      {
        id: 'a',
        productionLeadDays: 7,
        rushProductionLeadDays: null,
        currentVersion: 1,
        snapshot: null,
      },
    ]);
    const result = await clampCustomOrderProductionToStoreLeadTime(tx, {
      brandId: 'brand-1',
      shippingRules: { customOrderSettings: { leadTime: '1-2' } },
      actorId: 'owner-1',
    });
    expect(result).toEqual([{ id: 'a', fromDays: 7, toDays: 2, version: 1 }]);
    expect(versions).toEqual([]);
  });
});
