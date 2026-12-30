import { acceptDurableStandardDeliveryQuote, retireCompletedStandardDeliveryQuote, saveStandardDeliveryQuote } from './standard-delivery-quote-ledger';
import { bindSellerRatedStandardRecovery } from './seller-rated-standard-recovery';
import { estimatePaystackLocalCustomerFee, provePaystackCustomerFee, PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from './paystack-customer-fee';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { prismaStandardRecoveryDatabase } from './standard-capture-recovery-prisma';
import { preserveAcceptedStandardRecovery, recoverVerifiedStandardCapture, type StandardRecoveryTermsV2 } from './standard-capture-recovery-v2';

const { Client } = require('pg');
const integration = process.env.RUN_PAYMENT_REVIEW_SLA_PG_TESTS === '1' ? describe : describe.skip;

integration('original capture recovery PostgreSQL fences', () => {
  jest.setTimeout(120000);
  let database = '';
  let admin: any;
  let prisma: PrismaClient;
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (!['localhost','127.0.0.1','[::1]'].includes(url.hostname)) throw new Error('Recovery fixture requires disposable local PostgreSQL');
    database = 'wiez_capture_recovery_' + randomUUID().replaceAll('-', '');
    url.pathname = '/postgres';
    admin = new Client({ connectionString: url.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    url.pathname = '/' + database;
    const setup = new Client({ connectionString: url.toString() });
    await setup.connect();
    await setup.query(`
      CREATE TABLE "PaymentAttempt" (id uuid PRIMARY KEY, reference text UNIQUE NOT NULL, "buyerId" uuid NOT NULL,
        "checkoutSessionId" uuid UNIQUE NOT NULL, "customOrderId" uuid, status text NOT NULL, "subjectType" text NOT NULL,
        provider text NOT NULL, "providerMode" text NOT NULL, "paystackEnvironment" text NOT NULL, "paystackMerchantId" text NOT NULL,
        currency text NOT NULL, "holdReleasedAt" timestamp, "orderIds" text[] NOT NULL DEFAULT '{}', "providerTransactionId" text,
        "requestSnapshot" jsonb, "responseSnapshot" jsonb);
      CREATE TYPE "CheckoutSessionStatus" AS ENUM ('PENDING_PAYMENT','PAYMENT_PROCESSING','COMPLETED','EXPIRED');
      CREATE TABLE "CheckoutSession" (id uuid PRIMARY KEY, "buyerId" uuid NOT NULL, status "CheckoutSessionStatus" NOT NULL, "failureReason" text);
      CREATE TABLE "StandardDeliveryCheckoutQuote" (id uuid PRIMARY KEY, "buyerId" uuid NOT NULL, "addressId" text NOT NULL,
        offer jsonb NOT NULL, windows jsonb NOT NULL, "createdAt" timestamp NOT NULL DEFAULT now(), "expiresAt" timestamp NOT NULL,
        "acceptedAt" timestamp, "checkoutSessionId" uuid UNIQUE);
      CREATE TABLE "Order" ("_id" uuid PRIMARY KEY, "unifiedCheckoutSessionId" uuid, "buyerId" uuid,
        "paymentReference" text, currency text, "paymentStatus" text, "totalAmount" numeric(10,2) NOT NULL,
        "brandId" uuid, "deliveryPromise" jsonb);
      CREATE TABLE "PaymentCaptureEvidence" (id uuid PRIMARY KEY, "paymentAttemptId" uuid NOT NULL REFERENCES "PaymentAttempt"(id),
        provider text NOT NULL, environment text NOT NULL, "paystackMerchantId" text, "providerTransactionId" text NOT NULL,
        reference text NOT NULL, currency text NOT NULL, "amountMinor" bigint NOT NULL,
        disposition text NOT NULL, "discoverySource" text NOT NULL, "createdAt" timestamp NOT NULL DEFAULT now(),
        UNIQUE (provider, environment, "providerTransactionId"));
    `);
    await setup.end();
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) } as any);
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin?.end();
  });

  async function fixture(transactionId = randomUUID(), wrongPayment = false, scenario: 'normal' | 'legacy' | 'changed-price' | 'stock' = 'normal') {
    const attemptId = randomUUID(), sessionId = randomUUID(), buyerId = randomUUID(), sellerId = randomUUID();
    const reference = 'TH-UC-fixture-' + randomUUID();
    const terms: StandardRecoveryTermsV2 = {
      version: 2, buyerId, currency: 'NGN', subtotalMinor: 9500000, shippingMinor: 250000, discountMinor: 0,
      netMinor: 9750000, feeMinor: 158630, grossMinor: 9908630, feePolicyVersion: 'fee-v1', checkoutTermsVersion: 'checkout-v1',
      lines: [{ lineId:'line',sellerId,itemId:'item',itemName:'Outfit',variantId:'variant',size:'M',color:'Indigo',
        quantity:1,unitMinor:9500000,inventoryPolicyVersion:'inventory-v1',fittingPolicyVersion:'fitting-v1' }],
      delivery: [{ sellerId,methodId:'tracked',rateMinor:250000,addressSnapshotId:'addr',earliestDate:'2026-12-25',latestDate:'2026-12-28',termsVersion:'delivery-v1' }],
      sellerTerms: [{ sellerId,returnsPolicyVersion:'return-v1',cancellationPolicyVersion:'cancel-v1' }],
    };
    const original = preserveAcceptedStandardRecovery({
      quoteId:'quote', issuedAt:'2026-12-23T09:00:00Z', expiresAt:'2026-12-23T09:05:00Z', terms,
    }, { buyerId,quoteId:'quote',acceptedAt:new Date('2026-12-23T09:01:00Z'),terms })!;
    await prisma.$executeRaw`
      INSERT INTO "CheckoutSession" (id,"buyerId",status,"failureReason") VALUES (${sessionId}::uuid,${buyerId}::uuid,'EXPIRED','ATTEMPT_EXPIRED')
    `;
    await prisma.$executeRaw`
      INSERT INTO "PaymentAttempt" (id,reference,"buyerId","checkoutSessionId",status,"subjectType",provider,"providerMode",
        "paystackEnvironment","paystackMerchantId",currency,"holdReleasedAt","requestSnapshot","responseSnapshot")
      VALUES (${attemptId}::uuid,${reference},${buyerId}::uuid,${sessionId}::uuid,'EXPIRED','UNIFIED_CHECKOUT','PAYSTACK','test',
        'test','fixture-merchant','NGN',now(),${JSON.stringify(scenario === 'legacy' ? { legacySnapshot: { totalMinor: 9750000 } } : {standardRecoveryV2:original})}::jsonb,'{}'::jsonb)
    `;
    const current = scenario === 'changed-price' ? { ...terms, subtotalMinor: 9600000, netMinor: 9850000, grossMinor: 10008630, lines: terms.lines.map(line => ({...line,unitMinor:9600000})) } : terms;
    const db = prismaStandardRecoveryDatabase(prisma, {
      readCurrentAndLock: async () => ({terms:current, sellerEligible:true,shopperEligible:true,exactStockAvailable:scenario !== 'stock'}),
      placeFromLockedOriginal: async (tx, attempt, {verified}) => {
        const orderId = randomUUID();
        await tx.$executeRaw`
          INSERT INTO "Order" ("_id","unifiedCheckoutSessionId","buyerId","paymentReference",currency,"paymentStatus","totalAmount")
          VALUES (${orderId}::uuid,${attempt.checkoutSessionId}::uuid,${attempt.buyerId}::uuid,${attempt.reference},'NGN','PAID',${wrongPayment ? 97000 : 97500})
        `;
        await tx.$executeRaw`
          UPDATE "PaymentAttempt" SET status='PAID',"orderIds"=ARRAY[${orderId}]::text[],"providerTransactionId"=${verified.transactionId}
            WHERE id=${attempt.id}::uuid
        `;
        return {orderId,linkedAttemptId:attempt.id,linkedTransactionId:verified.transactionId};
      },
    });
    const verified = { buyerId,attemptId,providerNamespace:'PAYSTACK:test:fixture-merchant',transactionId,currency:'NGN',netMinor:9750000,feeMinor:158630,grossMinor:9908630 };
    const run = () => recoverVerifiedStandardCapture(db,verified,'2026-12-23');
    const counts = async () => {
      const [result] = await prisma.$queryRaw<{orders: bigint; captures: bigint}[]>`
        SELECT (SELECT count(*) FROM "Order" WHERE "unifiedCheckoutSessionId"=${sessionId}::uuid) AS orders,
          (SELECT count(*) FROM "PaymentCaptureEvidence" WHERE "paymentAttemptId"=${attemptId}::uuid) AS captures
      `;
      return result;
    };
    const snapshot = async () => (await prisma.$queryRaw<Array<{requestSnapshot:unknown;status:string;providerTransactionId:string|null;orderIds:string[]}>>`
      SELECT "requestSnapshot",status,"providerTransactionId","orderIds" FROM "PaymentAttempt" WHERE id=${attemptId}::uuid`)[0];
    return {run,counts,snapshot};
  }

  it('binds one exact checkout, rejects stale terms, proves provider fee, and retires only after the order promise is stored', async () => {
    const buyerId = randomUUID(), sellerId = randomUUID(), quoteId = randomUUID(), sessionId = randomUUID();
    const when = new Date('2026-12-23T09:01:00Z');
    const whenIssued = new Date('2026-12-23T09:00:00Z');
    const base = { sellerId, methodId: 'ground', addressSnapshotId: 'owned-confirmed-address', countryCode: 'NG', subdivisionCode: 'LA' };
    const config = { countryCode: 'NG', subdivisionCode: 'LA', methodId: 'ground', currency: 'NGN',
      calendar: 'CALENDAR_DAYS', timeZone: 'Africa/Lagos', dispatchMinDays: 1, dispatchMaxDays: 2,
      transitMinDays: 3, transitMaxDays: 5, rateMinor: 250000 };
    const estimated = estimatePaystackLocalCustomerFee(9750000);
    const terms: Omit<StandardRecoveryTermsV2, 'delivery'> = {
      version: 2, buyerId, currency: 'NGN', subtotalMinor: 9500000, shippingMinor: 250000, discountMinor: 0,
      netMinor: estimated.orderNetMinor, feeMinor: estimated.feeMinor, grossMinor: estimated.grossMinor,
      feePolicyVersion: PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, checkoutTermsVersion: 'legal-fixture',
      lines: [{ lineId: 'line', sellerId, itemId: 'item', itemName: 'Outfit', variantId: 'variant',
        size: 'M', color: 'Indigo', quantity: 1, unitMinor: 9500000, inventoryPolicyVersion: 'reserved',
        fittingPolicyVersion: 'no fitting' }],
      sellerTerms: [{ sellerId, returnsPolicyVersion: 'returns-policy', cancellationPolicyVersion: 'none' }],
    };
    const candidate = (rule = config) => bindSellerRatedStandardRecovery({
      quoteId, issuedAt: whenIssued.toISOString(), expiresAt: '2026-12-23T09:05:00Z', terms, selections: [base],
    }, [base], new Map([[sellerId, [rule]]]), whenIssued)!;
    const original = candidate();
    await saveStandardDeliveryQuote(prisma, 'owned', original);
    await prisma.$executeRaw`INSERT INTO "CheckoutSession" (id,"buyerId",status)
      VALUES (${sessionId}::uuid,${buyerId}::uuid,'PAYMENT_PROCESSING')`;
    const input = { buyerId, quoteId, sessionId, addressId: 'owned', now: when };
    const paystackInitialize = jest.fn().mockResolvedValue({ reference: 'fixture-ref' });
    const initialize = async (current = original, progress = input) => {
      const accepted = await prisma.$transaction(tx => acceptDurableStandardDeliveryQuote(tx, progress, current));
      await paystackInitialize({ amount: accepted.terms.netMinor, currency: accepted.terms.currency });
      return accepted;
    };
    await expect(initialize(candidate({ ...config, dispatchMaxDays: 3 }))).rejects.toMatchObject({
      response: { code: 'STANDARD_DELIVERY_REQUOTE_REQUIRED' } });
    await expect(initialize(original, { ...input, now: new Date('2026-12-23T09:06:00Z') })).rejects.toMatchObject({
      response: { code: 'STANDARD_DELIVERY_REQUOTE_REQUIRED' } });
    expect(paystackInitialize).not.toHaveBeenCalled();

    const results = await Promise.allSettled([initialize(), initialize()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(paystackInitialize).toHaveBeenCalledTimes(1);
    expect(paystackInitialize).toHaveBeenCalledWith({ amount: 9750000, currency: 'NGN' });
    const proof = provePaystackCustomerFee({ policy: PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, currency: 'NGN',
      expectedNetMinor: 9750000, evidence: { amount: estimated.grossMinor, requested_amount: 9750000,
        fees: estimated.feeMinor, status: 'success', currency: 'NGN', channel: 'card', authorization: { country_code: 'NG' } } });
    expect(proof).toMatchObject({ outcome: 'PROVEN', orderNetMinor: 9750000, feeMinor: estimated.feeMinor });

    await prisma.$transaction(tx => retireCompletedStandardDeliveryQuote(tx, sessionId));
    expect(await prisma.standardDeliveryCheckoutQuote.findUnique({ where: { id: quoteId } })).not.toBeNull();
    await prisma.$transaction(async tx => {
      const orderId = randomUUID();
      const window = original.windows[0];
      const orderPromise = { version: 1, sellerId, methodId: 'ground', currency: 'NGN', calendar: window.calendar,
        timeZone: window.timeZone, checkoutDate: window.checkoutDate, dispatchEarliestDate: window.earliestDispatchDate,
        dispatchLatestDate: window.latestDispatchDate, deliveryEarliestDate: window.earliestDate,
        deliveryLatestDate: window.latestDate, rateMinor: window.rateMinor };
      await tx.$executeRaw`INSERT INTO "Order" ("_id","brandId", "unifiedCheckoutSessionId", "buyerId",
        "paymentReference", currency, "paymentStatus", "totalAmount", "deliveryPromise")
        VALUES (${orderId}::uuid,${sellerId}::uuid,${sessionId}::uuid,${buyerId}::uuid,'fixture-ref',
          'NGN','PAID',97500,${JSON.stringify(orderPromise)}::jsonb)`;
      await tx.$executeRaw`UPDATE "CheckoutSession" SET status='COMPLETED' WHERE id=${sessionId}::uuid`;
      await retireCompletedStandardDeliveryQuote(tx, sessionId);
    });
    expect(await prisma.standardDeliveryCheckoutQuote.findUnique({ where: { id: quoteId } })).toBeNull();
  });

  it('recovers a durable seller-rated capture exactly once, retaining evidence on changed terms and retiring after committed order', async () => {
    const buyerId = randomUUID(), sellerId = randomUUID(), sessionId = randomUUID(), attemptId = randomUUID();
    const quoteId = randomUUID(), transactionId = randomUUID(), reference = 'TH-UC-fixture-' + randomUUID();
    const issued = new Date('2026-12-23T09:00:00Z'), acceptedAt = new Date('2026-12-23T09:01:00Z');
    const selection = { sellerId, methodId: 'standard', addressSnapshotId: 'confirmed-address', countryCode: 'NG', subdivisionCode: 'LA' };
    const fee = estimatePaystackLocalCustomerFee(9750000);
    const policy = { countryCode: 'NG', subdivisionCode: 'LA', methodId: 'standard', currency: 'NGN',
      calendar: 'CALENDAR_DAYS', timeZone: 'Africa/Lagos', dispatchMinDays: 1, dispatchMaxDays: 2,
      transitMinDays: 3, transitMaxDays: 5, rateMinor: 250000 };
    const terms: Omit<StandardRecoveryTermsV2, 'delivery'> = {
      version: 2, buyerId, currency:'NGN', subtotalMinor:9500000, shippingMinor:250000, discountMinor:0,
      netMinor: fee.orderNetMinor, feeMinor: fee.feeMinor, grossMinor: fee.grossMinor,
      feePolicyVersion:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, checkoutTermsVersion:'payment-policy-v1',
      lines:[{lineId:'line',sellerId,itemId:'item',itemName:'Outfit',variantId:'variant',size:'M',color:'Indigo',
        quantity:1,unitMinor:9500000,inventoryPolicyVersion:'reserved',fittingPolicyVersion:'none'}],
      sellerTerms:[{sellerId,returnsPolicyVersion:'returns-v1',cancellationPolicyVersion:'none'}],
    };
    const offerFrom = (rule = policy) => bindSellerRatedStandardRecovery({
      quoteId, issuedAt:issued.toISOString(), expiresAt:'2026-12-23T09:05:00Z',
      terms, selections:[selection],
    }, [selection], new Map([[sellerId,[rule]]]), issued)!;
    const original = offerFrom();
    await saveStandardDeliveryQuote(prisma,'owned',original);
    await prisma.$executeRaw`INSERT INTO "CheckoutSession" (id,"buyerId",status)
      VALUES (${sessionId}::uuid,${buyerId}::uuid,'PAYMENT_PROCESSING')`;
    const accepted = await prisma.$transaction(tx => acceptDurableStandardDeliveryQuote(tx, {
      buyerId,addressId:'owned',sessionId,quoteId,now:acceptedAt,
    }, original));
    await prisma.$executeRaw`UPDATE "CheckoutSession" SET status='EXPIRED',"failureReason"='ATTEMPT_EXPIRED' WHERE id=${sessionId}::uuid`;
    await prisma.$executeRaw`INSERT INTO "PaymentAttempt" (id,reference,"buyerId","checkoutSessionId",status,"subjectType",
      provider,"providerMode","paystackEnvironment","paystackMerchantId",currency,"holdReleasedAt","requestSnapshot","responseSnapshot")
      VALUES (${attemptId}::uuid,${reference},${buyerId}::uuid,${sessionId}::uuid,'EXPIRED','UNIFIED_CHECKOUT',
        'PAYSTACK','test','test','fixture-merchant','NGN',now(),${JSON.stringify({standardRecoveryV2:accepted})}::jsonb,'{}'::jsonb)`;
    const provider = { initialize:jest.fn(), verify:jest.fn().mockResolvedValue({
      status:'success',currency:'NGN',channel:'card',authorization:{country_code:'NG'},
      amount:fee.grossMinor,requested_amount:9750000,fees:fee.feeMinor, id:transactionId,
    }) };
    const place = jest.fn();
    let current = offerFrom({...policy,transitMaxDays:6}).offer.terms;
    const db = prismaStandardRecoveryDatabase(prisma, {
      readCurrentAndLock:async () => ({terms:current,sellerEligible:true,shopperEligible:true,exactStockAvailable:true}),
      placeFromLockedOriginal:async (tx,attempt,{verified}) => {
        place();
        const orderId = randomUUID(), window = original.windows[0];
        const deliveryPromise = {version:1,sellerId,methodId:selection.methodId,currency:'NGN',calendar:window.calendar,
          timeZone:window.timeZone,checkoutDate:window.checkoutDate,dispatchEarliestDate:window.earliestDispatchDate,
          dispatchLatestDate:window.latestDispatchDate,deliveryEarliestDate:window.earliestDate,
          deliveryLatestDate:window.latestDate,rateMinor:window.rateMinor};
        await tx.$executeRaw`INSERT INTO "Order" ("_id","brandId","unifiedCheckoutSessionId","buyerId",
          "paymentReference",currency,"paymentStatus","totalAmount","deliveryPromise")
          VALUES (${orderId}::uuid,${sellerId}::uuid,${sessionId}::uuid,${buyerId}::uuid,${reference},
          'NGN','PAID',97500,${JSON.stringify(deliveryPromise)}::jsonb)`;
        await tx.$executeRaw`UPDATE "PaymentAttempt" SET status='PAID',"orderIds"=ARRAY[${orderId}]::text[],
          "providerTransactionId"=${verified.transactionId} WHERE id=${attempt.id}::uuid`;
        await tx.$executeRaw`UPDATE "CheckoutSession" SET status='COMPLETED' WHERE id=${sessionId}::uuid`;
        await retireCompletedStandardDeliveryQuote(tx,sessionId);
        return {orderId,linkedAttemptId:attempt.id,linkedTransactionId:verified.transactionId};
      },
    });
    const receive = async () => {
      const evidence = await provider.verify(reference);
      const proof = provePaystackCustomerFee({policy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,currency:'NGN',
        expectedNetMinor:9750000,evidence});
      if (proof.outcome !== 'PROVEN') throw new Error('Provider proof rejected');
      return recoverVerifiedStandardCapture(db,{buyerId,attemptId,providerNamespace:'PAYSTACK:test:fixture-merchant',
        transactionId:String(evidence.id),currency:'NGN',netMinor:proof.orderNetMinor,feeMinor:proof.feeMinor,
        grossMinor:proof.grossMinor},'2026-12-23');
    };
    const held = await receive();
    expect(held.kind).toBe('CONFIRM');
    expect(place).not.toHaveBeenCalled();
    expect(await prisma.standardDeliveryCheckoutQuote.findUnique({where:{id:quoteId}})).not.toBeNull();
    current = original.offer.terms;
    const callbacks = await Promise.all([receive(),receive(),receive()]);
    expect(callbacks.filter(outcome => outcome.kind === 'ORDER' && !outcome.alreadyPlaced)).toHaveLength(1);
    expect(callbacks.filter(outcome => outcome.kind === 'ORDER' && outcome.alreadyPlaced)).toHaveLength(2);
    expect(place).toHaveBeenCalledTimes(1);
    expect(provider.initialize).not.toHaveBeenCalled();
    expect(await prisma.standardDeliveryCheckoutQuote.findUnique({where:{id:quoteId}})).toBeNull();
    const [counts] = await prisma.$queryRaw<{orders:bigint;captures:bigint}[]>`
      SELECT (SELECT count(*) FROM "Order" WHERE "unifiedCheckoutSessionId"=${sessionId}::uuid) AS orders,
        (SELECT count(*) FROM "PaymentCaptureEvidence" WHERE "paymentAttemptId"=${attemptId}::uuid) AS captures`;
    expect(counts).toEqual({orders:1n,captures:1n});
  });

  it('serializes repeated arrivals for one checkout and fences the same provider transaction across another checkout', async () => {
    const transactionId = randomUUID();
    const one = await fixture(transactionId);
    const two = await fixture(transactionId);
    const results = await Promise.all([one.run(),one.run(),one.run()]).catch((error: unknown) => {
      const e = error as { code?: string; meta?: {code?: string; driverAdapterError?: {cause?: { originalCode?: string; code?: string } } } };
      console.error('Unexpected recovery retry shape', {
        code: e?.code, metaCode: e?.meta?.code, metaKeys: Object.keys(e?.meta ?? {}),
        driverOriginalCode: e?.meta?.driverAdapterError?.cause?.originalCode,
        driverCode: e?.meta?.driverAdapterError?.cause?.code,
      });
      throw error;
    });
    expect(results.filter(r => r.kind === 'ORDER' && !r.alreadyPlaced)).toHaveLength(1);
    expect(results.filter(r => r.kind === 'ORDER' && r.alreadyPlaced)).toHaveLength(2);
    expect(await one.counts()).toEqual({orders:1n,captures:1n});
    await expect(two.run()).resolves.toEqual({kind:'REVIEW',reason:'CAPTURE_MISMATCH'});
    expect(await two.counts()).toEqual({orders:0n,captures:0n});
  });

  it('fences two simultaneous checkouts contending for one provider transaction', async () => {
    const transactionId = randomUUID();
    const first = await fixture(transactionId);
    const second = await fixture(transactionId);
    const outcomes = await Promise.all([first.run(), second.run()]);
    expect(outcomes.filter(outcome => outcome.kind === 'ORDER' && !outcome.alreadyPlaced)).toHaveLength(1);
    expect(outcomes.filter(outcome => outcome.kind === 'REVIEW')).toEqual([{kind:'REVIEW',reason:'CAPTURE_MISMATCH'}]);
    const counts = await Promise.all([first.counts(), second.counts()]);
    expect(counts.reduce((sum, row) => sum + row.orders, 0n)).toBe(1n);
    expect(counts.reduce((sum, row) => sum + row.captures, 0n)).toBe(1n);
  });

  it('leaves legacy, changed-price and unavailable-stock attempts review-only across repeated arrivals, without claiming or reconstructing', async () => {
    for (const [scenario, reason] of [
      ['legacy','UNKNOWN_TERMS'], ['changed-price','CAPTURE_MISMATCH'], ['stock','UNAVAILABLE'],
    ] as const) {
      const item = await fixture(randomUUID(), false, scenario);
      const before = await item.snapshot();
      const outcomes = await Promise.all([item.run(),item.run(),item.run()]);
      expect(outcomes).toEqual(Array(3).fill({kind:'REVIEW',reason}));
      expect(await item.counts()).toEqual({orders:0n,captures:0n});
      expect(await item.snapshot()).toEqual(before);
    }
  });

  it('rolls back the candidate order, attempt transition and uniquely claimed evidence on original-total mismatch', async () => {
    const one = await fixture(undefined,true);
    await expect(one.run()).rejects.toThrow(/authoritative order/);
    expect(await one.counts()).toEqual({orders:0n,captures:0n});
  });
});
