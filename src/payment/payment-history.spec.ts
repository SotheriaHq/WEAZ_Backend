import { mergePaymentReviewSnapshot, mergeProviderReviewEvidence, isPaymentReviewActive } from './payment-review-state';
import { getBuyerPaymentHistoryItem, listBuyerPaymentHistory, presentPaymentHistory } from './payment-history';

const base = { id: '12345678-1234-1234-1234-123456789abc', reference: 'TH-UC-fixture-exact', provider: 'PAYSTACK',
  subjectType: 'UNIFIED_CHECKOUT', status: 'PAID', amount: 1234.56, currency: 'NGN',
  createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-02'), orderIds: [], customOrderId: null,
  finalizationCompensationStatus: null, lateCaptureRecovery: null, checkoutSession: { status: 'PAID', lines: [] },
};
describe('buyer payment history', () => {
  it('retains review on pending and requires matching authoritative capture to clear it', () => {
    const current = { providerEvidenceReview:{outcome:'DISCREPANCY',reasons:['OVERPAID'],transactionId:'tx-one'}, recoveryAction:'PAYMENT_UNDER_REVIEW' };
    const patch = { providerEvidenceReview:null,recoveryAction:'WAIT_FOR_PROVIDER_CONFIRMATION' };
    expect(isPaymentReviewActive(mergePaymentReviewSnapshot(current,patch,{nextStatus:'PROCESSING',source:'verify',providerTransactionId:'tx-one'}))).toBe(true);
    expect(isPaymentReviewActive(mergePaymentReviewSnapshot(current,patch,{nextStatus:'PAID',source:'webhook',providerTransactionId:'tx-two'}))).toBe(true);
    expect(isPaymentReviewActive(mergePaymentReviewSnapshot(current,patch,{nextStatus:'PAID',source:'webhook',providerTransactionId:'tx-one'}))).toBe(false);
    expect(isPaymentReviewActive(mergePaymentReviewSnapshot(current,{ providerWebhookVerified:true },{nextStatus:'PAID',source:'webhook',providerTransactionId:'tx-one'}))).toBe(false);
    expect(isPaymentReviewActive(mergePaymentReviewSnapshot(current,patch,{nextStatus:'FAILED',source:'verify',providerTransactionId:'tx-one'}))).toBe(true);
    const additional = { ...current, providerEvidenceReview:mergeProviderReviewEvidence(current,{outcome:'CONFIRMED',reasons:['ADDITIONAL_CAPTURE'],transactionId:'tx-two'}) };
    expect(isPaymentReviewActive(mergePaymentReviewSnapshot(additional,patch,{nextStatus:'PAID',source:'verify',providerTransactionId:'tx-two'}))).toBe(true);
    expect(presentPaymentHistory({...base,responseSnapshot:additional} as any).state).toBe('REVIEW');
  });
  it('separates capture from actual committed order readiness', () => {
    expect(presentPaymentHistory(base as any)).toMatchObject({ state: 'CAPTURED_AWAITING_ORDER', orderCount: 0 });
    expect(presentPaymentHistory({ ...base, finalizationCompensationStatus: 'REFUND_REVIEW' } as any).state).toBe('REVIEW');
    expect(presentPaymentHistory({ ...base, checkoutSession: { status: 'COMPLETED', lines: [{ orderId: 'o' }] }, orderIds: ['o'] } as any)).toMatchObject({ state: 'ORDER_READY', orderCount: 1 });
    expect(presentPaymentHistory({ ...base, status: 'FAILED', lateCaptureRecovery: { status: 'DETECTED' } } as any).state).toBe('REVIEW');
    expect(presentPaymentHistory({ ...base, status: 'EXPIRED', lateCaptureRecovery: { status: 'REFUNDED' } } as any).state).toBe('REFUNDED');
    expect(presentPaymentHistory({ ...base, status: 'PROCESSING' } as any).state).toBe('CHECKING');
    const review = presentPaymentHistory({ ...base, status: 'PROCESSING', responseSnapshot: { recoveryAction: 'PAYMENT_UNDER_REVIEW', providerEvidenceReview: { outcome: 'DISCREPANCY', reasons: ['OVERPAID'] }, providerVerificationCard: { secret: 'private' } } } as any);
    expect(review.state).toBe('REVIEW');
    expect(presentPaymentHistory({ ...base, status: 'PROCESSING', responseSnapshot: { providerEvidenceReview: { outcome: 'INCOMPLETE' } } } as any).state).toBe('REVIEW');
    expect(JSON.stringify(review)).not.toMatch(/OVERPAID|private|responseSnapshot/);
  });
  it('shows only proven checkout-wide fee and confirmed gross, without changing net or review state', () => {
    const proof = {
      ...base, amount: 97500,
      requestSnapshot: {customerFeePolicy:'PAYSTACK_NG_LOCAL_AUTO_PASS_V1', unsafe:'private'},
      responseSnapshot: {providerCustomerFeeBreakdown:{outcome:'PROVEN',orderNetMinor:9750000,grossMinor:9908630,feeMinor:158630}},
      checkoutSession:{status:'COMPLETED',lines:[{customOrderId:'co'}]},
    };
    const result = presentPaymentHistory(proof as any);
    expect(result).toMatchObject({state:'ORDER_READY', amount:97500, processingFee:1586.30,totalCharged:99086.30,orderCount:1});
    expect(JSON.stringify(result)).not.toContain('private');
    expect(presentPaymentHistory({...proof,status:'PROCESSING'} as any)).not.toHaveProperty('processingFee');
    expect(presentPaymentHistory({...proof,responseSnapshot:{}} as any)).not.toHaveProperty('totalCharged');
  });
  it('says which orders are being refunded, and how far each refund is, without its internals', () => {
    const paid = { ...base, checkoutSession: { status: 'COMPLETED', lines: [{ orderId: 'o' }, { customOrderId: 'co' }] } };
    expect(presentPaymentHistory(paid as any).refunds).toEqual([]);
    const result = presentPaymentHistory({
      ...paid,
      standardOrderRefunds: [{ orderId: 'o', status: 'SETTLED', amount: 97500, currency: 'NGN', updatedAt: new Date('2026-01-04'), lastError: 'private' }],
      queueRefunds: [{ customOrderId: 'co', status: 'PROCESSING', amount: '109238.58', currency: 'NGN', updatedAt: new Date('2026-01-03'), leaseToken: 'private' }],
    } as any);
    expect(result).toMatchObject({ state: 'ORDER_READY', orderCount: 2 });
    expect(result.refunds).toEqual([
      { orderType: 'STANDARD', orderId: 'o', status: 'SETTLED', amount: 97500, currency: 'NGN', updatedAt: '2026-01-04T00:00:00.000Z' },
      { orderType: 'CUSTOM', orderId: 'co', status: 'PROCESSING', amount: 109238.58, currency: 'NGN', updatedAt: '2026-01-03T00:00:00.000Z' },
    ]);
    expect(JSON.stringify(result)).not.toContain('private');
  });
  it('reads a single exact reference with the same safe owner projection', async () => {
    const findFirst = jest.fn().mockResolvedValueOnce(base).mockResolvedValueOnce(null);
    const prisma = { paymentAttempt: { findFirst } } as any;
    expect(await getBuyerPaymentHistoryItem(prisma, 'owner', base.reference)).toMatchObject({ reference: base.reference });
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { buyerId: 'owner', reference: base.reference } }));
    await expect(getBuyerPaymentHistoryItem(prisma, 'other', base.reference)).rejects.toThrow('Payment attempt not found');
  });
  it('scopes every page to buyer and projects only safe fields with exact reference', async () => {
    const findMany = jest.fn().mockResolvedValue([{ ...base, requestSnapshot: { phone: 'private' }, responseSnapshot: { card: 'private' }, providerAccessCode: 'private' }, {...base,id:'other'}]);
    const findFirst = jest.fn().mockResolvedValue(null);
    const prisma = { paymentAttempt: { findMany, findFirst } } as any;
    const page = await listBuyerPaymentHistory(prisma, 'owner', undefined, '1');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { buyerId: 'owner' }, take: 2 }));
    expect(page).toMatchObject({ nextCursor: base.id, items: [{ reference: base.reference, amount: 1234.56 }] });
    expect(JSON.stringify(page)).not.toMatch(/private|requestSnapshot|responseSnapshot|AccessCode/);
    await expect(listBuyerPaymentHistory(prisma, 'other-owner', base.id)).rejects.toThrow('Payment history page unavailable');
    expect(findFirst).toHaveBeenCalledWith({ where: { id: base.id, buyerId: 'other-owner' }, select: { id: true } });
    expect(findMany).toHaveBeenCalledTimes(1);
    await expect(listBuyerPaymentHistory(prisma, '')).rejects.toThrow('Payment history unavailable');
  });
});
