import { acceptStandardCheckoutRecoveryQuote, bindStandardCheckoutDeliveryPromises } from './standard-capture-recovery-delivery';
import { prismaStandardRecoveryDatabase } from './standard-capture-recovery-prisma';
import {
  classifyStandardRecovery, preserveAcceptedStandardRecovery, recoverVerifiedStandardCapture,
  type StandardRecoveryTermsV2, type StandardRecoveryTransaction, type VerifiedStandardCapture,
} from './standard-capture-recovery-v2';

const terms: StandardRecoveryTermsV2 = {
  version: 2, buyerId: 'buyer-1', currency: 'NGN', subtotalMinor: 9500000, shippingMinor: 250000,
  discountMinor: 0, netMinor: 9750000, feeMinor: 158630, grossMinor: 9908630,
  feePolicyVersion: 'fee-v1', checkoutTermsVersion: 'checkout-v1',
  lines: [{lineId:'line-1',sellerId:'seller-1',itemId:'product-1',itemName:'Test outfit',variantId:'variant-1',
    size:'M',color:'Indigo',quantity:1,unitMinor:9500000,inventoryPolicyVersion:'inventory-v1',fittingPolicyVersion:'standard-v1'}],
  delivery: [{sellerId:'seller-1',methodId:'ground-v1',rateMinor:250000,addressSnapshotId:'address-1',earliestDate:'2026-12-25',latestDate:'2026-12-28',termsVersion:'delivery-v1'}],
  sellerTerms: [{sellerId:'seller-1',returnsPolicyVersion:'returns-v1',cancellationPolicyVersion:'cancel-v1'}],
};
const quote = { quoteId:'quote-1', issuedAt:'2026-12-23T09:00:00Z', expiresAt:'2026-12-23T09:05:00Z', terms };
const accept = { buyerId:'buyer-1', quoteId:'quote-1', acceptedAt:new Date('2026-12-23T09:01:00Z'), terms };
const original = preserveAcceptedStandardRecovery(quote, accept)!;
const capture: VerifiedStandardCapture = { buyerId:'buyer-1',attemptId:'attempt-1',providerNamespace:'test-merchant',transactionId:'capture-1',
  currency:'NGN',netMinor:9750000,feeMinor:158630,grossMinor:9908630 };
const open = { sellerEligible:true,shopperEligible:true,exactStockAvailable:true };
const today = '2026-12-23';

function fixture(lockedOriginal: typeof original | null = original) {
  let state: { capture?: typeof capture; order?: string } = {};
  let serial = Promise.resolve();
  let current = terms;
  let wrongLink = false;
  let rejected = false;
  let competing = false;
  const claim = jest.fn(async (payment: typeof capture) => { if (competing || state.capture) return false; state.capture = payment; return true; });
  const place = jest.fn(async () => {
    if (rejected) throw new Error('stock changed during order');
    state.order = 'new-order';
    return {orderId:state.order,linkedAttemptId:capture.attemptId,linkedTransactionId:wrongLink ? 'different-txn' : capture.transactionId};
  });
  const db = {
    serializable<T>(body: (tx: StandardRecoveryTransaction) => Promise<T>): Promise<T> {
      const transaction = serial.then(async () => {
        const before = {...state};
        try { return await body({
          lockAttempt: async () => ({ attemptId:capture.attemptId,buyerId:capture.buyerId,eligibleReleasedAttempt:true,terminalReviewOrRefund:false,original:lockedOriginal,
            ...(state.order && state.capture ? { appliedCapture:{ providerNamespace:state.capture.providerNamespace,transactionId:state.capture.transactionId,orderId:state.order} } : {}) }),
          lockAndReadCurrentTerms: async () => ({terms:current, ...open}),
          claimUniqueOriginalCapture:claim,
          placeExactlyOneOrderAndPreserveEvidence:place,
        }); } catch(error) { state = before; throw error; }
      });
      serial = transaction.then(() => undefined, () => undefined);
      return transaction;
    },
  };
  return { db, claim, place, state: () => state, change: (value: typeof terms) => { current=value; },
    wrongLink: (value: boolean) => { wrongLink=value; }, reject: (value: boolean) => { rejected=value; }, compete: () => { competing=true; } };
}

