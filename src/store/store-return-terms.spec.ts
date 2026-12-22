import { assertStoreReturnOptIn, resolveStoreReturnTerms } from './store-return-terms';
import { assertStorePolicyConstraints } from './store-policy-constraints';

describe('store standard-order return terms', () => {
  it('uses the persisted 7/14-day policy and item opt-down without promising unsupported remedies', () => {
    const terms = resolveStoreReturnTerms({
      returnsAccepted: true, returnWindow: '14', returnConditions: ['receipt', 'unworn', 'receipt'],
      refundMethod: 'exchange', shippingRules: { orderSettings: { orderCancellationWindow: '6h' } },
    }, true);
    expect(terms).toMatchObject({ returnsEligible: true, returnWindowDays: 14, returnConditions: ['receipt', 'unworn'], configuredRefundMethod: 'exchange', configuredCancellationWindow: '6h', paymentRefundMethod: 'original', buyerSelfCancellationSupported: false });
    expect(resolveStoreReturnTerms({ returnsAccepted: true, returnWindow: '7' }, false)).toMatchObject({ returnsEligible: false, returnWindowDays: null });
  });

  it('rejects newly enabled item returns while store returns are disabled, preserving saved existing choices', () => {
    expect(() => assertStoreReturnOptIn({ returnsAccepted: false }, true)).toThrow(/Store Settings/);
    expect(() => assertStoreReturnOptIn({ returnsAccepted: false }, true, false)).toThrow(/Store Settings/);
    expect(() => assertStoreReturnOptIn({ returnsAccepted: false }, true, true)).not.toThrow();
    expect(() => assertStoreReturnOptIn({ returnsAccepted: false }, false, true)).not.toThrow();
    expect(resolveStoreReturnTerms({ returnsAccepted: false, returnWindow: '14' }, true)).toMatchObject({ returnsEligible: false, itemReturnsEligible: true, returnWindowDays: null });
  });

  it('does not fabricate an unsupported or unknown return period', () => {
    expect(resolveStoreReturnTerms(null, true)).toMatchObject({ storeReturnsAccepted: null, returnWindowDays: null });
    expect(resolveStoreReturnTerms({ returnsAccepted: true, returnWindow: '30' }, true)).toMatchObject({ returnWindowDays: null });
  });

  it('rejects unsupported new store policy values', () => {
    expect(() => assertStorePolicyConstraints({ refundMethod: 'cash' })).toThrow(/refund preference/);
    expect(() => assertStorePolicyConstraints({ returnConditions: ['invalid'] })).toThrow(/return conditions/);
    expect(() => assertStorePolicyConstraints({ shippingRules: { orderSettings: { orderCancellationWindow: '2h' } } })).toThrow(/cancellation window/);
    expect(() => assertStorePolicyConstraints({ refundMethod: 'store-credit', returnConditions: ['receipt'], shippingRules: { orderSettings: { orderCancellationWindow: '24h' } } })).not.toThrow();
  });
});

import { PaymentService } from '../payment/payment.service';
import { PaymentMethod } from '@prisma/client';

describe('standard checkout return snapshot', () => {
  it('binds changed store return terms into new checkout fingerprints without changing an earlier snapshot', () => {
    const service = Object.create(PaymentService.prototype) as any;
    service.resolveShippingCostForState = () => 1000;
    const params = {
      userId: 'buyer',
      customLineDrafts: [],
      shippingAddress: {},
      shippingState: 'Lagos',
      paymentMethod: PaymentMethod.BANK_TRANSFER,
      channel: '',
      savedCardId: null,
    };
    const item = {
      brandId: 'brand', productId: 'product', quantity: 1, currency: 'NGN',
      unitPrice: 10000, lineTotal: 10000, selectedSize: 'M', selectedColor: null,
    };
    const previousTerms = resolveStoreReturnTerms({ returnsAccepted: true, returnWindow: '14' }, true);
    const previous = service.computeUnifiedCheckoutSnapshot({ ...params, standardLineDrafts: [{ ...item, returnPolicySnapshot: previousTerms }] });
    const current = service.computeUnifiedCheckoutSnapshot({ ...params, standardLineDrafts: [{ ...item, returnPolicySnapshot: resolveStoreReturnTerms({ returnsAccepted: false, returnWindow: '14' }, true) }] });
    expect(previous.snapshotDigest).not.toBe(current.snapshotDigest);
    expect(previous.normalizedStandardLines[0].returnPolicySnapshot).toMatchObject({ returnsEligible: true, returnWindowDays: 14 });
    expect(current.normalizedStandardLines[0].returnPolicySnapshot).toMatchObject({ returnsEligible: false, returnWindowDays: null });
  });
});
