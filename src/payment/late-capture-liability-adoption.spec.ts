import { adoptRecordedLateCaptureLiability } from './late-capture-liability-adoption';

describe('recorded late liability adoption', () => {
  const proof = { attemptId:'attempt', buyerId:'buyer', reference:'fixture-ref', merchant:'merchant',
    transactionId:'verified-tx', currency:'NGN', netMinor:9750000, feeMinor:158630, grossMinor:9908630 };
  function fixture() {
    const attempt = { id:'attempt', reference:'fixture-ref', buyerId:'buyer', provider:'PAYSTACK',
      paystackMerchantId:'merchant', paystackEnvironment:'test', providerMode:'test', providerTransactionId:'verified-tx',
      currency:'NGN', amount:'97500', orderIds:[], customOrderId:null, holdReleasedAt:new Date(),
      status:'EXPIRED', checkoutSessionId:'session' };
    const liability = { id:'liability', status:'DETECTED', paymentReference:'fixture-ref',buyerId:'buyer',
      provider:'PAYSTACK',providerMode:'test', providerTransactionId:'verified-tx',captureCurrency:'NGN',
      captureAmount:'99086.30',unappliedLedgerTxId:'unapplied',settlementLedgerTxId:null,providerRefundId:null,
      providerRefundStatus:null,refundLeaseToken:null,refundAttempts:0,resolvedAt:null,refundSubmittedAt:null };
    const capture = { id:'capture',provider:'PAYSTACK',environment:'test',paystackMerchantId:'merchant',
      reference:'fixture-ref',providerTransactionId:'verified-tx',currency:'NGN',amountMinor:9908630n,
      disposition:'LATE_LIABILITY' };
    const account = (code:string,type:string) => ({code,type,isSystemAccount:true,currency:'NGN'});
    const unapplied = { type:'PAYMENT_RECEIVED',referenceType:'LateCaptureRecovery',referenceId:'liability',
      idempotencyKey:'ledger:late-capture:attempt:unapplied_received',currency:'NGN',totalAmount:'99086.30',
      entries:[{account:account('SYSTEM:GATEWAY_RECEIVABLES','ASSET'),direction:'DEBIT',amount:'99086.30'},
        {account:account('SYSTEM:UNAPPLIED_CUSTOMER_FUNDS','LIABILITY'),direction:'CREDIT',amount:'99086.30'}] };
    const tx = { $queryRaw:jest.fn(),paymentAttempt:{findUnique:jest.fn().mockResolvedValueOnce(attempt)
      .mockResolvedValue({...attempt,status:'PAID',orderIds:['order']})}, lateCaptureRecovery:{
      findUnique:jest.fn().mockResolvedValue(liability),updateMany:jest.fn().mockResolvedValue({count:1})},
      paymentCaptureEvidence:{findMany:jest.fn().mockResolvedValue([capture]), updateMany:jest.fn().mockResolvedValue({count:1})},
      ledgerTransaction:{findUnique:jest.fn().mockResolvedValueOnce(unapplied).mockResolvedValue(null)},
      standardOrderRefund:{count:jest.fn().mockResolvedValue(0)},customOrderQueueRefund:{count:jest.fn().mockResolvedValue(0)},
      paymentCaptureRefund:{count:jest.fn().mockResolvedValue(0)}, order:{findUnique:jest.fn().mockResolvedValue({
        id:'order',buyerId:'buyer',paymentReference:'fixture-ref',unifiedCheckoutSessionId:'session',currency:'NGN',
        totalAmount:'97500',paymentStatus:'PAID'})} };
    const ledger = {postLateCaptureReconciliationReversal:jest.fn().mockResolvedValue({id:'reversal'})};
    const place = jest.fn().mockResolvedValue({orderId:'order'});
    return {tx,ledger,place,capture,liability,unapplied};
  }
  it('adopts existing evidence instead of registering a second capture', async () => {
    const {tx,ledger,place} = fixture();
    expect(await adoptRecordedLateCaptureLiability(tx as never,ledger as never,proof,place)).toEqual({orderId:'order'});
    expect(ledger.postLateCaptureReconciliationReversal).toHaveBeenCalledTimes(1);
    expect(tx.paymentCaptureEvidence.updateMany).toHaveBeenCalledWith({ where:{id:'capture',disposition:'LATE_LIABILITY'},
      data:{disposition:'APPLIED'} });
    expect(place).toHaveBeenCalledTimes(1);
    expect(tx.lateCaptureRecovery.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data:expect.objectContaining({status:'RECONCILED_PAID',settlementLedgerTxId:'reversal'})}));
  });
  it.each(['refund','wrong-ledger','wrong-fee','prior-reversal','capture-mismatch'])('holds %s without reversal or order allocation', async mode => {
    const {tx,ledger,place,capture,liability,unapplied}=fixture();
    if(mode==='refund') liability.refundAttempts=1;
    if(mode==='wrong-ledger') unapplied.totalAmount='1';
    if(mode==='prior-reversal')tx.ledgerTransaction.findUnique.mockReset().mockResolvedValueOnce(unapplied).mockResolvedValueOnce({id:'earlier'});
    if(mode==='capture-mismatch')capture.amountMinor=9908631n;
    const input=mode==='wrong-fee'?{...proof,feeMinor:1}:proof;
    await expect(adoptRecordedLateCaptureLiability(tx as never,ledger as never,input,place)).rejects.toThrow(/Finance review/);
    expect(ledger.postLateCaptureReconciliationReversal).not.toHaveBeenCalled();
    expect(place).not.toHaveBeenCalled();
  });
});
