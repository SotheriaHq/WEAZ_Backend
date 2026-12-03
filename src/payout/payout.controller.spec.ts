import { Test, TestingModule } from '@nestjs/testing';
import { PayoutController } from './payout.controller';
import { PayoutService } from './payout.service';
import { BrandPermissionService } from 'src/brands/permissions/brand-permission.service';
import { BRAND_PERMISSIONS } from 'src/brands/permissions/brand-permissions';
import { BrandBalanceService } from 'src/finance/brand-balance.service';

describe('PayoutController', () => {
  let controller: PayoutController;
  let payoutService: any;
  let brandPermissionService: any;
  let brandBalanceService: any;

  beforeEach(async () => {
    payoutService = {
      findAll: jest.fn(),
      getOverview: jest.fn(),
      listIncomingTransactions: jest.fn(),
      listHeldFunds: jest.fn(),
      requestPayout: jest.fn(),
      assertBrandOwnership: jest.fn(),
    };
    brandPermissionService = {
      assertPermission: jest.fn(),
    };
    // The brand's debt statement is served from this controller, so the
    // balance service is now one of its dependencies.
    brandBalanceService = {
      getStatement: jest.fn(),
      getDebtSnapshot: jest.fn(),
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [PayoutController],
      providers: [
        { provide: PayoutService, useValue: payoutService },
        { provide: BrandPermissionService, useValue: brandPermissionService },
        { provide: BrandBalanceService, useValue: brandBalanceService },
      ],
    }).compile();

    controller = module.get<PayoutController>(PayoutController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('allows payout overview with payouts.read', async () => {
    payoutService.getOverview.mockResolvedValue({ availableBalance: 1000 });

    await expect(
      controller.getOverview('brand_1', { user: { id: 'staff_1' } }),
    ).resolves.toEqual({ availableBalance: 1000 });

    expect(brandPermissionService.assertPermission).toHaveBeenCalledWith(
      'staff_1',
      'brand_1',
      BRAND_PERMISSIONS.PAYOUTS_READ,
    );
  });

  it('keeps payout requests owner-only', async () => {
    payoutService.requestPayout.mockResolvedValue({ id: 'payout_1' });

    await controller.requestPayout(
      'brand_1',
      { amount: 5000 },
      { user: { id: 'owner_1' } },
    );

    expect(payoutService.assertBrandOwnership).toHaveBeenCalledWith(
      'brand_1',
      'owner_1',
    );
    expect(payoutService.requestPayout).toHaveBeenCalledWith(
      'brand_1',
      5000,
      'owner_1',
    );
    expect(brandPermissionService.assertPermission).not.toHaveBeenCalled();
  });

  it('keeps failed-payout cancellation owner-only and forwards request context', async () => {
    payoutService.cancelFailedPayout = jest
      .fn()
      .mockResolvedValue({ id: 'payout_1', status: 'REJECTED' });
    const req = { user: { id: 'owner_1' }, headers: {}, socket: {} };

    await controller.cancelFailedPayout('brand_1', 'payout_1', req);

    expect(payoutService.assertBrandOwnership).toHaveBeenCalledWith(
      'brand_1',
      'owner_1',
    );
    expect(payoutService.cancelFailedPayout).toHaveBeenCalledWith(
      'brand_1',
      'payout_1',
      'owner_1',
      req,
    );
  });
});
