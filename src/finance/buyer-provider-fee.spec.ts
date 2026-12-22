import { LedgerService } from './ledger.service';

describe('Buyer-funded processor fee clearing', () => {
  it('posts fee collection and retention without charging the order, commission or brand', async () => {
    const service = new LedgerService({} as never);
    const post = jest.spyOn(service, 'postTransaction').mockResolvedValue({} as never);
    await service.postBuyerFundedPaymentProviderFee({} as never, {
      paymentAttemptId: 'attempt-1', paymentReference: 'reference-1', feeAmount: '1586.30', currency: 'NGN',
    });
    expect(post).toHaveBeenCalledTimes(2);
    const entries = post.mock.calls.map((call) => call[1]);
    expect(entries.map((entry) => entry.idempotencyKey)).toEqual(['ledger:buyer-fee-collected:attempt-1','ledger:payment-fee:attempt-1']);
    expect(entries[0].lines).toMatchObject([{code:'SYSTEM:GATEWAY_RECEIVABLES', direction:'DEBIT', amount:'1586.30'}, {code:'SYSTEM:BUYER_PROCESSOR_FEE_CLEARING',direction:'CREDIT',amount:'1586.30'}]);
    expect(entries[1].lines).toMatchObject([{code:'SYSTEM:BUYER_PROCESSOR_FEE_CLEARING',direction:'DEBIT',amount:'1586.30'}, {code:'SYSTEM:GATEWAY_RECEIVABLES',direction:'CREDIT',amount:'1586.30'}]);
    expect(entries.every((entry) => entry.totalAmount === '1586.30')).toBe(true);
  });
});
