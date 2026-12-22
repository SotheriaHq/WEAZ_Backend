import { CustomOrderDisputeResolution } from '@prisma/client';
import type { Request } from 'express';
import { CustomOrderAdminController } from './custom-order-admin.controller';

describe('Custom dispute refund capability', () => {
  it.each([
    ['SuperAdmin', [], false],
    ['Admin', ['disputes.resolve'], false],
    ['Admin', ['disputes.resolve', 'disputes.refund'], true],
  ] as const)('aligns detail and the write gate for %s with %j', async (role, grants, expected) => {
    const getDispute = jest.fn().mockResolvedValue({ data: { claimedByAdminId: 'admin-1' } });
    const proposeResolution = jest.fn().mockResolvedValue({ data: {} });
    const controller = new CustomOrderAdminController({} as never, { getDispute, proposeResolution } as never);
    const req = { user: { id: 'admin-1', role, permissions: [...grants] } } as unknown as Request & { user: { id: string; permissions: string[] } };
    const read = await controller.getQueuedDispute('case-1', req);
    expect(read.data.viewerCapabilities).toEqual({ isClaimOwner: true, canRefund: expected });
    const dto = { resolution: CustomOrderDisputeResolution.CANCEL_AND_REFUND };
    await controller.proposeDisputeResolution('case-1', req, dto);
    expect(proposeResolution).toHaveBeenCalledWith('case-1', 'admin-1', dto, { canRefund: expected });
    const otherReq = { user: { id: 'other-admin', permissions: [...grants] } } as unknown as typeof req;
    const other = await controller.getQueuedDispute('case-1', otherReq);
    expect(other.data.viewerCapabilities.isClaimOwner).toBe(false);
  });
});
