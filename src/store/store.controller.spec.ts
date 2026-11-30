import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { INTERCEPTORS_METADATA } from '@nestjs/common/constants';
import { IdempotencyInterceptor } from '../common/interceptors/idempotency.interceptor';
import { StoreController } from './store.controller';
import {
  THROTTLER_LIMIT,
  THROTTLER_TTL,
} from '@nestjs/throttler/dist/throttler.constants';

describe('StoreController', () => {
  it('limits provider-writing payout-account updates to three attempts per minute', () => {
    const handler = StoreController.prototype.updateStorePaymentAccount;
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, handler)).toBe(3);
    expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, handler)).toBe(60000);
  });
  it('applies idempotency to payout-account updates', () => {
    const interceptors =
      Reflect.getMetadata(
        INTERCEPTORS_METADATA,
        StoreController.prototype.updateStorePaymentAccount,
      ) ?? [];

    expect(interceptors).toEqual(
      expect.arrayContaining([IdempotencyInterceptor]),
    );
  });
  it('answers 404 for a product path that is not a product id', async () => {
    const storeService = {
      getProduct: jest.fn().mockResolvedValue({ id: 'ok' }),
      getProductBagStatus: jest.fn().mockResolvedValue({ inBag: false }),
    };
    const controller = Object.assign(
      Object.create(StoreController.prototype) as object,
      { storeService },
    ) as unknown as StoreController;
    const req = { headers: {}, ip: '127.0.0.1' };
    for (const id of ['market', 'not-a-product', '1']) {
      await expect(controller.getProduct(id, req)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(
        controller.getProductBagStatus(id, req),
      ).rejects.toBeInstanceOf(NotFoundException);
    }
    expect(storeService.getProduct).not.toHaveBeenCalled();
    expect(storeService.getProductBagStatus).not.toHaveBeenCalled();
    const id = '6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f';
    await expect(controller.getProduct(id, req)).resolves.toEqual({ id: 'ok' });
    await expect(controller.getProductBagStatus(id, req)).resolves.toEqual({
      inBag: false,
    });
  });
});
