import { Prisma } from '@prisma/client';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { provePaystackCustomerFee, PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from 'src/payment/paystack-customer-fee';
import { isPaymentReviewActive } from 'src/payment/payment-review-state';
import { RefundProviderClient, type RefundCapture } from './refund-provider.client';

type Data = Record<string, unknown>;
const record = (value: unknown): Data => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
type Observation = { merchantId: string; payload: unknown; source: 'SYNTHETIC_CONTRACT_FIXTURE' | 'UNTRUSTED' };
const deny = (reason: string) => ({ outcome: 'REVIEW' as const, reason, executionAuthorized: false as const });

function productionGrossIdentityDesign(capture: RefundCapture, observation: Observation) {
  const request = record(capture.requestSnapshot);
  const snapshot = record(capture.responseSnapshot);
  const payload = record(observation.payload);
  const observed = record(payload.data);
  const proof = record(snapshot.providerCustomerFeeBreakdown);
  if (
    observation.source !== 'SYNTHETIC_CONTRACT_FIXTURE' ||
    capture.provider !== 'PAYSTACK' || capture.providerMode !== 'live' || capture.paystackEnvironment !== 'live' ||
    capture.currency !== 'NGN' || !['PAID','PARTIALLY_REFUNDED'].includes(capture.status ?? '') ||
    !capture.reference.trim() || !capture.providerTransactionId?.trim() || !capture.paystackMerchantId?.trim() ||
    capture.paystackMerchantId !== observation.merchantId
  ) return deny('ORIGIN');
  if (
    isPaymentReviewActive(snapshot) || snapshot.hasActivePaystackDispute === true ||
    snapshot.hasLostPaystackChargeback === true ||
    request.customerFeePolicy !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY ||
    typeof request.customerFeeAcceptedAt !== 'string' || !Number.isFinite(Date.parse(request.customerFeeAcceptedAt))
  ) return deny('EVIDENCE_OR_ACCEPTANCE');
  if (
    payload.status !== true || observed.domain !== 'live' || observed.status !== 'success' ||
    observed.reference !== capture.reference || String(observed.id ?? '') !== capture.providerTransactionId ||
    observed.currency !== capture.currency ||
    snapshot.providerVerificationTransactionId !== capture.providerTransactionId ||
    snapshot.providerVerificationCurrency !== capture.currency || snapshot.providerVerificationStatus !== 'PAID'
  ) return deny('PROVIDER_IDENTITY');
  let net: number, originalGross: number;
  try {
    net = Number(toExactMinorUnits(capture.amount,capture.currency));
    originalGross = Number(toExactMinorUnits(snapshot.providerVerificationAmount as number | string,capture.currency));
  } catch { return deny('ORIGINAL_AMOUNTS'); }
  const reObserved = provePaystackCustomerFee({policy:request.customerFeePolicy,currency:capture.currency,expectedNetMinor:net,evidence:observed});
  if (
    reObserved.outcome !== 'PROVEN' || proof.outcome !== 'PROVEN' || proof.orderNetMinor !== net ||
    proof.feeMinor !== reObserved.feeMinor || proof.grossMinor !== reObserved.grossMinor ||
    originalGross !== reObserved.grossMinor || snapshot.providerVerificationFeesMinor !== reObserved.feeMinor
  ) return deny('GROSS_FEE_EVIDENCE');
  return {
    outcome:'IDENTITY_PROVEN_IN_FIXTURE' as const,
    executionAuthorized:false as const,
    currency:capture.currency,
    originalGrossMinor:reObserved.grossMinor,
    shopperFeeMinor:reObserved.feeMinor,
    maximumNetRefundBeforeExistingReservationsMinor:net,
  };
}

const reference = 'synthetic-production-gross-contract';
const merchant = 'synthetic-only-merchant';
const fixture = (): {capture: RefundCapture; observation: Observation} => ({
  capture: {
    reference, provider:'PAYSTACK', providerMode:'live', paystackEnvironment:'live', paystackMerchantId:merchant,
    providerTransactionId:'123456', amount:new Prisma.Decimal('100000.00'), currency:'NGN', settlementAmount:null, settlementCurrency:null, status:'PAID',
    requestSnapshot:{customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,customerFeeAcceptedAt:'2026-12-20T09:00:00Z'},
    responseSnapshot:{
      providerVerificationTransactionId:'123456',providerVerificationCurrency:'NGN',providerVerificationStatus:'PAID',
      providerVerificationAmount:'101624.37',providerVerificationFeesMinor:162437,
      providerCustomerFeeBreakdown:{outcome:'PROVEN',orderNetMinor:10000000,grossMinor:10162437,feeMinor:162437},
    },
  },
  observation:{merchantId:merchant,source:'SYNTHETIC_CONTRACT_FIXTURE',payload:{status:true,data:{
    id:123456,domain:'live',status:'success',currency:'NGN',reference,amount:10162437,requested_amount:10000000,fees:162437,
    channel:'card',authorization:{country_code:'NG'},
  }}},
});
describe('production gross identity design contract (synthetic proof only)',()=>{
  it.each(['PAID','PARTIALLY_REFUNDED'])('separates recorded gross from net ceiling after %s without ever granting execution',status=>{
    const {capture,observation}=fixture();
    const proof=productionGrossIdentityDesign({...capture,status},observation);
    expect(proof).toEqual({outcome:'IDENTITY_PROVEN_IN_FIXTURE',executionAuthorized:false,currency:'NGN',originalGrossMinor:10162437,shopperFeeMinor:162437,maximumNetRefundBeforeExistingReservationsMinor:10000000});
  });
  it.each<[Partial<RefundCapture>, string]>([
    [{providerMode:'test'},'ORIGIN'], [{paystackEnvironment:'test'},'ORIGIN'],
    [{paystackMerchantId:null},'ORIGIN'], [{status:'REFUNDED'},'ORIGIN'],
    [{requestSnapshot:{customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,customerFeeLegacyReconciled:true}},'EVIDENCE_OR_ACCEPTANCE'],
    [{responseSnapshot:{hasActivePaystackDispute:true}},'EVIDENCE_OR_ACCEPTANCE'],
  ])('fails closed for a changed capture or missing original terms', (change,reason)=>{
    const {capture,observation}=fixture();
    expect(productionGrossIdentityDesign({...capture,...change} as RefundCapture,observation)).toEqual(deny(reason as string));
  });
  it.each<[Data, string]>([
    [{domain:'test'},'PROVIDER_IDENTITY'], [{reference:'different'},'PROVIDER_IDENTITY'],
    [{id:999},'PROVIDER_IDENTITY'], [{currency:'USD'},'PROVIDER_IDENTITY'],
    [{requested_amount:9999999},'GROSS_FEE_EVIDENCE'], [{fees:100000},'GROSS_FEE_EVIDENCE'],
    [{amount:10162438},'GROSS_FEE_EVIDENCE'], [{authorization:{country_code:'US'}},'GROSS_FEE_EVIDENCE'],
  ])('fails closed when current provider evidence changes', (patch,reason)=>{
    const {capture,observation}=fixture();
    const payload=record(observation.payload);
    expect(productionGrossIdentityDesign(capture,{...observation,payload:{...payload,data:{...record(payload.data),...patch}}})).toEqual(deny(reason as string));
  });
  it('rejects a different originating merchant and untrusted input',()=>{
    const {capture,observation}=fixture();
    expect(productionGrossIdentityDesign(capture,{...observation,merchantId:'other'})).toEqual(deny('ORIGIN'));
    expect(productionGrossIdentityDesign(capture,{...observation,source:'UNTRUSTED'})).toEqual(deny('ORIGIN'));
  });
  it('leaves actual runtime gross admission TEST-only; cannot enable live with a synthetic allowlisted reference',()=>{
    const {capture}=fixture();
    const previous=process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES;
    const providerFetch=jest.spyOn(global,'fetch').mockImplementation(async()=>{throw new Error('Network prohibited in contract fixture');});
    try {
      process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES=reference;
      expect(new RefundProviderClient().chargedAmount(capture).amount.equals(capture.amount)).toBe(true);
      expect(providerFetch).not.toHaveBeenCalled();
    } finally {
      if(previous===undefined) delete process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES;
      else process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES=previous;
      providerFetch.mockRestore();
    }
  });
});
