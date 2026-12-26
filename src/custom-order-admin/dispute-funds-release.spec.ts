import {
  BadRequestException,
  ConflictException,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AdminAuditAction, Role } from '@prisma/client';
import { AdminPermissionGuard } from 'src/admin/guards/admin-permission.guard';
import {
  ADMIN_PERMISSIONS,
  DEFAULT_ADMIN_PERMISSIONS,
  SUPERADMIN_ONLY_PERMISSIONS,
} from 'src/admin/constants/permissions';
import { classifyAdaptiveAction } from 'src/auth/access/adaptive-action-policy';
import { CustomOrderAdminController } from './custom-order-admin.controller';
import { CustomOrderAdminService } from './custom-order-admin.service';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const DISPUTE_ID = '22222222-2222-4222-8222-222222222222';
const ADMIN_ID = '33333333-3333-4333-8333-333333333333';
const REASON = 'Evidence reviewed; the brand delivered as agreed.';

describe('Releasing funds frozen by an open dispute', () => {
  describe('endpoint permission', () => {
    const guard = new AdminPermissionGuard(new Reflector());
    const contextFor = (user: Record<string, unknown>) =>
      ({
        getHandler: () =>
          CustomOrderAdminController.prototype.releaseDisputeFrozenFunds,
        getClass: () => CustomOrderAdminController,
        switchToHttp: () => ({
          getRequest: () => ({ user, method: 'POST', url: '/admin' }),
        }),
      }) as unknown as ExecutionContext;

    it('requires the dedicated permission on the route', () => {
      expect(
        new Reflector().get(
          'admin_permissions',
          CustomOrderAdminController.prototype.releaseDisputeFrozenFunds,
        ),
      ).toEqual([ADMIN_PERMISSIONS.FINANCE_DISPUTE_FUNDS_RELEASE]);
    });

    it('lets a SuperAdmin through without a grant', () => {
      expect(
        guard.canActivate(contextFor({ id: ADMIN_ID, role: Role.SuperAdmin })),
      ).toBe(true);
    });

    it('denies a regular admin without the grant, even with other finance rights', () => {
      expect(() =>
        guard.canActivate(
          contextFor({
            id: ADMIN_ID,
            role: Role.Admin,
            permissions: [
              ADMIN_PERMISSIONS.PAYOUTS_PROCESS,
              ADMIN_PERMISSIONS.DISPUTES_RESOLVE,
              ADMIN_PERMISSIONS.DISPUTES_REFUND,
            ],
          }),
        ),
      ).toThrow(ForbiddenException);
    });

    it('allows a regular admin who was granted the permission', () => {
      expect(
        guard.canActivate(
          contextFor({
            id: ADMIN_ID,
            role: Role.Admin,
            permissions: [ADMIN_PERMISSIONS.FINANCE_DISPUTE_FUNDS_RELEASE],
          }),
        ),
      ).toBe(true);
    });

    it('is grantable to admins but not granted by default', () => {
      expect(SUPERADMIN_ONLY_PERMISSIONS).not.toContain(
        ADMIN_PERMISSIONS.FINANCE_DISPUTE_FUNDS_RELEASE,
      );
      expect(DEFAULT_ADMIN_PERMISSIONS).not.toContain(
        ADMIN_PERMISSIONS.FINANCE_DISPUTE_FUNDS_RELEASE,
      );
    });

    it('is a critical change that needs a fresh security verification', () => {
      expect(
        classifyAdaptiveAction(
          'POST',
          'admin/custom-orders/:id/dispute-funds/release',
          { id: ORDER_ID },
          {
            enrolledMfa: true,
            actorRole: Role.Admin,
            adminPermissions: [ADMIN_PERMISSIONS.FINANCE_DISPUTE_FUNDS_RELEASE],
          },
        ).sensitivity,
      ).toBe('CRITICAL_CHANGE');
    });
  });

  describe('service', () => {
    const build = (options: {
      disputes?: Array<{ id: string; status: string }>;
      existing?: any[];
      frozen?: string | null;
    }) => {
      const create = jest.fn(async ({ data }: any) => ({
        ...data,
        createdAt: new Date('2026-12-26T12:00:00.000Z'),
      }));
      const audit = jest.fn();
      const tx: any = {
        $queryRaw: jest.fn(async (sql: any) => {
          const text = Array.isArray(sql)
            ? sql.join('?')
            : String(sql?.strings?.join('?') ?? '');
          if (text.includes('FOR UPDATE')) {
            return [{ id: ORDER_ID, brandId: 'brand-1', currency: 'NGN' }];
          }
          return options.frozen === null
            ? []
            : [
                {
                  customOrderId: ORDER_ID,
                  amount: options.frozen ?? '55440.00',
                },
              ];
        }),
        customOrderDispute: {
          findMany: jest
            .fn()
            .mockResolvedValue(
              options.disputes ?? [{ id: DISPUTE_ID, status: 'ADMIN_REVIEW' }],
            ),
        },
        customOrderDisputeFundsRelease: {
          findMany: jest.fn().mockResolvedValue(options.existing ?? []),
          create,
        },
        adminAuditLog: { create: audit },
      };
      const prisma: any = {
        $transaction: jest.fn(async (work: any) => work(tx)),
      };
      const service = new CustomOrderAdminService(
        prisma,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      return { service, tx, create, audit };
    };

    it('records who released it, why, for which dispute, and audits it', async () => {
      const { service, create, audit } = build({});
      const result = await service.releaseDisputeFrozenFunds(
        ORDER_ID,
        { reason: `  ${REASON}  ` },
        ADMIN_ID,
      );
      expect(result.data.created).toBe(true);
      expect(create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          customOrderId: ORDER_ID,
          disputeId: DISPUTE_ID,
          releasedById: ADMIN_ID,
          reason: REASON,
          currency: 'NGN',
        }),
      });
      expect(String(create.mock.calls[0][0].data.amount)).toBe('55440');
      expect(audit).toHaveBeenCalledWith({
        data: expect.objectContaining({
          actorUserId: ADMIN_ID,
          action: AdminAuditAction.ADMIN_DISPUTE_FUNDS_RELEASE,
          targetType: 'CustomOrder',
          targetId: ORDER_ID,
          metadata: expect.objectContaining({
            disputeIds: [DISPUTE_ID],
            amount: '55440.00',
            reason: REASON,
          }),
        }),
      });
    });

    it('is idempotent for the same open dispute', async () => {
      const existing = {
        id: 'release-1',
        customOrderId: ORDER_ID,
        disputeId: DISPUTE_ID,
        releasedById: 'someone-else',
        reason: REASON,
        amount: '55440.00',
        currency: 'NGN',
        createdAt: new Date('2026-12-26T10:00:00.000Z'),
      };
      const { service, create, audit } = build({ existing: [existing] });
      const result = await service.releaseDisputeFrozenFunds(
        ORDER_ID,
        { reason: REASON },
        ADMIN_ID,
      );
      expect(result.data).toEqual(
        expect.objectContaining({
          created: false,
          release: expect.objectContaining({
            id: 'release-1',
            releasedById: 'someone-else',
          }),
        }),
      );
      expect(create).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });

    it('refuses when the order has no open dispute', async () => {
      const { service, create } = build({ disputes: [] });
      await expect(
        service.releaseDisputeFrozenFunds(
          ORDER_ID,
          { reason: REASON },
          ADMIN_ID,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(create).not.toHaveBeenCalled();
    });

    it('refuses when nothing is frozen', async () => {
      const { service, create } = build({ frozen: null });
      await expect(
        service.releaseDisputeFrozenFunds(
          ORDER_ID,
          { reason: REASON },
          ADMIN_ID,
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: 'DISPUTE_FUNDS_NOTHING_FROZEN',
        }),
      });
      expect(create).not.toHaveBeenCalled();
    });

    it('shows the frozen amount and who released it on the admin order detail', async () => {
      const prisma: any = {
        $queryRaw: jest
          .fn()
          .mockResolvedValue([{ customOrderId: ORDER_ID, amount: '55440.00' }]),
        user: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { id: ADMIN_ID, username: 'ops', email: 'ops@example.com' },
            ]),
        },
      };
      const service = new CustomOrderAdminService(
        prisma,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      const frozenView = await (service as any).loadDisputeFundsView({
        id: ORDER_ID,
        currency: 'NGN',
        disputes: [{ id: DISPUTE_ID, status: 'ADMIN_REVIEW' }],
        disputeFundsReleases: [],
      });
      expect(frozenView).toEqual(
        expect.objectContaining({
          frozenForDispute: 55440,
          hasActiveDispute: true,
          activeRelease: null,
        }),
      );

      prisma.$queryRaw.mockResolvedValue([]);
      const releasedView = await (service as any).loadDisputeFundsView({
        id: ORDER_ID,
        currency: 'NGN',
        disputes: [{ id: DISPUTE_ID, status: 'ADMIN_REVIEW' }],
        disputeFundsReleases: [
          {
            id: 'release-1',
            disputeId: DISPUTE_ID,
            releasedById: ADMIN_ID,
            reason: REASON,
            amount: '55440.00',
            currency: 'NGN',
            createdAt: new Date('2026-12-26T12:00:00.000Z'),
            revokedAt: null,
          },
        ],
      });
      expect(releasedView.frozenForDispute).toBe(0);
      expect(releasedView.activeRelease).toEqual(
        expect.objectContaining({
          reason: REASON,
          amount: 55440,
          releasedBy: {
            id: ADMIN_ID,
            username: 'ops',
            email: 'ops@example.com',
          },
        }),
      );
    });

    it('requires a real reason', async () => {
      const { service, tx } = build({});
      await expect(
        service.releaseDisputeFrozenFunds(
          ORDER_ID,
          { reason: '  ok  ' },
          ADMIN_ID,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });
  });
});
