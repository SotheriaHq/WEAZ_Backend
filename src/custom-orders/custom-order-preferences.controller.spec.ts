import { UserType } from '@prisma/client';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { CustomOrderPreferencesController } from './custom-order-preferences.controller';
import { CustomOrdersBuyerController } from './custom-orders-buyer.controller';

describe('GET /custom-orders/preferences/display-chart', () => {
  const saved = {
    statusCode: 200,
    message: 'Display chart preference retrieved',
    data: { displayChartFamily: 'UK', updatedAtMs: 5 },
  };
  const fallback = {
    statusCode: 200,
    message: 'Display chart preference retrieved',
    data: { displayChartFamily: 'HYBRID_UK_NIGERIA', updatedAtMs: 0 },
  };
  const service = {
    getDisplayChartPreference: jest.fn().mockResolvedValue(saved),
    defaultDisplayChartPreference: jest.fn().mockReturnValue(fallback),
  };
  const controller = new CustomOrderPreferencesController(service as any);

  beforeEach(() => jest.clearAllMocks());

  it('answers a brand account with 200 and the default, never the shopper-only 400', async () => {
    await expect(
      controller.getDisplayChartPreference({
        user: { id: 'brand-owner', type: UserType.BRAND },
      } as any),
    ).resolves.toBe(fallback);
    expect(service.getDisplayChartPreference).not.toHaveBeenCalled();
  });

  it("returns a shopper's saved preference", async () => {
    await expect(
      controller.getDisplayChartPreference({
        user: { id: 'shopper', type: UserType.REGULAR },
      } as any),
    ).resolves.toBe(saved);
    expect(service.getDisplayChartPreference).toHaveBeenCalledWith('shopper');
  });

  it('needs sign-in only, and the shopper-only controller no longer owns the read', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, CustomOrderPreferencesController),
    ).toEqual([JwtAuthGuard]);
    expect(
      Reflect.getMetadata(PATH_METADATA, CustomOrderPreferencesController),
    ).toBe('custom-orders');
    expect(
      (CustomOrdersBuyerController.prototype as any).getDisplayChartPreference,
    ).toBeUndefined();
  });
});
