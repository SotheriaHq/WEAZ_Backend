import { CustomOrderDisputeService } from './custom-order-dispute.service';
import { CustomOrdersBuyerController } from './custom-orders-buyer.controller';
import { CustomOrderDisputeStatus, CustomOrderDisputeResolution, DisputeConsentParty } from '@prisma/client';

const orderId = 'synthetic-order';
const disputeId = 'synthetic-dispute';
const buyerId = 'synthetic-buyer';
const proposedAt = new Date(Date.now() - 1000);
const expiry = new Date(Date.now() + 60_000);
const baseCase = {
  id: disputeId, customOrderId: orderId, customOrder: { id: orderId, buyerId },
  status: CustomOrderDisputeStatus.AWAITING_PARTY_CONSENT as CustomOrderDisputeStatus,
  proposedAt, proposedResolution: CustomOrderDisputeResolution.MEDIATED_EXTENSION,
  proposalConsentBy: DisputeConsentParty.BUYER, proposalRespondByAt: expiry,
  proposalExtraDays: 1, proposedByAdminId: 'synthetic-staff',
  buyerConsentAt: null, buyerDeclinedAt: null, brandConsentAt: null, brandDeclinedAt: null,
};
function setup(patch = {}) {
  const row = { ...baseCase, ...patch };
  const prisma = { customOrderDispute: {
    findUnique: jest.fn(async () => row),
    updateMany: jest.fn(async () => ({ count: 1 })),
    findUniqueOrThrow: jest.fn(async () => ({ ...row, buyerDeclinedAt: new Date() })),
  } };
  const refund = { initiateRefund: jest.fn() };
  const sideEffects = { enqueueNotification: jest.fn() };
  const service = new CustomOrderDisputeService(prisma as never, refund as never, sideEffects as never);
  const adminDetail = jest.spyOn(service, 'getDispute');
  return { row, prisma, refund, sideEffects, service, adminDetail };
}