describe('verified original capture recovery draft', () => {
  it('copies offered and accepted terms only within the quote window, rejects incompatible buyer, amounts, dates or quote', () => {
    expect(original.terms).toEqual(terms);
    expect(original.terms.lines[0]).not.toBe(terms.lines[0]);
    expect(preserveAcceptedStandardRecovery(quote, {...accept, acceptedAt: new Date(quote.expiresAt)})).toBeNull();
    expect(preserveAcceptedStandardRecovery(quote, {...accept, buyerId:'different'})).toBeNull();
    expect(preserveAcceptedStandardRecovery(quote, {...accept, quoteId:'other'})).toBeNull();
    expect(preserveAcceptedStandardRecovery(quote, {...accept, terms:{...terms, feeMinor:0}})).toBeNull();
    const invalid = {...terms, delivery:[{...terms.delivery[0],latestDate:'2026-02-30'}]};
    expect(preserveAcceptedStandardRecovery({...quote,terms:invalid}, {...accept,terms:invalid})).toBeNull();
  });

  it('separates delayed delivery requiring valid new consent, insufficient stock, incompatible cash/fee and unknown/legacy terms', () => {
    const changed = {...terms,delivery:[{...terms.delivery[0],latestDate:'2026-12-30'}]};
    expect(classifyStandardRecovery(original,capture,changed,open,today)).toEqual({kind:'CONFIRM',changes:['DELIVERY']});
    expect(classifyStandardRecovery(original,capture,terms,{...open,exactStockAvailable:false},today)).toEqual({kind:'REVIEW',reason:'UNAVAILABLE'});
    expect(classifyStandardRecovery(original,{...capture,feeMinor:0},terms,open,today)).toEqual({kind:'REVIEW',reason:'CAPTURE_MISMATCH'});
    expect(classifyStandardRecovery(null,capture,terms,open,today)).toEqual({kind:'REVIEW',reason:'UNKNOWN_TERMS'});
  });

  it('creates one linked order across concurrent duplicate delivery and does not claim a second transaction', async () => {
    const f = fixture();
    const same = await Promise.all(Array.from({length:5}, () => recoverVerifiedStandardCapture(f.db,capture,today)));
    expect(same.filter(row => row.kind === 'ORDER' && !row.alreadyPlaced)).toEqual([{kind:'ORDER',orderId:'new-order',alreadyPlaced:false}]);
    expect(same.filter(row => row.kind === 'ORDER' && row.alreadyPlaced)).toHaveLength(4);
    expect(f.claim).toHaveBeenCalledTimes(1);
    expect(f.place).toHaveBeenCalledTimes(1);
    await expect(recoverVerifiedStandardCapture(f.db,{...capture,transactionId:'another'},today)).resolves.toEqual({kind:'REVIEW',reason:'CAPTURE_MISMATCH'});
  });

  it('leaves evidence reusable after transactional failure or broken order linkage and never runs on changed terms', async () => {
    const f = fixture();
    f.change({...terms,delivery:[{...terms.delivery[0],latestDate:'2026-12-30'}]});
    await expect(recoverVerifiedStandardCapture(f.db,capture,today)).resolves.toEqual({kind:'CONFIRM',changes:['DELIVERY']});
    expect(f.claim).not.toHaveBeenCalled();
    f.change(terms);
    f.reject(true);
    await expect(recoverVerifiedStandardCapture(f.db,capture,today)).rejects.toThrow('stock changed');
    expect(f.state()).toEqual({});
    f.reject(false); f.wrongLink(true);
    await expect(recoverVerifiedStandardCapture(f.db,capture,today)).rejects.toThrow('not linked atomically');
    expect(f.state()).toEqual({});
    f.wrongLink(false);
    await expect(recoverVerifiedStandardCapture(f.db,capture,today)).resolves.toEqual({kind:'ORDER',orderId:'new-order',alreadyPlaced:false});
  });

  it('never places when the unique provider identity was claimed elsewhere', async () => {
    const f = fixture(); f.compete();
    await expect(recoverVerifiedStandardCapture(f.db,capture,today)).resolves.toEqual({kind:'REVIEW',reason:'CAPTURE_MISMATCH'});
    expect(f.place).not.toHaveBeenCalled();
  });
});

describe('draft Prisma recovery retry boundary', () => {
  const hooks = { readCurrentAndLock: jest.fn(), placeFromLockedOriginal: jest.fn() };
  const rawSerializationError = { code:'P2010', meta:{code:'40001'} };
  it.each([{code:'P2034'}, rawSerializationError,
    {code:'P2010',meta:{driverAdapterError:{cause:{originalCode:'40001'}}}},
    {code:'P2010',meta:{driverAdapterError:{cause:{code:'40001'}}}}])('retries only the recognized serializable transaction conflict %#', async error => {
    const transaction = jest.fn().mockRejectedValueOnce(error).mockResolvedValueOnce('recovered');
    const db = prismaStandardRecoveryDatabase({ $transaction: transaction } as any, hooks);
    await expect(db.serializable(async () => 'recovered')).resolves.toBe('recovered');
    expect(transaction).toHaveBeenCalledTimes(2);
  });
  it('stops after four whole transaction attempts and does not swallow serialization exhaustion', async () => {
    const transaction = jest.fn().mockRejectedValue(rawSerializationError);
    const db = prismaStandardRecoveryDatabase({ $transaction: transaction } as any, hooks);
    await expect(db.serializable(async () => 'never')).rejects.toEqual(rawSerializationError);
    expect(transaction).toHaveBeenCalledTimes(4);
  });
  it.each([{code:'P2010',meta:{code:'23505'}},
    {code:'P2010',meta:{driverAdapterError:{cause:{originalCode:'23505'}}}},
    {code:'P2002'},{code:'P2010',message:'40001'}])(
    'never retries an unrecognized raw-query or constraint failure %#', async error => {
      const transaction = jest.fn().mockRejectedValue(error);
      const db = prismaStandardRecoveryDatabase({ $transaction: transaction } as any, hooks);
      await expect(db.serializable(async () => 'never')).rejects.toEqual(error);
      expect(transaction).toHaveBeenCalledTimes(1);
    },
  );
});

