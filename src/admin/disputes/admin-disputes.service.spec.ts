import { ConflictException, ForbiddenException } from '@nestjs/common';
import { AdminDisputeStatus, Role } from '@prisma/client';
import { AdminDisputesService } from './admin-disputes.service';

describe('AdminDisputesService', () => {
  const prisma = {
    dispute: {
      findUnique: jest.fn(),
    },
    $transaction: jest.fn(),
  } as any;

  const service = new AdminDisputesService(prisma);
  const req = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'user-agent': 'jest' },
  } as any;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('blocks non-superadmin claim when dispute is assigned to another admin', async () => {
    prisma.dispute.findUnique.mockResolvedValue({
      id: 'd_1',
      status: AdminDisputeStatus.OPEN,
      assignedToId: 'admin_1',
    });

    await expect(
      service.claim('d_1', 'admin_2', Role.Admin, req),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('requires ownership before non-superadmin update', async () => {
    prisma.dispute.findUnique.mockResolvedValue({
      id: 'd_1',
      status: AdminDisputeStatus.OPEN,
      assignedToId: null,
      resolution: null,
    });

    await expect(
      service.update(
        'd_1',
        { status: AdminDisputeStatus.IN_PROGRESS },
        'admin_1',
        Role.Admin,
        req,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('claims an open dispute and moves it to assigned', async () => {
    prisma.dispute.findUnique.mockResolvedValue({
      id: 'd_1',
      status: AdminDisputeStatus.OPEN,
      assignedToId: null,
    });

    prisma.$transaction.mockImplementation(async (callback: any) =>
      callback({
        dispute: {
          update: jest.fn().mockResolvedValue({
            id: 'd_1',
            status: AdminDisputeStatus.ASSIGNED,
            assignedToId: 'admin_1',
          }),
        },
        adminAuditLog: {
          create: jest.fn().mockResolvedValue(undefined),
        },
      }),
    );

    const result = await service.claim('d_1', 'admin_1', Role.Admin, req);

    expect(result).toEqual({
      id: 'd_1',
      status: AdminDisputeStatus.ASSIGNED,
      assignedToId: 'admin_1',
    });
  });

  it('stores the canonical order id under the shared dispute lock', async () => {
    const orderId = '3f2c1a40-9b7e-4d55-8c11-aa10bb20cc30';
    const actorId = '00000000-0000-4000-8000-000000000001';
    const buyerId = '00000000-0000-4000-8000-000000000002';
    const ownerId = '00000000-0000-4000-8000-000000000003';
    const calls: string[] = [];
    const create = jest.fn().mockImplementation(async () => {
      calls.push('create');
      return { id: 'd_1' };
    });
    const executeRaw = jest.fn().mockImplementation(async () => {
      calls.push('lock');
      return 1;
    });
    prisma.$transaction.mockImplementation(async (callback: any) =>
      callback({
        order: { findUnique: jest.fn().mockResolvedValue({ id: orderId, buyerId, brandId: orderId, brand: { ownerId } }) },
        user: { findMany: jest.fn().mockResolvedValue([{ id: actorId, status: 'ACTIVE', role: Role.Admin }, { id: buyerId, status: 'ACTIVE', role: Role.User }, { id: ownerId, status: 'ACTIVE', role: Role.User }]) },
        $queryRaw: jest.fn().mockResolvedValue([]),
        adminPermissionGrant: { findMany: jest.fn().mockResolvedValue([{ permissionCode: 'disputes.resolve' }]) },
        dispute: { create },
        adminAuditLog: { create: jest.fn().mockResolvedValue(undefined) },
        $executeRaw: executeRaw,
      }),
    );

    await service.create(
      {
        type: 'ORDER',
        reporterId: 'user_1',
        targetType: ' order ',
        targetId: orderId.toUpperCase(),
        description: 'Item never arrived',
      } as any,
      actorId,
      req,
    );

    expect(calls).toEqual(['lock', 'create']);
    expect(executeRaw.mock.calls[0][1]).toBe(`order-dispute-${orderId}`);
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({ targetType: 'ORDER', targetId: orderId }),
    });
  });
});