describe('buyer consent response scope', () => {
  it('binds the route order and returns party-safe order detail, never admin detail', async () => {
    const partyDetail = { statusCode: 200, data: { id: orderId, disputes: [{ id: disputeId, proposal: { resolution: 'MEDIATED_EXTENSION' } }] } };
    const orders = { getBuyerOrder: jest.fn().mockResolvedValue(partyDetail) };
    const disputes = { recordConsent: jest.fn().mockResolvedValue({ data: { adminNotes: 'not party data', claimedByAdminId: 'staff' } }) };
    const controller = new CustomOrdersBuyerController(orders as never, {} as never, disputes as never);
    const result = await controller.respondToDisputeProposal(orderId, disputeId, { user: { id: buyerId } } as never, { accept: false });
    expect(disputes.recordConsent).toHaveBeenCalledWith(disputeId, 'BUYER', false, buyerId, orderId);
    expect(orders.getBuyerOrder).toHaveBeenCalledWith(buyerId, orderId);
    expect(result).toEqual(partyDetail);
    expect(JSON.stringify(result)).not.toContain('adminNotes');
  });

  it('does not return a detail after a failed or mismatched consent', async () => {
    const orders = { getBuyerOrder: jest.fn() };
    const disputes = { recordConsent: jest.fn().mockRejectedValue(new Error('Dispute not found')) };
    const controller = new CustomOrdersBuyerController(orders as never, {} as never, disputes as never);
    await expect(controller.respondToDisputeProposal('other-order', disputeId, { user: { id: buyerId } } as never, { accept: false })).rejects.toThrow('Dispute not found');
    expect(orders.getBuyerOrder).not.toHaveBeenCalled();
  });

  it('rejects a mismatched order before any update even for the correct buyer', async () => {
    const f = setup();
    await expect(f.service.recordConsent(disputeId, 'BUYER', false, buyerId, 'other-order')).rejects.toThrow('Dispute not found');
    expect(f.prisma.customOrderDispute.updateMany).not.toHaveBeenCalled();
    expect(f.adminDetail).not.toHaveBeenCalled();
  });

  it('rejects another buyer before any update', async () => {
    const f = setup();
    await expect(f.service.recordConsent(disputeId, 'BUYER', false, 'other-buyer', orderId)).rejects.toThrow('CUSTOM_ORDER_DISPUTE_NOT_YOUR_ORDER');
    expect(f.prisma.customOrderDispute.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: CustomOrderDisputeStatus.ADMIN_REVIEW }, 'CUSTOM_ORDER_DISPUTE_NO_OPEN_PROPOSAL'],
    [{ proposalRespondByAt: new Date(0) }, 'CUSTOM_ORDER_DISPUTE_PROPOSAL_EXPIRED'],
    [{ proposalConsentBy: DisputeConsentParty.BRAND }, 'CUSTOM_ORDER_DISPUTE_CONSENT_NOT_REQUIRED'],
  ] as const)('rejects ineligible proposal %j', async (patch, message) => {
    const f = setup(patch);
    await expect(f.service.recordConsent(disputeId, 'BUYER', false, buyerId, orderId)).rejects.toThrow(message);
    expect(f.prisma.customOrderDispute.updateMany).not.toHaveBeenCalled();
  });

  it('records a permitted decline and returns to Admin Review without exposing staff or financial calls', async () => {
    const f = setup();
    await expect(f.service.recordConsent(disputeId, 'BUYER', false, buyerId, orderId)).resolves.toBeUndefined();
    const fence = { id: disputeId, customOrderId: orderId, proposedAt, status: CustomOrderDisputeStatus.AWAITING_PARTY_CONSENT };
    expect(f.prisma.customOrderDispute.updateMany).toHaveBeenNthCalledWith(1, { where: fence, data: { buyerDeclinedAt: expect.any(Date) } });
    expect(f.prisma.customOrderDispute.updateMany).toHaveBeenNthCalledWith(2, { where: fence, data: { status: CustomOrderDisputeStatus.ADMIN_REVIEW } });
    expect(f.adminDetail).not.toHaveBeenCalled();
    expect(f.refund.initiateRefund).not.toHaveBeenCalled();
    expect(f.sideEffects.enqueueNotification).not.toHaveBeenCalled();
  });

  it('rejects a replay after the decline has returned the case to Admin Review', async () => {
    const f = setup();
    f.prisma.customOrderDispute.findUnique
      .mockResolvedValueOnce(f.row)
      .mockResolvedValueOnce({ ...f.row, status: CustomOrderDisputeStatus.ADMIN_REVIEW });
    await f.service.recordConsent(disputeId, 'BUYER', false, buyerId, orderId);
    await expect(f.service.recordConsent(disputeId, 'BUYER', false, buyerId, orderId)).rejects.toThrow('CUSTOM_ORDER_DISPUTE_NO_OPEN_PROPOSAL');
    expect(f.prisma.customOrderDispute.updateMany).toHaveBeenCalledTimes(2);
    expect(f.refund.initiateRefund).not.toHaveBeenCalled();
    expect(f.adminDetail).not.toHaveBeenCalled();
  });

  it('preserves the proposal version fence when a concurrent transition wins', async () => {
    const f = setup();
    f.prisma.customOrderDispute.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(f.service.recordConsent(disputeId, 'BUYER', false, buyerId, orderId)).rejects.toThrow('CUSTOM_ORDER_DISPUTE_NO_OPEN_PROPOSAL');
    expect(f.prisma.customOrderDispute.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(f.adminDetail).not.toHaveBeenCalled();
  });

  it('keeps accepted proposal application and does not return its internal result', async () => {
    const f = setup();
    f.prisma.customOrderDispute.findUniqueOrThrow.mockResolvedValueOnce({ ...f.row, buyerConsentAt: new Date(), buyerDeclinedAt: null as never });
    const apply = jest.spyOn(f.service as any, 'applyResolution').mockResolvedValue({ internal: true });
    await expect(f.service.recordConsent(disputeId, 'BUYER', true, buyerId, orderId)).resolves.toBeUndefined();
    expect(apply).toHaveBeenCalledWith(disputeId, 'synthetic-staff', expect.objectContaining({ resolution: CustomOrderDisputeResolution.MEDIATED_EXTENSION, extraDays: 1 }), expect.any(Date), proposedAt);
    expect(f.adminDetail).not.toHaveBeenCalled();
    expect(f.refund.initiateRefund).not.toHaveBeenCalled();
  });
});
