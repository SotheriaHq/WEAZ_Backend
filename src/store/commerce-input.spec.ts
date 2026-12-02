import { BadRequestException, type PipeTransform } from '@nestjs/common';
import { createGlobalValidationPipes } from '../common/pipes/global-validation.pipe';
import { Prisma } from '@prisma/client';
import { StoreService } from './store.service';
import { CollectionsService } from '../collections/collections.service';
import { IdempotencyInterceptor } from '../common/interceptors/idempotency.interceptor';
import { PaginationDto } from '../upload/dto/pagination.dto';
import { AddToCartDto, UpdateCartItemDto } from './dto/cart.dto';
import { CreateProductDto, UpdateProductDto } from './dto/create-product.dto';
import { validateProductCommercialInput } from './product-commercial-input';
import { InitializeUnifiedCheckoutDto } from '../payment/payment.types';
import { UpdateSettlementPolicyDto } from '../admin/finance/settlement-policy.dto';
import { BulkDeleteProductsDto } from './dto/bulk-product-actions.dto';
import {
  MAX_REQUEST_NESTING,
  sanitizeRequestInput,
} from '../common/utils/input-sanitizer';
import { commerceAmount } from '../common/pricing/commerce-amount';
import { ApplyTemplateDto } from '../collections/dto/collection-products.dto';

// The production validation pipe (after input sanitization).
const pipe: PipeTransform = createGlobalValidationPipes({ warn: () => undefined, error: () => undefined })[1];
const body = (metatype: new () => object, input: object) =>
  pipe.transform(sanitizeRequestInput(input), { type: 'body', metatype });
const id = '10ad3ac1-5c0f-45ed-9f54-2346b0f816d1';

