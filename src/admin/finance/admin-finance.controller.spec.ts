import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { ROLES_KEY } from 'src/auth/decorator/roles.decorator';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guard/role.guard';
import { ADMIN_PERMISSIONS } from '../constants/permissions';
import { ADMIN_PERMISSIONS_KEY } from '../decorators/require-permissions.decorator';
import { AdminPermissionGuard } from '../guards/admin-permission.guard';
import { AdminFinanceController } from './admin-finance.controller';

describe('AdminFinanceController — Late Capture Recovery routes & authorization', () => {
  const buildController = () => {
    const financeService: any = {
      getProviderFeeEvidence: jest.fn().mockResolvedValue({ actionPerformed: false }),
      listLateCaptureRecoveries: jest.fn().mockResolvedValue([]),
      getLateCaptureRecovery: jest.fn().mockResolvedValue({ id: 'rec-1' }),
      refundLateCaptureRecovery: jest
        .fn()
        .mockResolvedValue({ id: 'rec-1', status: 'REFUNDED' }),
      pollLateCaptureRecoveryRefund: jest
        .fn()
        .mockResolvedValue({ id: 'rec-1', status: 'REFUNDED' }),
      reconcileLateCaptureRecoveryToPaid: jest
        .fn()
        .mockResolvedValue({ id: 'rec-1', status: 'RECONCILED_PAID' }),
    };
    const controller = new AdminFinanceController(financeService);
    return { controller, financeService };
  };

  it('enforces JwtAuthGuard, RolesGuard, AdminPermissionGuard and SuperAdmin/Admin roles at controller level', () => {
    const guards = Reflect.getMetadata('__guards__', AdminFinanceController);
    expect(guards).toEqual(
      expect.arrayContaining([JwtAuthGuard, RolesGuard, AdminPermissionGuard]),
    );
    const roles = Reflect.getMetadata(ROLES_KEY, AdminFinanceController);
    expect(roles).toEqual(expect.arrayContaining([Role.SuperAdmin, Role.Admin]));
  });

  it('requires PAYOUTS_PROCESS for read-only provider fee evidence and delegates exact reference', async () => {
    const {controller, financeService}=buildController();
    expect(new Reflector().get(ADMIN_PERMISSIONS_KEY,controller.getProviderFeeEvidence)).toEqual([ADMIN_PERMISSIONS.PAYOUTS_PROCESS]);
    await expect(controller.getProviderFeeEvidence('TH-UC-example-1')).resolves.toEqual({actionPerformed:false});
    expect(financeService.getProviderFeeEvidence).toHaveBeenCalledWith('TH-UC-example-1');
  });

  it('requires PAYOUTS_READ for reads and PAYOUTS_PROCESS for refund/poll/reconcile mutations and delegates actorId', async () => {
    const reflector = new Reflector();
    const { controller, financeService } = buildController();

    expect(
      reflector.get(ADMIN_PERMISSIONS_KEY, controller.listLateCaptures),
    ).toEqual([ADMIN_PERMISSIONS.PAYOUTS_READ]);
    expect(
      reflector.get(ADMIN_PERMISSIONS_KEY, controller.getLateCapture),
    ).toEqual([ADMIN_PERMISSIONS.PAYOUTS_READ]);
    expect(
      reflector.get(ADMIN_PERMISSIONS_KEY, controller.refundLateCapture),
    ).toEqual([ADMIN_PERMISSIONS.PAYOUTS_PROCESS]);
    expect(
      reflector.get(ADMIN_PERMISSIONS_KEY, controller.pollLateCaptureRefund),
    ).toEqual([ADMIN_PERMISSIONS.PAYOUTS_PROCESS]);
    expect(
      reflector.get(ADMIN_PERMISSIONS_KEY, controller.reconcileLateCapture),
    ).toEqual([ADMIN_PERMISSIONS.PAYOUTS_PROCESS]);

    const req = { user: { id: 'admin-99' } } as any;
    await controller.listLateCaptures('DETECTED', 'PAYSTACK', 'TH-1', '25');
    expect(financeService.listLateCaptureRecoveries).toHaveBeenCalledWith({
      status: 'DETECTED',
      gateway: 'PAYSTACK',
      q: 'TH-1',
      take: 25,
    });

    await controller.refundLateCapture(
      'rec-1',
      { reason: 'Customer opted out' },
      req,
    );
    expect(financeService.refundLateCaptureRecovery).toHaveBeenCalledWith(
      'rec-1',
      'admin-99',
      req,
      { reason: 'Customer opted out' },
    );

    await controller.pollLateCaptureRefund('rec-1', req);
    expect(financeService.pollLateCaptureRecoveryRefund).toHaveBeenCalledWith(
      'rec-1',
      'admin-99',
      req,
    );

    await controller.reconcileLateCapture(
      'rec-1',
      { note: 'Intent valid' },
      req,
    );
    expect(financeService.reconcileLateCaptureRecoveryToPaid).toHaveBeenCalledWith(
      'rec-1',
      'admin-99',
      req,
      { note: 'Intent valid' },
    );
  });
  it('requires finance processing permission for the read-only legacy fee preview', async () => {
    const service = { previewLegacyBuyerFeeReconciliation: jest.fn().mockResolvedValue({ actionPerformed: false }) };
    const controller = new AdminFinanceController(service as never);
    expect(new Reflector().get(ADMIN_PERMISSIONS_KEY, controller.previewLegacyBuyerFeeReconciliation)).toEqual([ADMIN_PERMISSIONS.PAYOUTS_PROCESS]);
    expect(await controller.previewLegacyBuyerFeeReconciliation('reference-1')).toEqual({actionPerformed: false});
    expect(service.previewLegacyBuyerFeeReconciliation).toHaveBeenCalledWith('reference-1');
  });
  it('requires finance processing permission and forwards the exact operator-bound approval', async () => {
    const financeService={reconcileLegacyBuyerFee:jest.fn().mockResolvedValue({status:'PAID'})};
    const controller=new AdminFinanceController(financeService as never);
    expect(new Reflector().get(ADMIN_PERMISSIONS_KEY,controller.reconcileLegacyBuyerFee)).toEqual([ADMIN_PERMISSIONS.PAYOUTS_PROCESS]);
    const req={user:{id:'operator-1'}} as any;
    const dto={expectedReference:'reference-1',expectedTransactionId:'provider-1',expectedGrossMinor:9908630,expectedFeeMinor:158630,reason:'Verified provider evidence'};
    await controller.reconcileLegacyBuyerFee('reference-1',dto,req);
    expect(financeService.reconcileLegacyBuyerFee).toHaveBeenCalledWith('reference-1','operator-1',req,dto);
  });
});
