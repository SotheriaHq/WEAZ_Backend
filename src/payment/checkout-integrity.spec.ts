import { BadRequestException } from '@nestjs/common';
import { CollectionStatus, UserStatus } from '@prisma/client';
import { LOGIN_LOCKOUT_SUSPENSION_REASON } from 'src/auth/helper/login-lockout.constants';
import { isOfferedForCheckout } from './checkout-offer-rule';
import {
  findStrandedCheckoutReservations,
  planStrandedReservationRecovery,
  STRANDED_RESERVATION_GRACE_MS,
} from './checkout-reservation-recovery';
import { PaymentService } from './payment.service';

const now = new Date('2026-12-02T12:00:00.000Z');
const longAgo = new Date(
  now.getTime() - STRANDED_RESERVATION_GRACE_MS - 60_000,
);
const row = (overrides: Record<string, unknown> = {}) => ({
  reference: 'TH-UC-1',
  status: 'EXPIRED',
  provider: 'PAYSTACK',
  providerMode: 'live',
  expiresAt: longAgo,
  ...overrides,
});

describe('stranded checkout reservation recovery (CYCLE-E-E11-01)', () => {
  it.each(['FAILED', 'CANCELLED', 'EXPIRED'])(
    'releases a %s attempt whose release never ran',
    (status) => {
      expect(planStrandedReservationRecovery(row({ status }), now)).toEqual({
        kind: 'release',
        reason: `ATTEMPT_${status}`,
      });
    },
  );

  it('never touches a paid attempt (the finalize reconciler owns it)', () => {
    expect(
      planStrandedReservationRecovery(row({ status: 'PAID' }), now).kind,
    ).toBe('skip');
  });

  it.each(['live', 'test'])(
    'leaves %s Paystack attempts to the stale sweep, which asks Paystack first',
    (providerMode) => {
      expect(
        planStrandedReservationRecovery(
          row({ status: 'PROCESSING', providerMode }),
          now,
        ),
      ).toEqual({
        kind: 'skip',
        reason: 'provider-verifies',
      });
    },
  );

  it('keeps sandbox and live Paystack attempts out of local expiry in the stranded query', async () => {
    const $queryRaw = jest.fn().mockResolvedValue([]);
    await findStrandedCheckoutReservations({ $queryRaw } as any, now);
    const sql = $queryRaw.mock.calls[0][0];
    expect(sql.strings.join('?')).toContain(`pa."providerMode" NOT IN (`);
    expect(sql.values).toEqual(expect.arrayContaining(['test', 'live']));
  });

  it.each([
    ['BANK_TRANSFER', 'live'],
    ['FLUTTERWAVE', 'live'],
    ['PAYSTACK', 'mock'],
  ])(
    'expires an overdue %s/%s attempt nothing else would ever expire',
    (provider, providerMode) => {
      expect(
        planStrandedReservationRecovery(
          row({ status: 'PENDING', provider, providerMode }),
          now,
        ),
      ).toEqual({ kind: 'expire' });
    },
  );

  it('does not expire an unverifiable attempt still inside its window', () => {
    expect(
      planStrandedReservationRecovery(
        row({
          status: 'REQUIRES_ACTION',
          provider: 'BANK_TRANSFER',
          expiresAt: new Date(now.getTime() - 1000),
        }),
        now,
      ).kind,
    ).toBe('skip');
  });

  it('selects only actionable rows, oldest first, with a bounded batch', async () => {
    const $queryRaw = jest.fn().mockResolvedValue([]);
    await findStrandedCheckoutReservations({ $queryRaw } as any, now, 10_000);
    const sql = $queryRaw.mock.calls[0][0];
    const text = sql.strings.join('?');
    expect(text).toContain(
      `cs.status IN ('PENDING_PAYMENT', 'PAYMENT_PROCESSING')`,
    );
    expect(text).toContain(`ir.status = 'RESERVED'`);
    expect(text).toContain('ORDER BY cs."expiresAt" ASC');
    expect(sql.values).toContain(200);
    expect(sql.values).not.toContain('PAID');
  });

  it('dispatches each row once and reports failures without stopping', async () => {
    const service = Object.create(PaymentService.prototype) as any;
    service.prisma = {
      $queryRaw: jest
        .fn()
        .mockResolvedValue([
          row({ reference: 'A', status: 'EXPIRED' }),
          row({ reference: 'B', status: 'PENDING', provider: 'BANK_TRANSFER' }),
          row({ reference: 'C', status: 'FAILED' }),
        ]),
    };
    service.releaseUnifiedCheckoutAttempt = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('deadlock'));
    service.applyAttemptStatus = jest.fn().mockResolvedValue({});
    const result = await service.recoverStrandedCheckoutReservations(50, now);
    expect(result).toEqual({
      scanned: 3,
      released: 1,
      expired: 1,
      failed: [{ reference: 'C', reason: 'deadlock' }],
    });
    expect(service.releaseUnifiedCheckoutAttempt).toHaveBeenCalledWith(
      'A',
      '',
      { reason: 'ATTEMPT_EXPIRED' },
    );
    expect(service.applyAttemptStatus).toHaveBeenCalledWith(
      'B',
      '',
      'EXPIRED',
      'reconcile',
      expect.objectContaining({
        eventPayload: { reason: 'STRANDED_RESERVATION_RECOVERY' },
      }),
    );
  });
});