describe('commerce input contracts', () => {
  it.each([1, 2])(
    'checks every collection template target in the transaction (%i matched)',
    async (count) => {
      const service = Object.create(CollectionsService.prototype);
      const updateMany = jest.fn().mockResolvedValue({ count });
      service.assertOwner = jest
        .fn()
        .mockResolvedValue({ ownerId: 'brand-owner' });
      service.recalculateCollectionPriceRange = jest.fn();
      service.prisma = {
        storeCollectionProduct: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ productId: 'a' }, { productId: 'b' }]),
        },
        $transaction: (work: Function) => work({ product: { updateMany } }),
      };
      const result = service.applyTemplateToCollectionProducts(id, 'manager', {
        basePrice: 20,
      });
      if (count === 2) await expect(result).resolves.toEqual({ success: true });
      else {
        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        expect(service.recalculateCollectionPriceRange).not.toHaveBeenCalled();
      }
      expect(updateMany.mock.calls[0][0].where).toMatchObject({
        brand: { ownerId: 'brand-owner' },
        collections: { some: { collectionId: id } },
        AND: [
          { OR: [{ salePrice: null }, { salePrice: { lte: 20 } }] },
          { OR: [{ costPerItem: null }, { costPerItem: { lte: 20 } }] },
        ],
      });
    },
  );
  it.each([undefined, 1, '2', 99])(
    'retains supported bag quantities (%p)',
    async (quantity) => {
      const input =
        quantity === undefined
          ? { productId: id }
          : { productId: id, quantity };
      expect((await body(AddToCartDto, input)).quantity).toBe(
        Number(quantity ?? 1),
      );
    },
  );
  it.each(
    [
      -1,
      0,
      1.5,
      100,
      null,
      true,
      [2],
      {},
      '',
      '1e1',
      Number.MAX_SAFE_INTEGER,
    ].map((value) => ({ value })),
  )(
    'rejects invalid cart create and update quantity $value',
    async ({ value: quantity }) => {
      await expect(
        body(AddToCartDto, { productId: id, quantity }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        body(UpdateCartItemDto, { quantity }),
      ).rejects.toBeInstanceOf(BadRequestException);
      const service = Object.create(StoreService.prototype) as StoreService;
      await expect(
        service.addToCart(id, { productId: id, quantity: quantity as number }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.updateCartItem(id, id, { quantity: quantity as number }),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  it.each([
    { price: -1 },
    { price: 100000000 },
    { salePrice: 1.001 },
    { totalStock: 0.5 },
    { lowStockThreshold: -1 },
    { sizeStock: { M: -1 } },
    { variants: [{ stock: 2147483647 }, { stock: 1 }] },
    { variants: [{ price: Infinity }] },
  ])('rejects invalid catalogue writes %p', (input) => {
    expect(() => validateProductCommercialInput(input)).toThrow(
      BadRequestException,
    );
  });
  it('accepts zero stock and the actual storage limits', () => {
    expect(() =>
      validateProductCommercialInput({
        price: 99999999.99,
        sizeStock: { S: 0 },
        variants: [{ stock: 2147483647, price: 0 }],
        lowStockThreshold: 0,
      }),
    ).not.toThrow();
    expect(commerceAmount(new Prisma.Decimal('0.10').times(3))).toBe(0.3);
    expect(() =>
      commerceAmount(new Prisma.Decimal('99999999.99').plus('.01')),
    ).toThrow(BadRequestException);
  });
  it('validates a collection template price', async () => {
    await expect(
      body(ApplyTemplateDto, { basePrice: -1 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(
      (await body(ApplyTemplateDto, { basePrice: '49.95' })).basePrice,
    ).toBe(49.95);
  });

  it.each([
    'role',
    'brandId',
    'ownerId',
    'balance',
    'paymentStatus',
    'approvalStatus',
    'commissionRate',
  ])('rejects protected property %s', async (field) => {
    await expect(
      body(UpdateProductDto, { [field]: id }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      body(CreateProductDto, {
        name: 'Dress',
        variants: [{ stock: 1, [field]: id }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
  it('preserves false booleans from forms on product, bulk and administrative edits', async () => {
    expect((await body(UpdateProductDto, { isActive: 'false' })).isActive).toBe(
      false,
    );
    expect(
      (
        await body(BulkDeleteProductsDto, {
          productIds: [id],
          cancelPendingOrders: 'false',
        })
      ).cancelPendingOrders,
    ).toBe(false);
    expect(
      (await body(UpdateSettlementPolicyDto, { isDefault: 'false' })).isDefault,
    ).toBe(false);
    await expect(
      body(UpdateSettlementPolicyDto, { updatedById: id }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
  const address = {
    firstName: 'Ada',
    lastName: 'Eze',
    street: '10 Broad St',
    city: 'Lagos',
    state: 'Lagos',
    country: 'Nigeria',
    phone: '+2348030000000',
  };
  const checkout = {
    customerName: 'Ada Eze',
    email: 'ada@example.test',
    shippingAddress: address,
    contactInfo: { phone: address.phone },
    paymentMethod: 'PAYSTACK',
  };
  it.each([
    'price',
    'subtotal',
    'discount',
    'exchangeRate',
    'currency',
    'paymentStatus',
  ])('rejects unauthorized checkout field %s', async (key) => {
    await expect(
      body(InitializeUnifiedCheckoutDto, { ...checkout, [key]: 1 }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
  it('requires both checkout subdocuments', async () => {
    await expect(
      body(InitializeUnifiedCheckoutDto, checkout),
    ).resolves.toBeDefined();
    for (const key of ['shippingAddress', 'contactInfo']) {
      await expect(
        body(InitializeUnifiedCheckoutDto, { ...checkout, [key]: null }),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
  });
  it('enforces the nesting boundary for objects and arrays', () => {
    let value: unknown = 'a';
    for (let i = 0; i < MAX_REQUEST_NESTING; i++)
      value = i % 2 ? [value] : { field: value };
    expect(() => sanitizeRequestInput(value)).not.toThrow();
    expect(() => sanitizeRequestInput([value])).toThrow(BadRequestException);
  });
  it('retains the maximum supported bulk size and rejects the next element', async () => {
    const productIds = Array(100).fill(id);
    await expect(
      body(BulkDeleteProductsDto, { productIds }),
    ).resolves.toBeDefined();
    await expect(
      body(BulkDeleteProductsDto, { productIds: [...productIds, id] }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects excessive nesting before an idempotency lookup or handler runs', () => {
    let nested: unknown = 'leaf';
    for (let i = 0; i <= MAX_REQUEST_NESTING; i++) nested = [nested];
    const req = {
      user: { id },
      headers: { 'idempotency-key': 'fixture' },
      body: nested,
    };
    const context = {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
    };
    const next = { handle: jest.fn() };
    expect(() =>
      new IdempotencyInterceptor({} as any).intercept(context as any, next),
    ).toThrow(BadRequestException);
    expect(next.handle).not.toHaveBeenCalled();
  });

  it('applies pagination limits to query strings before a database query', async () => {
    const metadata = { type: 'query' as const, metatype: PaginationDto };
    expect((await pipe.transform({ limit: '50' }, metadata)).limit).toBe(50);
    for (const limit of ['0', '-1', '1.2', '51', ['1', '2']]) {
      await expect(pipe.transform({ limit }, metadata)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
  });
});
