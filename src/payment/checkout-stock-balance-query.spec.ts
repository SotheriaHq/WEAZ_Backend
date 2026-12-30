import {
  readCheckoutStockBalance,
  summarizeStockCheck,
} from './checkout-stock-balance-query';

describe('checkout stock balance report', () => {
  it('summarizes a check from windowed totals and sample ids', () => {
    expect(
      summarizeStockCheck('RESERVED_ON_DEAD_SESSION', [
        { id: 'r-1', units: 2, total_rows: 3n, total_units: 7n },
        { id: 'r-2', units: 5, total_rows: 3n, total_units: 7n },
      ]),
    ).toEqual({ key: 'RESERVED_ON_DEAD_SESSION', rows: 3, units: 7, sampleIds: ['r-1', 'r-2'] });
    expect(summarizeStockCheck('NEGATIVE_PRODUCT_STOCK', [])).toEqual({
      key: 'NEGATIVE_PRODUCT_STOCK',
      rows: 0,
      units: 0,
      sampleIds: [],
    });
  });

  it('reports balanced when every check is empty and only reads', async () => {
    const statements: string[] = [];
    const db = {
      $queryRaw: jest.fn(async (query: any) => {
        const text = Array.isArray(query) ? query.join('?') : String(query.sql);
        statements.push(text);
        if (text.includes('GROUP BY status')) {
          return [
            { status: 'RESERVED', units: 4n },
            { status: 'COMMITTED', units: 10n },
          ];
        }
        return [];
      }),
    };

    const report = await readCheckoutStockBalance(db as any, new Date('2026-12-07T10:00:00.000Z'));

    expect(report.balanced).toBe(true);
    expect(report.generatedAt).toBe('2026-12-07T10:00:00.000Z');
    expect(report.reservationUnitsByStatus).toEqual({ RESERVED: 4, COMMITTED: 10 });
    expect(report.checks.map((check) => check.key)).toEqual([
      'RESERVED_ON_DEAD_SESSION',
      'RESERVED_AFTER_HOLD_RELEASE',
      'RELEASED_ON_PAID_SESSION',
      'UNCOMMITTED_ON_COMPLETED_SESSION',
      'RESERVED_PAST_MAX_HOLD',
      'NEGATIVE_PRODUCT_STOCK',
      'NEGATIVE_VARIANT_STOCK',
    ]);
    expect(statements.every((text) => /^\s*SELECT/i.test(text))).toBe(true);
  });

  it('flags imbalance and caps the sample size', async () => {
    const db = {
      $queryRaw: jest.fn(async (query: any) => {
        const text = Array.isArray(query) ? query.join('?') : String(query.sql);
        if (text.includes("s.status IN ('PAID', 'COMPLETED')")) {
          expect(query.values).toContain(100);
          // Pieces a shopper cancelled are back in stock on purpose.
          expect(query.values).toContain('SHOPPER_CANCELLED');
          return [{ id: 'r-oversold', units: 1, total_rows: 1n, total_units: 1n }];
        }
        return [];
      }),
    };

    const report = await readCheckoutStockBalance(db as any, new Date(), 5000);

    expect(report.balanced).toBe(false);
    expect(report.checks.find((check) => check.key === 'RELEASED_ON_PAID_SESSION')).toEqual({
      key: 'RELEASED_ON_PAID_SESSION',
      rows: 1,
      units: 1,
      sampleIds: ['r-oversold'],
    });
  });
});
