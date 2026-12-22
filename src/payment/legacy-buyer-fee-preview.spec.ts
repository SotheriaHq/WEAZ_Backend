import { lockPaymentAttempt } from './payment-attempt-query';
import { lockCheckoutSession } from './checkout-session-query';
import { registerCaptureEvidence } from './payment-capture-evidence';
jest.mock('./payment-attempt-query', () => ({lockPaymentAttempt:jest.fn()}));
jest.mock('./checkout-session-query', () => ({lockCheckoutSession:jest.fn()}));
jest.mock('./payment-capture-evidence', () => ({...jest.requireActual('./payment-capture-evidence'),registerCaptureEvidence:jest.fn()}));
import { PaymentService } from './payment.service';
import { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from './paystack-customer-fee';

describe('Read-only legacy buyer processing fee review', () => {
  const originalPolicy = process.env.PAYSTACK_CUSTOMER_FEE_POLICY;
  const originalMerchant = process.env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID;
  beforeEach(() => {
    process.env.PAYSTACK_CUSTOMER_FEE_POLICY = PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY;
    process.env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID = 'merchant-1';
  });
  afterEach(() => {
    if (originalPolicy === undefined) delete process.env.PAYSTACK_CUSTOMER_FEE_POLICY;
    else process.env.PAYSTACK_CUSTOMER_FEE_POLICY = originalPolicy;
    if (originalMerchant === undefined) delete process.env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID;
    else process.env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID = originalMerchant;
  });
  const build = (status: string = 'PROCESSING', candidate: Record<string, unknown> | undefined = {outcome:'PROVEN',orderNetMinor:9750000,grossMinor:9908630,feeMinor:158630}) => {
    const service = Object.create(PaymentService.prototype) as PaymentService;
    const prisma = {
      paymentAttempt: { findUnique: jest.fn().mockResolvedValue({reference:'reference-1', provider:'PAYSTACK', subjectType:'UNIFIED_CHECKOUT', status, checkoutSessionId:'checkout-1', requestSnapshot:{}, responseSnapshot:{providerEvidenceReview:{outcome:'DISCREPANCY',reasons:['OVERPAID']}},buyerId:'buyer-1', paystackEnvironment:'test',paystackMerchantId:'merchant-1'}) },
      checkoutSession: {findUnique: jest.fn().mockResolvedValue({status:'PAYMENT_PROCESSING',expiresAt:new Date('2027-01-01'), lines:[]})},
      $transaction: jest.fn(),
    };
    Object.assign(service, {prisma, ledgerService:{postBuyerFundedPaymentProviderFee:jest.fn()}, verifyPaystackAttempt: jest.fn().mockResolvedValue({rawStatus:'success',transactionId:'provider-1',legacyCustomerFeeCandidate:candidate})});
    return {service,prisma};
  };
  it('returns the actual evidence and current session status with no ledger or order mutation', async () => {
    const {service,prisma}=build();
    const result = await service.previewLegacyBuyerFeeReconciliation('reference-1');
    expect(result).toMatchObject({reference:'reference-1', providerStatus:'success', feeProof:{outcome:'PROVEN',orderNetMinor:9750000,grossMinor:9908630,feeMinor:158630}, requiresOperatorResolution:true, actionPerformed:false});
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('does not allow automatic reinterpretation of historical paid attempts or missing evidence', async () => {
    await expect(build('PAID').service.previewLegacyBuyerFeeReconciliation('reference-1')).rejects.toThrow('not eligible');
    const {service,prisma}=build('PROCESSING',{outcome:'REVIEW',reason:'MISSING_OR_INVALID_FEE'});
    expect(await service.previewLegacyBuyerFeeReconciliation('reference-1')).toMatchObject({feeProof:{outcome:'REVIEW'},requiresOperatorResolution:true,actionPerformed:false});
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('keeps expired and otherwise terminal historical overpayments in read-only refund review',async()=>{
    for(const status of ['EXPIRED','FAILED','CANCELLED']){
      const {service,prisma}=build(status);
      expect(await service.previewLegacyBuyerFeeReconciliation('reference-1')).toMatchObject({existingStatus:status,recommendedAction:'REVIEW_REFUND',actionPerformed:false});
      expect(prisma.$transaction).not.toHaveBeenCalled();
    }
  });
  it('refuses a changed gross or missing affirmative reference-bound operator approval before any write', async () => {
    const {service,prisma}=build();
    const approval={expectedReference:'reference-1',expectedTransactionId:'provider-1',expectedGrossMinor:9908631,expectedFeeMinor:158630,reason:'Verified original amount and fee'};
    await expect(service.reconcileLegacyBuyerFee('reference-1','operator-1',approval)).rejects.toThrow('proof has changed');
    await expect(service.reconcileLegacyBuyerFee('reference-1','operator-1',{...approval,reason:''})).rejects.toThrow('reference-bound');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  function buildReconciliation({expired=false,duplicate=false,manualReview=false,reviewTransactionId='provider-1'} = {}) {
    const proof={outcome:'PROVEN',orderNetMinor:9750000,grossMinor:9908630,feeMinor:158630};
    const candidate={id:'attempt-1',reference:'reference-1',buyerId:'buyer-1',provider:'PAYSTACK',subjectType:'UNIFIED_CHECKOUT',status:'PROCESSING',checkoutSessionId:'checkout-1',requestSnapshot:{},responseSnapshot:{providerEvidenceReview:{outcome:'DISCREPANCY',reasons:['OVERPAID'],requiresManualResolution:manualReview,transactionId:reviewTransactionId}},paystackEnvironment:'test',paystackMerchantId:'merchant-1',currency:'NGN',amount:97500};
    const session={id:'checkout-1',buyerId:'buyer-1',status:'PAYMENT_PROCESSING',expiresAt:new Date(Date.now()+(expired?-1000:60000)),grandTotal:97500,currency:'NGN',lines:[{id:'line-1',lineType:'STANDARD_ITEM',status:'PENDING',quantity:1,orderId:null,customOrderId:null}]};
    (lockPaymentAttempt as jest.Mock).mockResolvedValue(candidate);
    (lockCheckoutSession as jest.Mock).mockResolvedValue(session);
    (registerCaptureEvidence as jest.Mock).mockClear().mockResolvedValue(!duplicate);
    const tx={standardOrderRefund:{count:jest.fn().mockResolvedValue(0)},customOrderQueueRefund:{count:jest.fn().mockResolvedValue(0)},$queryRaw:jest.fn().mockResolvedValue([{checkoutSessionLineId:'line-1',status:'RESERVED',expiresAt:new Date(Date.now()+60000),quantity:1}]),paymentAttempt:{update:jest.fn().mockResolvedValue({...candidate,status:'PAID'})},paymentEvent:{create:jest.fn()},adminAuditLog:{create:jest.fn()},order:{findMany:jest.fn().mockResolvedValue([{totalAmount:97500,currency:'NGN'}])},customOrder:{findMany:jest.fn().mockResolvedValue([])}};
    const prisma={paymentAttempt:{findUnique:jest.fn().mockResolvedValue(candidate)},$transaction:jest.fn().mockImplementation((callback)=>callback(tx))};
    const ledgerService={postBuyerFundedPaymentProviderFee:jest.fn()};
    const finalized={orderIds:['order-1'],customOrderIds:[],summary:{},checkoutSessionId:'checkout-1'};
    const service=Object.create(PaymentService.prototype) as PaymentService;
    Object.assign(service,{prisma,ledgerService,verifyPaystackAttempt:jest.fn().mockResolvedValue({rawStatus:'success',reference:'reference-1',transactionId:'provider-1',legacyCustomerFeeCandidate:proof}),canAttemptStillFulfillSafely:jest.fn().mockResolvedValue(true),finalizeUnifiedCheckoutInTx:jest.fn().mockResolvedValue(finalized),postUnifiedCheckoutFinalizationSideEffects:jest.fn().mockResolvedValue(undefined)});
    return {service,tx,ledgerService,approval:{expectedReference:'reference-1',expectedTransactionId:'provider-1',expectedGrossMinor:9908630,expectedFeeMinor:158630,reason:'Verified exact provider amount'}};
  }
  it('records gross, fee clearing, net order and operator audit in the same transaction',async()=>{
    const {service,tx,ledgerService,approval}=buildReconciliation();
    expect(await service.reconcileLegacyBuyerFee('reference-1','operator-1',approval)).toMatchObject({status:'PAID',orderIds:['order-1'],providerFeeBreakdown:{grossMinor:9908630,orderNetMinor:9750000,feeMinor:158630}});
    expect(registerCaptureEvidence).toHaveBeenCalledWith(tx,expect.objectContaining({amount:99086.3,disposition:'APPLIED'}));
    expect(ledgerService.postBuyerFundedPaymentProviderFee).toHaveBeenCalledTimes(1);
    expect(tx.paymentAttempt.update).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({status:'PAID',requestSnapshot:expect.objectContaining({customerFeeLegacyReconciled:true})})}));
    expect(tx.adminAuditLog.create).toHaveBeenCalledTimes(1);
    expect(tx.paymentEvent.create).toHaveBeenCalledTimes(1);
  });
  it('refuses expired original sessions and duplicate provider capture without a ledger post or state update',async()=>{
    for(const options of [{expired:true},{duplicate:true},{manualReview:true},{reviewTransactionId:'different-provider-id'}]){
      const {service,tx,ledgerService,approval}=buildReconciliation(options);
      await expect(service.reconcileLegacyBuyerFee('reference-1','operator-1',approval)).rejects.toThrow();
      expect(ledgerService.postBuyerFundedPaymentProviderFee).not.toHaveBeenCalled();
      expect(tx.paymentAttempt.update).not.toHaveBeenCalled();
    }
  });
});
