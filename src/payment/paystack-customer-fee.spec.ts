import { assessBuyerFeeClearing, buyerRefundFeeDisclosure, estimatePaystackLocalCustomerFee, provePaystackCustomerFee, PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from './paystack-customer-fee';

describe('Paystack provider-managed buyer fees', () => {
  const evidence = { status: 'success', amount: 9908630, requested_amount: 9750000, fees: 158630, currency: 'NGN', channel: 'card', authorization: {country_code: 'NG'} };
  const proof = (override: Record<string, unknown> = {}, policy: unknown = PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, currency = 'NGN') =>
    provePaystackCustomerFee({ policy, currency, expectedNetMinor: 9750000, evidence: { ...evidence, ...override } });
  it('estimates the observed checkout gross exactly, without adding it to the initiated net', () => {
    expect(estimatePaystackLocalCustomerFee(9750000)).toEqual({orderNetMinor: 9750000, feeMinor: 158630, grossMinor: 9908630});
    expect(proof()).toEqual({outcome: 'PROVEN', orderNetMinor: 9750000, feeMinor: 158630, grossMinor: 9908630});
    expect(proof({channel: 'bank_transfer', authorization: null})).toMatchObject({outcome: 'PROVEN'});
  });
  it('applies the fixed-fee threshold and cap in integer minor units', () => {
    expect(estimatePaystackLocalCustomerFee(100000)).toEqual({orderNetMinor:100000, feeMinor:1523, grossMinor:101523});
    expect(estimatePaystackLocalCustomerFee(250000).feeMinor).toBeGreaterThan(10000);
    expect(estimatePaystackLocalCustomerFee(50000000)).toEqual({orderNetMinor:50000000, feeMinor:200000, grossMinor:50200000});
    expect(() => estimatePaystackLocalCustomerFee(0)).toThrow();
    expect(() => estimatePaystackLocalCustomerFee(10.5)).toThrow();
    expect(() => estimatePaystackLocalCustomerFee(Number.MAX_SAFE_INTEGER)).toThrow();
  });
  it.each([
    [{ amount: 9908631 }, 'NET_AMOUNT_MISMATCH'],
    [{ amount: 9908629 }, 'NET_AMOUNT_MISMATCH'],
    [{ amount: 9750000 }, 'NET_AMOUNT_MISMATCH'],
    [{ amount: 9950000, fees: 200000 }, 'FEE_OUTSIDE_POLICY'],
    [{ requested_amount: 9908630 }, 'REQUESTED_AMOUNT_MISMATCH'],
    [{ requested_amount: null }, 'REQUESTED_AMOUNT_MISMATCH'],
    [{ fees: null }, 'MISSING_OR_INVALID_FEE'],
    [{ fees: '-158630' }, 'MISSING_OR_INVALID_FEE'],
    [{ fees: '1.5863e5' }, 'MISSING_OR_INVALID_FEE'],
    [{ channel: 'card', authorization: {country_code:'US'} }, 'UNSUPPORTED_CHANNEL'],
    [{ channel: 'card', authorization: null }, 'UNSUPPORTED_CHANNEL'],
    [{ channel: 'mobile_money' }, 'UNSUPPORTED_CHANNEL'],
    [{ status: 'failed' }, 'INVALID_PROVIDER_AMOUNT'],
    [{ currency: 'USD' }, 'INVALID_PROVIDER_AMOUNT'],
  ] as Array<[Record<string, unknown>, string]>)('retains discrepant or unsupported evidence for review %#', (override, reason) => {
    expect(proof(override)).toEqual({outcome: 'REVIEW', reason});
  });
  it('does not apply the buyer fee proof to legacy or unknown policy attempts', () => {
    expect(proof({}, null)).toEqual({outcome: 'REVIEW', reason: 'UNSUPPORTED_POLICY'});
    expect(proof({}, PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, 'USD')).toEqual({outcome: 'REVIEW', reason: 'UNSUPPORTED_POLICY'});
  });
  it('discloses one checkout-wide fee to the buyer without attributing it to individual refunds', () => {
    const attempt = {status:'PAID',currency:'NGN',amount:'97500.00',requestSnapshot:{customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY},responseSnapshot:{providerCustomerFeeBreakdown:{outcome:'PROVEN',orderNetMinor:9750000,grossMinor:9908630,feeMinor:158630}}};
    const fee=buyerRefundFeeDisclosure(attempt,true);
    const partialOrderRefunds=[{refundAmount:12500},{refundAmount:30000}].map((quote)=>({...quote,checkoutProcessingFee:fee}));
    expect(partialOrderRefunds.map((quote)=>quote.refundAmount)).toEqual([12500,30000]);
    expect(fee).toEqual({scope:'CHECKOUT',currency:'NGN',feeMinor:158630,quoteIncludesFee:false});
    expect(buyerRefundFeeDisclosure(attempt,false)).toBeUndefined();
    expect(buyerRefundFeeDisclosure({...attempt,status:'PROCESSING'},true)).toBeUndefined();
    expect(buyerRefundFeeDisclosure({...attempt,requestSnapshot:{}},true)).toBeUndefined();
  });
  it('reconciles buyer-funded fee clearing independently of net order postings', () => {
    const posting={currency:'NGN',totalAmount:'1586.30',metadata:{buyerFunded:true}};
    const common={policy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,netMinor:'9750000',grossMinor:'9908630',feeMinor:'158630',expectedNetMinor:9750000,currency:'NGN',collected:[posting],retained:[posting]};
    expect(assessBuyerFeeClearing(common)).toBe('MATCHED');
    expect(assessBuyerFeeClearing({...common,collected:[]})).toBe('CLEARING_MISMATCH');
    expect(assessBuyerFeeClearing({...common,retained:[{...posting,metadata:{buyerFunded:false}}]})).toBe('CLEARING_MISMATCH');
    expect(assessBuyerFeeClearing({...common,retained:[posting,posting]})).toBe('CLEARING_MISMATCH');
    expect(assessBuyerFeeClearing({...common,grossMinor:'9908631'})).toBe('PROOF_MISMATCH');
    expect(assessBuyerFeeClearing({...common,policy:null})).toBe('NOT_APPLICABLE');
  });
});