describe('rated standard checkout delivery evidence', () => {
  const {delivery, ...checkoutTerms} = terms;
  const promise = {
    version: 1 as const, checkoutQuoteId: quote.quoteId, buyerId: terms.buyerId, currency: terms.currency,
    delivery: {...delivery[0]}, validUntil:'2026-12-23T09:03:00Z',
  };
  const offer = {
    quoteId:quote.quoteId, issuedAt:quote.issuedAt, expiresAt:quote.expiresAt, terms:checkoutTerms,
    selections:[{sellerId:delivery[0].sellerId,methodId:delivery[0].methodId,addressSnapshotId:delivery[0].addressSnapshotId}],
  };
  const acceptance = {buyerId:accept.buyerId,quoteId:accept.quoteId,acceptedAt:accept.acceptedAt,presentedTerms:terms};

  it('does not invent delivery from a missing, malformed, stale, mismatched or underfunded promise', () => {
    expect(bindStandardCheckoutDeliveryPromises(offer, [], today)).toBeNull();
    for (const change of [
      {...promise,checkoutQuoteId:'another'},
      {...promise,buyerId:'another'},
      {...promise,currency:'USD'},
      {...promise,validUntil:'2026-12-23T08:59:00Z'},
      {...promise,delivery:{...promise.delivery,methodId:'other-method'}},
      {...promise,delivery:{...promise.delivery,addressSnapshotId:'other-address'}},
      {...promise,delivery:{...promise.delivery,rateMinor:250001}},
      {...promise,delivery:{...promise.delivery,earliestDate:'2026-12-22'}},
      {...promise,delivery:{...promise.delivery,latestDate:'2026-02-30'}},
    ]) expect(bindStandardCheckoutDeliveryPromises(offer, [change], today)).toBeNull();
  });

  it('accepts only the exact delivered offer while both quotes are valid and detaches the evidence', () => {
    const rated = bindStandardCheckoutDeliveryPromises(offer, [promise], today);
    expect(rated?.expiresAt).toBe('2026-12-23T09:03:00.000Z');
    expect(acceptStandardCheckoutRecoveryQuote(rated, {...acceptance,acceptedAt:new Date(promise.validUntil)})).toBeNull();
    const changed = {...terms,delivery:[{...delivery[0],latestDate:'2026-12-31'}]};
    expect(acceptStandardCheckoutRecoveryQuote(rated, {...acceptance,presentedTerms:changed})).toBeNull();
    const stored = acceptStandardCheckoutRecoveryQuote(rated, acceptance);
    expect(stored?.terms).toEqual(terms);
    expect(stored?.terms.delivery[0]).not.toBe(promise.delivery);
  });

  it('passes real recovery orchestration only the exact stored promise; a changed window never claims capture', async () => {
    const rated = bindStandardCheckoutDeliveryPromises(offer, [promise], today);
    const stored = acceptStandardCheckoutRecoveryQuote(rated, acceptance);
    expect(stored).not.toBeNull();
    const f = fixture(stored);
    f.change({...terms,delivery:[{...delivery[0],latestDate:'2026-12-31'}]});
    await expect(recoverVerifiedStandardCapture(f.db,capture,today)).resolves.toEqual({kind:'CONFIRM',changes:['DELIVERY']});
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.place).not.toHaveBeenCalled();
    f.change(terms);
    await expect(recoverVerifiedStandardCapture(f.db,capture,today)).resolves.toEqual({kind:'ORDER',orderId:'new-order',alreadyPlaced:false});
    await expect(recoverVerifiedStandardCapture(f.db,capture,today)).resolves.toEqual({kind:'ORDER',orderId:'new-order',alreadyPlaced:true});
    expect(f.claim).toHaveBeenCalledTimes(1);
    expect(f.place).toHaveBeenCalledTimes(1);
    const legacy = fixture(null);
    await expect(recoverVerifiedStandardCapture(legacy.db,capture,today)).resolves.toEqual({kind:'REVIEW',reason:'UNKNOWN_TERMS'});
    expect(legacy.claim).not.toHaveBeenCalled();
  });
});
