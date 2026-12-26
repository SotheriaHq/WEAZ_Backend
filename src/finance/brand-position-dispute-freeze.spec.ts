import { ConflictException } from '@nestjs/common';
import { assertPayoutPosition } from 'src/admin/payouts/payout-transfer-query';
import { loadBrandDebtContext } from './brand-debt-query';
import { loadBrandPosition } from './brand-position-query';

const BRAND_ID = '44444444-4444-4444-8444-444444444444';

const positionRow = (row: Record<string, string>) => ({
  released: '0.00',
  frozenForDispute: '0.00',
  reserved: '0.00',
  paidOut: '0.00',
  manualNetDebit: '0.00',
  ...row,
});

const clientReturning = (row: Record<string, string>, debtRow?: object) => ({
  $queryRaw: jest.fn(async (sql: any) => {
    const text = String(sql?.strings?.join('?') ?? '');
    if (text.includes('"ownerId"')) {
      return [
        debtRow ?? { ownerId: 'owner-1', count: BigInt(0), oldestAt: null },
      ];
    }
    return [positionRow(row)];
  }),
});

describe('brand position with money frozen for a dispute', () => {
  it('splits released money into withdrawable and frozen', async () => {
    const position = await loadBrandPosition(
      clientReturning({
        released: '80440.00',
        frozenForDispute: '55440.00',
        reserved: '5000.00',
        paidOut: '10000.00',
        manualNetDebit: '440.00',
      }) as any,
      BRAND_ID,
      'NGN',
    );
    expect(position.released.toNumber()).toBe(80440);
    expect(position.withdrawable.toNumber()).toBe(25000);
    expect(position.frozenForDispute.toNumber()).toBe(55440);
    expect(position.position.toNumber()).toBe(9560);
    expect(position.ledgerPosition.toNumber()).toBe(65000);
  });

  it('treats a missing frozen column as nothing frozen', async () => {
    const client = {
      $queryRaw: jest
        .fn()
        .mockResolvedValue([
          {
            released: '100.00',
            reserved: '0',
            paidOut: '0',
            manualNetDebit: '0',
          },
        ]),
    };
    const position = await loadBrandPosition(client as any, BRAND_ID, 'NGN');
    expect(position.frozenForDispute.toNumber()).toBe(0);
    expect(position.position.toNumber()).toBe(100);
  });

  it('never turns frozen money into brand debt', async () => {
    const { snapshot } = await loadBrandDebtContext(
      clientReturning({
        released: '55440.00',
        frozenForDispute: '55440.00',
        reserved: '20000.00',
      }) as any,
      BRAND_ID,
    );
    expect(snapshot.inDebt).toBe(false);
    expect(snapshot.outstanding).toBe(0);
  });

  describe('payout transfer and finalisation re-check', () => {
    it('refuses with a typed error when the payout now needs frozen money', async () => {
      const tx = clientReturning({
        released: '80440.00',
        frozenForDispute: '55440.00',
        reserved: '80440.00',
      });
      const error = await assertPayoutPosition(
        tx as any,
        BRAND_ID,
        'NGN',
      ).catch((caught) => caught);
      expect(error).toBeInstanceOf(ConflictException);
      expect(error.getResponse()).toEqual(
        expect.objectContaining({
          code: 'PAYOUT_FUNDS_FROZEN_FOR_DISPUTE',
          frozenForDispute: '55440.00',
          shortfall: '55440.00',
        }),
      );
    });

    it('keeps the plain funds-changed error for a real shortfall', async () => {
      const tx = clientReturning({
        released: '1000.00',
        reserved: '5000.00',
      });
      await expect(
        assertPayoutPosition(tx as any, BRAND_ID, 'NGN'),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'PAYOUT_FUNDS_CHANGED' }),
      });
    });

    it('allows a payout covered by unfrozen money', async () => {
      const tx = clientReturning({
        released: '80440.00',
        frozenForDispute: '55440.00',
        reserved: '25000.00',
      });
      await expect(
        assertPayoutPosition(tx as any, BRAND_ID, 'NGN'),
      ).resolves.toBeUndefined();
    });
  });
});
