import { Prisma } from '@prisma/client';
import { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from '../payment/paystack-customer-fee';
import { previewTestRefundPermit } from './sit-test-fee-refund-permit';
import { RefundProviderClient, RefundCapture, exactTestRefundHistoryEmpty } from './refund-provider.client';

const capture = (overrides: Partial<RefundCapture> = {}): RefundCapture => ({
  reference: 'TH-UC-1',
  provider: 'PAYSTACK',
  providerMode: 'test', paystackMerchantId: 'business', paystackEnvironment: 'test',
  providerTransactionId: '501',
  amount: new Prisma.Decimal('40.00'),
  currency: 'USD',
  settlementAmount: new Prisma.Decimal('54448.00'),
  settlementCurrency: 'NGN',
  sandboxSubjectId: 'buyer-1',
  ...overrides,
});

const json = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response;

describe('RefundProviderClient', () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;
  const client = new RefundProviderClient({
    PAYSTACK: 'https://paystack.test',
  });

  beforeEach(() => {
    process.env = { ...originalEnv, PAYSTACK_DEPLOYMENT: 'sit', PAYSTACK_MERCHANT_ID: 'business',
      PAYSTACK_SECRET_KEY: ['sk','test','a'.repeat(40)].join('_'), PAYSTACK_EXECUTION_SUSPENDED:'false', PAYSTACK_REFUND_ENABLED:'true',
      PAYSTACK_SANDBOX_ACTOR_IDS: ' Buyer-1 ,,other ' };
    delete process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES;
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterAll(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
  });

  it.each(['mock', '', 'unknown'])('rejects non-provider mode %s before contacting Paystack', async providerMode => {
    await expect(client.verifyCapture(capture({ providerMode }))).rejects.toThrow('REFUND_UNKNOWN_PROVIDER_MODE');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats what was charged, not the NGN settlement, as the refundable amount', () => {
    expect(client.chargedAmount(capture())).toEqual({
      currency: 'USD',
      amount: new Prisma.Decimal('40.00'),
    });
  });

  it('verifies a proven buyer-fee gross but submits only the authorized order net', async () => {
    const target = { amount: new Prisma.Decimal('107500'), currency: 'NGN' };
    const verified = capture({
      ...target, status: 'PAID', requestSnapshot: {
        customerFeePolicy: PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,
        customerFeeAcceptedAt: '2026-01-01T00:00:00Z',
      },
      responseSnapshot: {
        providerVerificationCurrency: 'NGN', providerVerificationAmount: '109238.58',
        providerVerificationTransactionId: '501', providerVerificationFeesMinor: 173858,
        providerCustomerFeeBreakdown: { outcome: 'PROVEN', orderNetMinor: 10750000, feeMinor: 173858, grossMinor: 10923858 },
      },
    });
    const response = (fields = {}) => json({ status: true, data: {
      id: 501, reference: 'TH-UC-1', status: 'success', amount: 10923858, currency: 'NGN', ...fields,
    } });
    fetchMock.mockResolvedValueOnce(response());
    await expect(client.verifyCapture(verified)).rejects.toMatchObject({ code: 'REFUND_ORIGINAL_CAPTURE_VERIFICATION_MISMATCH' });
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true);
    process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES = 'TH-UC-10';
    expect(client.chargedAmount(verified).amount.equals(target.amount)).toBe(true);
    process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES = verified.reference;
    expect(client.chargedAmount({ ...verified, providerMode: 'live', paystackEnvironment: 'live' }).amount.equals(target.amount)).toBe(true);
    fetchMock.mockResolvedValueOnce(response());
    await expect(client.verifyCapture(verified)).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(json({ status: true, data: { id: 9, status: 'pending', amount: 10750000, currency: 'NGN', transaction: { id: 501, reference: 'TH-UC-1' } } }));
    await client.submit(verified, target, 'Queue refund 1');
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).amount).toBe(10750000);
    for (const fields of [{ id: 502 }, { reference: 'wrong' }, { currency: 'USD' }, { amount: 10750000 }, { status: 'failed' }]) {
      fetchMock.mockResolvedValueOnce(response(fields));
      await expect(client.verifyCapture(verified)).rejects.toMatchObject({ code: 'REFUND_ORIGINAL_CAPTURE_VERIFICATION_MISMATCH' });
    }
    fetchMock.mockResolvedValueOnce(response());
    await expect(client.verifyCapture({ ...verified, requestSnapshot: null })).rejects.toMatchObject({ code: 'REFUND_ORIGINAL_CAPTURE_VERIFICATION_MISMATCH' });
  });

  it('accepts only an empty complete exact transaction refund list',()=>{
    expect(exactTestRefundHistoryEmpty({status:true,data:[],meta:{page:1,pageCount:0,total:0,skipped:0}})).toBe(true);
    for(const payload of [
      {status:true,data:[{id:'outside-history'}]}, {status:true,data:[],meta:{total:1}},
      {status:true,data:[],meta:{pageCount:2}}, {status:false,data:[]}, {status:true},
      {status:true,data:[]}, {status:true,data:[],meta:{}}, {status:true,data:[],meta:null},
      {status:true,data:[],meta:{page:1,pageCount:0,total:0}},
      {status:true,data:[],meta:{page:1,pageCount:0,total:0,skipped:1}},
      {status:true,data:[],meta:{page:1,pageCount:0,total:0,skipped:0,failedRefundCount:1}},
      {status:true,data:[],meta:{page:1,pageCount:0,total:null,skipped:0}},
      {status:true,data:[],meta:{page:"1",pageCount:0,total:0,skipped:0}},
    ])expect(exactTestRefundHistoryEmpty(payload)).toBe(false);
  });

  it('rejects a forged in-memory permit before any provider request',async()=>{
    const forged={permitId:'forged',reference:'TH-UC-1',transactionId:'501',merchantId:'business',buyerId:'buyer-1',netMinor:10000n,feeMinor:100n,grossMinor:10100n,consumedAt:Date.now(),validUntil:Date.now()+60000};
    await expect(client.verifyCapture(capture(),forged)).rejects.toMatchObject({code:'SIT_EXACT_TEST_REFUND_PERMIT_INVALID'});
    await expect(client.submit(capture(),{amount:new Prisma.Decimal('100.00'),currency:'NGN'},'forged',forged)).rejects.toMatchObject({code:'SIT_EXACT_TEST_REFUND_PERMIT_INVALID'});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('verifies the original capture in the charged currency', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        status: true,
        data: {
          id: 501,
          reference: 'TH-UC-1',
          status: 'success',
          amount: 4000,
          currency: 'USD',
        },
      }),
    );
    await expect(client.verifyCapture(capture())).resolves.toBeUndefined();

    fetchMock.mockResolvedValueOnce(
      json({
        status: true,
        data: {
          id: 501,
          reference: 'TH-UC-1',
          status: 'success',
          amount: 5444800,
          currency: 'NGN',
        },
      }),
    );
    await expect(client.verifyCapture(capture())).rejects.toMatchObject({
      code: 'REFUND_ORIGINAL_CAPTURE_VERIFICATION_MISMATCH',
    });
  });

  it.each([
    ['an unlisted buyer', 'stranger'],
    ['a missing buyer', null],
    ['a blank buyer', '  '],
  ])('refuses a SIT refund for %s before contacting Paystack', async (_label, sandboxSubjectId) => {
    const error = await client
      .submit(capture({ sandboxSubjectId }), { amount: new Prisma.Decimal('40.00'), currency: 'USD' }, 'n')
      .catch((caught) => caught);
    expect(error.code).toBe('REFUND_EXECUTION_SUSPENDED');
    expect(error.definitelyNotSubmitted).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('applies no subject check outside the SIT deployment', async () => {
    process.env.PAYSTACK_DEPLOYMENT = 'local';
    fetchMock.mockResolvedValueOnce(json({ status: true, data: { id: 9, status: 'pending', amount: 4000, currency: 'USD', merchant_note: 'n', transaction: { id: 501, reference: 'TH-UC-1' } } }));
    await client.submit(capture({ sandboxSubjectId: null }), { amount: new Prisma.Decimal('40.00'), currency: 'USD' }, 'n');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('submits the refund in the charged currency and its minor units', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        status: true,
        data: {
          id: 9,
          status: 'pending',
          amount: 4000,
          currency: 'USD',
          merchant_note: 'n',
          transaction: { id: 501, reference: 'TH-UC-1' },
        },
      }),
    );
    await client.submit(
      capture(),
      { amount: new Prisma.Decimal('40.00'), currency: 'USD' },
      'n',
    );
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({
      transaction: 'TH-UC-1',
      amount: 4000,
      currency: 'USD',
      merchant_note: 'n',
    });
  });

  it('looks refunds up with documented list parameters, retaining pagination when filtering is ignored', async () => {
    const other = (id: number) => ({
      id,
      status: 'pending',
      amount: 100,
      currency: 'NGN',
      merchant_note: 'other',
      transaction: id,
    });
    fetchMock
      .mockResolvedValueOnce(
        json({
          status: true,
          data: Array.from({ length: 100 }, (_, index) => other(1000 + index)),
        }),
      )
      .mockResolvedValueOnce(
        json({
          status: true,
          data: [
            {
              id: 9,
              status: 'pending',
              amount: 4000,
              currency: 'USD',
              merchant_note: 'ARU standard refund r1',
              transaction: 501,
            },
          ],
        }),
      );

    const since = new Date('2026-10-27T12:00:00Z');
    const found = await client.findByNote(
      capture(),
      'ARU standard refund r1',
      since,
    );

    expect(found).toHaveLength(1);
    expect(found?.[0]).toMatchObject({ id: '9', transactionId: '501' });
    const urls = fetchMock.mock.calls.map(([url]) => new URL(url as string));
    expect(urls.map((url) => [...url.searchParams.keys()].sort())).toEqual([
      ['from', 'page', 'perPage', 'transaction'],
      ['from', 'page', 'perPage', 'transaction'],
    ]);
    expect(urls.map((url) => url.searchParams.get('page'))).toEqual(['1', '2']);
    expect(Date.parse(urls[0].searchParams.get('from')!)).toBeLessThan(
      since.getTime(),
    );
  });

  it('finds a refund submitted under the legacy note when given both markers', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        status: true,
        data: [
          {
            id: 11,
            status: 'pending',
            amount: 4000,
            currency: 'USD',
            merchant_note: 'WIEZ standard refund r1',
            transaction: 501,
          },
        ],
      }),
    );

    const found = await client.findByNote(capture(), [
      'ARU standard refund r1',
      'WIEZ standard refund r1',
    ]);

    expect(found).toHaveLength(1);
    expect(found?.[0]).toMatchObject({ id: '11' });
  });

  it('reports unknown, never "none", when a page fails or there are too many pages', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: false }, 503));
    await expect(client.findByNote(capture(), 'm')).resolves.toBeNull();

    fetchMock.mockImplementation(async () =>
      json({
        status: true,
        data: Array.from({ length: 100 }, (_, id) => ({
          id,
          merchant_note: 'x',
        })),
      }),
    );
    await expect(client.findByNote(capture(), 'm')).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1 + 10);
  });
});


