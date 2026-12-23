import { presentPaymentBreakdown, presentSubscriptionPaymentBreakdown, chooseInvoiceCapture } from './payment-breakdown';
import { getBuyerPaymentHistoryItem, listBuyerPaymentHistory } from './payment-history';

const policy = 'PAYSTACK_NG_LOCAL_AUTO_PASS_V1';
const base = {
  id:'12345678-1234-1234-1234-123456789abc', provider:'PAYSTACK', providerMode:'test', reference:'TH-fixture',
  providerTransactionId:'confirmed-id', amount:97500, currency:'NGN', status:'PAID',
  requestSnapshot:{}, responseSnapshot:{ providerVerificationStatus:'PAID', providerVerificationTransactionId:'confirmed-id',
    providerVerificationCurrency:'NGN', providerVerificationAmount:97500, providerVerificationFeesMinor:158630 },
};
describe('canonical Paystack payment disclosure', () => {
  it('discloses exact buyer-funded gross and fee, not estimate or merchant cost', () => {
    const payment = { ...base,
      requestSnapshot:{customerFeePolicy:policy,customerFeeAcceptedAt:'2026-01-01',customerFeeEstimate:{feeMinor:1}},
      responseSnapshot:{...base.responseSnapshot,providerVerificationAmount:99086.30,
        providerCustomerFeeBreakdown:{outcome:'PROVEN',orderNetMinor:9750000,feeMinor:158630,grossMinor:9908630}},
    };
    expect(presentPaymentBreakdown(payment)).toEqual({scope:'PAYMENT',currency:'NGN',transactionNetMinor:9750000,
      processingFeeMinor:158630,totalDebitedMinor:9908630,differenceMinor:0,evidence:'VERIFIED'});
    expect(presentPaymentBreakdown({...payment, requestSnapshot:{customerFeePolicy:policy,customerFeeLegacyReconciled:true}})).toMatchObject({processingFeeMinor:158630});
    expect(presentPaymentBreakdown({...payment, providerTransactionId:'other'})).toMatchObject({processingFeeMinor:null,totalDebitedMinor:null});
    expect(presentPaymentBreakdown({...payment, status:'FAILED'})).toMatchObject({processingFeeMinor:null,totalDebitedMinor:null});
  });
  it('shows verified zero surcharge when original debit equals net, including cents; merchant fees are not buyer fees', () => {
    expect(presentPaymentBreakdown({...base,amount:1234.56,responseSnapshot:{...base.responseSnapshot,providerVerificationAmount:1234.56}})).toMatchObject({
      processingFeeMinor:0, transactionNetMinor:123456,totalDebitedMinor:123456,differenceMinor:0,evidence:'VERIFIED'});
    expect(presentPaymentBreakdown({...base,requestSnapshot:{customerFeePolicy:policy}})).toMatchObject({processingFeeMinor:0,totalDebitedMinor:9750000,evidence:'REVIEW'});
  });
  it('does not infer a historical fee or debit from a paid flag, estimate, or missing provider verification', () => {
    expect(presentPaymentBreakdown({...base,responseSnapshot:{},requestSnapshot:{customerFeeEstimate:{feeMinor:200000}}})).toMatchObject({
      processingFeeMinor:null,totalDebitedMinor:null,evidence:'UNAVAILABLE'});
    expect(presentPaymentBreakdown({...base,providerMode:'mock'})).toMatchObject({totalDebitedMinor:null});
    expect(presentPaymentBreakdown({...base,responseSnapshot:{...base.responseSnapshot,providerVerificationCurrency:'USD'}})).toMatchObject({totalDebitedMinor:null});
    expect(presentPaymentBreakdown({...base,provider:'FLUTTERWAVE'})).toBeUndefined();
  });
  it('shows exact observed amount on amount-only provider review, but refuses identity/currency mismatch and does not infer fee', () => {
    const review={...base,status:'PROCESSING',responseSnapshot:{...base.responseSnapshot,providerVerificationStatus:'PROCESSING',
      providerVerificationAmount:99086.30,providerEvidenceReview:{outcome:'DISCREPANCY',transactionId:'confirmed-id',reasons:['OVERPAID']}}};
    expect(presentPaymentBreakdown(review)).toMatchObject({totalDebitedMinor:9908630,processingFeeMinor:null,differenceMinor:null,evidence:'REVIEW'});
    expect(presentPaymentBreakdown({...review,responseSnapshot:{...review.responseSnapshot,providerEvidenceReview:{outcome:'DISCREPANCY',transactionId:'confirmed-id',reasons:['OVERPAID','CUSTOMER_MISMATCH']}}})).toMatchObject({totalDebitedMinor:null,evidence:'REVIEW'});
    expect(presentPaymentBreakdown({...review,responseSnapshot:{...review.responseSnapshot,providerVerificationTransactionId:'wrong'}})).toMatchObject({totalDebitedMinor:null,evidence:'REVIEW'});
  });
  it('uses confirmed subscription captures only; original debit remains distinct from refunds', () => {
    const invoice={amount:2500.01,currency:'NGN',status:'PAID'};
    const capture={amount:2500.01,currency:'NGN',reference:'invoice-ref',providerTransactionId:'provider-id',status:'APPLIED'};
    expect(presentSubscriptionPaymentBreakdown(invoice,capture)).toMatchObject({transactionNetMinor:250001,totalDebitedMinor:250001,processingFeeMinor:0,evidence:'VERIFIED'});
    expect(presentSubscriptionPaymentBreakdown(invoice)).toMatchObject({totalDebitedMinor:null,processingFeeMinor:null});
    expect(presentSubscriptionPaymentBreakdown(invoice,{...capture,status:'REFUNDED'})).toMatchObject({totalDebitedMinor:250001,evidence:'REVIEW'});
    expect(presentSubscriptionPaymentBreakdown(invoice,{...capture,amount:2525.01})).toMatchObject({totalDebitedMinor:252501,processingFeeMinor:null,evidence:'REVIEW'});
    const refunded = {...capture,status:'REFUNDED'};
    expect(chooseInvoiceCapture([refunded])).toEqual(refunded);
    expect(chooseInvoiceCapture([refunded,capture])).toEqual(capture);
    expect(chooseInvoiceCapture([refunded,refunded])).toBeUndefined();
    expect(chooseInvoiceCapture([capture,capture])).toBeUndefined();
  });
  it('uses existing buyer entry point with one payment-wide amount for mixed standard/custom linked orders and no secret data', async () => {
    const row={ ...base, subjectType:'UNIFIED_CHECKOUT',createdAt:new Date(),updatedAt:new Date(),orderIds:['order1','order2'],
      checkoutSession:{status:'COMPLETED',lines:[{orderId:'order1'},{orderId:'order2'},{customOrderId:'custom1'}]},
      requestSnapshot:{customerFeePolicy:policy,customerFeeAcceptedAt:'2026-01-01',secret:'private'},
      responseSnapshot:{...base.responseSnapshot,providerVerificationAmount:99086.30,providerCustomerFeeBreakdown:{outcome:'PROVEN',orderNetMinor:9750000,feeMinor:158630,grossMinor:9908630},secret:'private'},
    };
    const prisma={paymentAttempt:{findFirst:jest.fn().mockResolvedValue(row),findMany:jest.fn().mockResolvedValue([row])}} as any;
    const detail=await getBuyerPaymentHistoryItem(prisma,'owner',base.reference);
    expect(detail).toMatchObject({orderCount:3,paymentBreakdown:{transactionNetMinor:9750000,totalDebitedMinor:9908630,processingFeeMinor:158630}});
    expect(prisma.paymentAttempt.findFirst).toHaveBeenCalledWith(expect.objectContaining({where:{buyerId:'owner',reference:base.reference}}));
    expect((await listBuyerPaymentHistory(prisma,'owner')).items).toHaveLength(1);
    expect(JSON.stringify(detail)).not.toMatch(/private|confirmed-id|responseSnapshot/);
  });
});
