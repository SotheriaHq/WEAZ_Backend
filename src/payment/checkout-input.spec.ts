import { BadRequestException } from '@nestjs/common';
import { PaymentMethod, Prisma } from '@prisma/client';
import { PaymentService } from './payment.service';
import { paymentRequestSnapshot } from './payment-request-snapshot';

const product = {
  id: 'product',
  name: 'Dress',
  sizes: [],
  colors: [],
  variants: [],
  brandId: 'brand',
  currency: 'NGN',
  brand: {
    ownerId: 'owner',
    isStoreOpen: true,
    verificationStatus: 'APPROVED',
    owner: { status: 'ACTIVE', adminSuspendedReason: null },
  },
  publicationStatus: 'PUBLISHED',
  collections: [],
  isActive: true,
  price: new Prisma.Decimal(100),
  salePrice: new Prisma.Decimal(75),
};
const row = { id: 'item', product, quantity: 2 };
const address = {
  firstName: 'Ada',
  lastName: 'Eze',
  street: '10 Broad St',
  city: 'Lagos',
  state: 'Lagos',
  country: 'Nigeria',
  phone: '+2348030000000',
};
const dto = {
  customerName: 'Ada Eze',
  email: 'ada@example.test',
  shippingAddress: address,
  contactInfo: { phone: address.phone },
  paymentMethod: PaymentMethod.PAYSTACK,
  idempotencyKey: 'checkout-test',
  paymentData: {
    email: 'ada@example.test',
    phone: address.phone,
    consentAccepted: true,
    billingSameAsShipping: true,
    channel: 'CARD',
  },
};

function fixture(lines: unknown[]) {
  const prisma = {
    cartItem: { findMany: jest.fn().mockResolvedValue(lines) },
    checkoutSession: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(),
  };
  const fx = { quoteAndPersist: jest.fn() };
  const service = new PaymentService(
    prisma as any,
    fx as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  jest
    .spyOn(service as any, 'resolveCallbackBaseUrl')
    .mockReturnValue('https://example.test/');
  jest
    .spyOn(service as any, 'withUnifiedCheckoutInitializationLock')
    .mockImplementation((_user, _correlation, work: () => unknown) => work());
  jest
    .spyOn(service as any, 'loadUnifiedCustomLineDrafts')
    .mockResolvedValue({ lines: [], blocked: [] });
  return { service, prisma, fx };
}

describe('unified checkout commercial boundaries', () => {
  it.each([
    PaymentMethod.PAYSTACK,
    PaymentMethod.FLUTTERWAVE,
    PaymentMethod.BANK_TRANSFER,
  ])('stores only documented nested fields for %s', (method) => {
    const snapshot = paymentRequestSnapshot(method, {
      email: dto.email,
      grandTotal: 1,
      bankAccount: { bankCode: '123', extra: 'omit' },
      savedCardDisplay: { last4: '5678', extra: 'omit' },
      senderName: 'Ada',
      legalAcceptances: [
        { documentKey: 'PAYMENT_POLICY', version: '1', extra: 'omit' },
      ],
      billingAddress: {
        street: '10 Broad St',
        extra: 'omit',
        city: { extra: 'omit' },
      },
    });
    expect(snapshot).toMatchObject({
      email: dto.email,
      billingAddress: { street: '10 Broad St' },
    });
    expect(snapshot).not.toHaveProperty('grandTotal');
    expect(JSON.stringify(snapshot)).not.toContain('omit');
    if (method === PaymentMethod.PAYSTACK)
      expect(snapshot.savedCardDisplay).toEqual({ last4: '5678' });
    if (method === PaymentMethod.FLUTTERWAVE)
      expect(snapshot.bankAccount).toEqual({ bankCode: '123' });
    if (method === PaymentMethod.BANK_TRANSFER)
      expect(snapshot.senderName).toBe('Ada');
  });
  it('prices from the current stored sale, then uses the selected variant price', async () => {
    const variant = {
      id: 'variant',
      size: 'M',
      color: null,
      price: new Prisma.Decimal(85),
    };
    const { service } = fixture([
      { ...row, price: 1, total: 2 },
      {
        ...row,
        selectedSize: 'M',
        product: { ...product, sizes: ['M'], variants: [variant] },
      },
    ]);
    const lines = await service['loadUnifiedStandardLineDrafts']('buyer');
    expect(lines.map((line) => [line.unitPrice, line.lineTotal])).toEqual([
      [75, 150],
      [85, 170],
    ]);
  });
  it.each([
    { name: 'empty bag', lines: [] },
    { name: 'invalid mixed bag', lines: [row, { ...row, quantity: 0 }] },
    { name: 'fractional line', lines: [{ ...row, quantity: 1.5 }] },
    {
      name: 'line overflow',
      lines: [
        { ...row, product: { ...product, price: 99999999, salePrice: null } },
      ],
    },
    {
      name: 'sum overflow',
      lines: Array(2).fill({
        ...row,
        quantity: 1,
        product: { ...product, price: 60000000, salePrice: null },
      }),
    },
    {
      name: 'mixed currencies',
      lines: [row, { ...row, product: { ...product, currency: 'USD' } }],
    },
  ])('rejects $name before financial writes', async ({ lines }) => {
    const { service, prisma, fx } = fixture(lines);
    await expect(
      service.initializeUnifiedCheckout(dto, 'buyer'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.cartItem.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(fx.quoteAndPersist).not.toHaveBeenCalled();
  });
  it.each([
    { price: 4_999_999, shipping: 1, allowed: true },
    { price: 4_999_999.01, shipping: 1, allowed: false },
    { price: 5_000_000.01, shipping: 0, allowed: false },
  ])(
    'enforces the inclusive final NGN ceiling with shipping: %p',
    async ({ price, shipping, allowed }) => {
      const { service, fx, prisma } = fixture([
        {
          ...row,
          quantity: 1,
          product: { ...product, price, salePrice: null },
        },
      ]);
      jest
        .spyOn(service as any, 'resolveShippingCostForState')
        .mockReturnValue(shipping);
      jest
        .spyOn(service as any, 'resolveCardValidationSessionForInitialize')
        .mockResolvedValue(null);
      const reachedQuote = new Error('fixture quote boundary');
      fx.quoteAndPersist.mockRejectedValue(reachedQuote);
      const checkout = service.initializeUnifiedCheckout(dto, 'buyer');
      if (allowed) {
        await expect(checkout).rejects.toBe(reachedQuote);
        expect(fx.quoteAndPersist).toHaveBeenCalledWith(
          expect.objectContaining({ amount: 5_000_000 }),
        );
      } else {
        await expect(checkout).rejects.toMatchObject({
          response: { code: 'CHECKOUT_TOTAL_LIMIT_EXCEEDED' },
        });
        expect(fx.quoteAndPersist).not.toHaveBeenCalled();
      }
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );

  it('accepts affirmative consent and distinguishes a textual false from true', () => {
    const { service } = fixture([]);
    const prepare = (patch: object) =>
      service.preparePaymentGatewayRequest(PaymentMethod.PAYSTACK, {
        ...dto.paymentData,
        ...patch,
      });
    expect(prepare({ saveNewCard: 'false' }).saveNewCard).toBe(false);
    expect(() => prepare({ consentAccepted: 'false' })).toThrow(
      BadRequestException,
    );
    expect(() => prepare({ consentAccepted: 1 })).toThrow(BadRequestException);
  });
});
