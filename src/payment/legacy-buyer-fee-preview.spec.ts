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
      paymentAttempt: { findUnique: jest.fn().mockResolvedValue({reference:'reference-1', provider:'PAYSTACK', subjectType:'UNIFIED_CHECKOUT', status, checkoutSessionId:'checkout-1', requestSnapshot:{}, paystackEnvironment:'test',paystackMerchantId:'merchant-1'}) },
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
  it('refuses a changed gross or missing affirmative reference-bound operator approval before any write', async () => {
    const {service,prisma}=build();
    const approval={expectedReference:'reference-1',expectedTransactionId:'provider-1',expectedGrossMinor:9908631,expectedFeeMinor:158630,reason:'Verified original amount and fee'};
    await expect(service.reconcileLegacyBuyerFee('reference-1','operator-1',approval)).rejects.toThrow('proof has changed');
    await expect(service.reconcileLegacyBuyerFee('reference-1','operator-1',{...approval,reason:''})).rejects.toThrow('reference-bound');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