describe('checkout offer rule (CYCLE-E-E05-02)', () => {
  const collection = (overrides: Record<string, unknown> = {}) => ({
    collection: {
      isAvailableInStore: true,
      status: CollectionStatus.PUBLISHED,
      deletedAt: null,
      ...overrides,
    },
  });

  it('accepts a published product with no collection', () => {
    expect(
      isOfferedForCheckout({
        publicationStatus: CollectionStatus.PUBLISHED,
        collections: [],
      }),
    ).toBe(true);
  });

  it.each([
    CollectionStatus.DRAFT,
    CollectionStatus.IN_REVIEW,
    CollectionStatus.REMOVED,
    CollectionStatus.ARCHIVED,
  ])(
    'refuses a %s product even when isActive was left true',
    (publicationStatus) => {
      expect(isOfferedForCheckout({ publicationStatus, collections: [] })).toBe(
        false,
      );
    },
  );

  it('refuses once every collection is withdrawn, deleted or unpublished', () => {
    expect(
      isOfferedForCheckout({
        publicationStatus: CollectionStatus.PUBLISHED,
        collections: [
          collection({ isAvailableInStore: false }),
          collection({ deletedAt: new Date() }),
          collection({ status: CollectionStatus.DRAFT }),
        ],
      }),
    ).toBe(false);
  });

  it('accepts while at least one collection still offers it', () => {
    expect(
      isOfferedForCheckout({
        publicationStatus: CollectionStatus.PUBLISHED,
        collections: [collection({ isAvailableInStore: false }), collection()],
      }),
    ).toBe(true);
  });
});

describe('checkout line eligibility (CYCLE-E-E05-01, E05-02)', () => {
  const cartRow = (
    product: Record<string, unknown> = {},
    owner: Record<string, unknown> = {},
  ) => ({
    id: 'cart-1',
    quantity: 1,
    selectedSize: null,
    selectedColor: null,
    sizingMode: null,
    requiredMeasurementKeys: [],
    sizeFitData: null,
    sizeRecommendationSnapshot: null,
    product: {
      id: 'product-1',
      brandId: 'brand-1',
      name: 'Shirt',
      thumbnail: null,
      currency: 'NGN',
      price: 1000,
      salePrice: null,
      saleStartAt: null,
      saleEndAt: null,
      isActive: true,
      deletedAt: null,
      standardCheckoutEnabled: true,
      sizes: [],
      colors: [],
      totalStock: 5,
      sizeStock: null,
      trackInventory: true,
      allowBackorders: false,
      sizingMode: null,
      customMeasurementKeys: [],
      publicationStatus: CollectionStatus.PUBLISHED,
      collections: [],
      brand: {
        ownerId: 'owner-1',
        isStoreOpen: true,
        verificationStatus: 'APPROVED',
        owner: {
          status: UserStatus.ACTIVE,
          adminSuspendedReason: null,
          ...owner,
        },
      },
      variants: [],
      ...product,
    },
  });
  const drafts = (item: unknown) => {
    const service = Object.create(PaymentService.prototype) as any;
    service.prisma = {
      cartItem: { findMany: jest.fn().mockResolvedValue([item]) },
    };
    return service.loadUnifiedStandardLineDrafts('buyer-1');
  };

  it('prices a line for a brand in good standing', async () => {
    await expect(drafts(cartRow())).resolves.toEqual([
      expect.objectContaining({
        productId: 'product-1',
        unitPrice: 1000,
        reserveInventory: true,
      }),
    ]);
  });

  it.each([
    [UserStatus.SUSPENDED, 'Policy violation'],
    [UserStatus.DEACTIVATED, 'USER_SELF_DELETE'],
  ])('refuses a new purchase while the owner is %s', async (status, reason) => {
    await expect(
      drafts(cartRow({}, { status, adminSuspendedReason: reason })),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('does not let a stranger stop sales with a login lockout', async () => {
    await expect(
      drafts(
        cartRow(
          {},
          {
            status: UserStatus.SUSPENDED,
            adminSuspendedReason: LOGIN_LOCKOUT_SUSPENSION_REASON,
          },
        ),
      ),
    ).resolves.toHaveLength(1);
  });

  it('refuses a product whose only collection was withdrawn from the store', async () => {
    await expect(
      drafts(
        cartRow({
          collections: [
            {
              collection: {
                isAvailableInStore: false,
                status: 'PUBLISHED',
                deletedAt: null,
              },
            },
          ],
        }),
      ),
    ).rejects.toThrow('Product is no longer available');
  });
});