describe('exact permit preview-only diagnostic admission',()=>{
  const saved=process.env;
  const ref='synthetic-guard-reference';
  const order={id:'order',buyerId:'buyer',paymentReference:ref,currency:'NGN',paymentStatus:'PAID',status:'DISPUTED',lane:'ACTIVE',activatedAt:new Date()};
  const dispute={customOrderId:'order',openedById:'buyer',status:'OPEN',claimedByAdminId:'claimant',claimedAt:new Date()};
  function fixture(overrides:Record<string,unknown>={}) {return {
    customOrder:{findUnique:async()=>order},
    customOrderDispute:{findUnique:async()=>({...dispute,...overrides})},
    user:{findUnique:async({where}:{where:{id:string}})=>({role:where.id==='owner'?'SuperAdmin':'Admin',status:'ACTIVE',authVersion:0,mustResetPassword:false,selectedSitSuperAdminBinding:null})},
    adminPermissionGrant:{count:async()=>1},
    paymentAttempt:{findUnique:async()=>({buyerId:'buyer',createdAt:new Date(),reference:ref})},
  } as any;}
  beforeEach(()=>{process.env={...saved,APP_ENV:'sit',PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_EXECUTION_SUSPENDED:'false',PAYSTACK_REFUND_ENABLED:'true',PAYSTACK_SANDBOX_ACTOR_IDS:'buyer'};});
  afterAll(()=>{process.env=saved;});
  it.each([
    ['APP_ENV','production','ENVIRONMENT'],['PAYSTACK_DEPLOYMENT','test','ENVIRONMENT'],
    ['PAYSTACK_EXECUTION_SUSPENDED','true','EXECUTION_SUSPENDED'],['PAYSTACK_REFUND_ENABLED','false','REFUND_DISABLED'],
    ['PAYSTACK_SANDBOX_ACTOR_IDS','other','SHOPPER_NOT_ADMITTED'],
    ['PAYSTACK_MERCHANT_ID','','MERCHANT_UNAVAILABLE'],
  ])('returns only the coarse guard code for %s',async(key,value,category)=>{
    process.env[key]=value;
    try {await previewTestRefundPermit(fixture(),'order','dispute','owner',ref);throw Error('unexpected success');}
    catch(e) {expect((e as any).getResponse()).toEqual({message:'Exact sandbox refund admission is unavailable',code:'SIT_TEST_REFUND_GUARD_'+category});}
  });
  it('does not disclose guard categories for a wrong reference or unclaimed case',async()=>{
    process.env.PAYSTACK_REFUND_ENABLED='false';
    await expect(previewTestRefundPermit(fixture(),'order','dispute','owner','wrong')).rejects.toThrow('RECONCILIATION');
    await expect(previewTestRefundPermit(fixture({claimedByAdminId:null}),'order','dispute','owner',ref)).rejects.toThrow('RECONCILIATION');
  });
});
