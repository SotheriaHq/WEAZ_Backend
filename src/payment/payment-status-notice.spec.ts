import { PaymentService } from './payment.service';
import { buyerPaymentStatusNotice, shouldStageBuyerReviewNotice, BUYER_PAYMENT_NOTICE_MESSAGES, BUYER_PAYMENT_REVIEW_MESSAGE } from './payment-status-notice';
describe('payment notice recovery', () => {
  it('uses neutral no-action shopper guidance, not admin discrepancy details',()=>{
    expect(BUYER_PAYMENT_NOTICE_MESSAGES.REVIEW).toBe(BUYER_PAYMENT_REVIEW_MESSAGE);
    expect(BUYER_PAYMENT_REVIEW_MESSAGE).toContain('You don’t need to do anything right now');
    expect(BUYER_PAYMENT_REVIEW_MESSAGE).toContain('We’ll notify you when the status changes');
    expect(BUYER_PAYMENT_REVIEW_MESSAGE).toContain('Please don’t pay again');
    expect(BUYER_PAYMENT_REVIEW_MESSAGE).not.toMatch(/discrepancy|provider|mismatch|overpaid/i);
  });
  it('uses exact owner and reference, no sensitive provider evidence or payment action', () => {
    const attempt = { id: 'attempt-id', buyerId: 'buyer-owner', reference: 'TH-UC-fixture-exact', provider: 'PAYSTACK', providerAccessCode: 'private', card: 'private' };
    for (const state of ['PAID', 'FAILED', 'CANCELLED', 'EXPIRED', 'REVIEW'] as const) {
      const event = buyerPaymentStatusNotice(attempt, state)!;
      expect(event.recipientId).toBe('buyer-owner');
      expect(event.opts?.payload).toEqual({ reference: attempt.reference, gateway: 'PAYSTACK', status: state, targetUrl: '/bag/payment-return?reference=TH-UC-fixture-exact&gateway=PAYSTACK&statusOnly=1' });
      expect(JSON.stringify(event)).not.toContain('private');
    }
    expect(buyerPaymentStatusNotice({...attempt,buyerId:null}, 'REVIEW')).toBeNull();
    expect(buyerPaymentStatusNotice({...attempt,reference:'../bad'}, 'REVIEW')).toBeNull();
  });
  it('stages the buyer review and admin alert once across duplicate provider evidence', async () => {
    const attempt: any = { id: 'attempt-id', reference: 'TH-UC-fixture-exact', buyerId: 'buyer-owner', provider: 'PAYSTACK', status: 'PROCESSING', responseSnapshot: {} };
    const duplicate = Object.assign(new Error('Unique constraint'), { code: 'P2002' });
    const paymentEvent = { create: jest.fn().mockResolvedValueOnce({}).mockRejectedValue(duplicate) };
    const operationalAlert = { upsert: jest.fn().mockResolvedValue({}) };
    const tx = {
      $queryRaw: jest.fn(async () => [attempt]),
      paymentAttempt: { update: jest.fn(async ({data}: any) => { attempt.responseSnapshot = data.responseSnapshot; return attempt; }) },
      operationalAlert,
    };
    const prisma = { paymentEvent, $transaction: jest.fn(async (fn: any) => fn(tx)) };
    const notifications = { stagePaymentStatusEvents: jest.fn().mockResolvedValue(1) };
    const service = new PaymentService(prisma as any, {} as any, {} as any, {} as any, notifications as any, {} as any) as any;
    const alert = jest.spyOn(service, 'emitReliabilityAlert').mockImplementation(() => undefined);
    const verdict = { outcome:'DISCREPANCY', reasons:['OVERPAID'], rawStatus:'success', transactionId:'provider-id', currency:'NGN', amountMinor:9908630, expectedMinor:9750000 };
    await service.recordProviderEvidenceDiscrepancy(attempt, verdict, 'verify', null, 'correlation');
    await service.recordProviderEvidenceDiscrepancy(attempt, verdict, 'verify', null, 'correlation');
    expect(notifications.stagePaymentStatusEvents).toHaveBeenCalledTimes(1);
    expect(notifications.stagePaymentStatusEvents.mock.calls[0][1][0]).toMatchObject({ recipientId:'buyer-owner', opts:{ payload:{ reference:attempt.reference, status:'REVIEW' } } });
    expect(attempt.responseSnapshot).toMatchObject({ recoveryAction:'PAYMENT_UNDER_REVIEW', buyerPaymentReviewNoticeStaged:true });
    expect(operationalAlert.upsert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledTimes(1);
  });
  it('stages unresolved review exactly once across polls, and heals legacy review with no notice marker', () => {
    expect(shouldStageBuyerReviewNotice({ providerEvidenceReview: { outcome: 'DISCREPANCY' } })).toBe(true);
    expect(shouldStageBuyerReviewNotice({ buyerPaymentReviewNoticeStaged: true })).toBe(false);
    expect(shouldStageBuyerReviewNotice({ buyerPaymentReviewNoticeStaged: true, buyerPaymentReviewNoticeActive: false })).toBe(true);
  });
});
