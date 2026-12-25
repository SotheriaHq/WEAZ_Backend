import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { NestFactory } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaModule } from 'src/prisma/prisma.module';
import { RefundProviderClient } from './refund-provider.client';
import { PrivateRestrictedRefundTransport } from './isolated-restricted-refund-transport';
import { PrivateRestrictedRefundProvider } from './isolated-restricted-refund-provider';
import { LedgerService } from './ledger.service';
import { CustomOrderQueueRefundsService } from 'src/custom-orders/queue/custom-order-queue-refunds.service';
import * as queries from 'src/custom-orders/queue/queue-refund-query';
import * as leases from './refund-lease-query';
import * as ceiling from './capture-refund-ceiling';
import * as permits from './sit-test-fee-refund-permit';
import { assertOrdinaryRuntimeAllowed, assertIsolatedRefundRow, assertIsolatedRefundPilot, readIsolatedRefundScope } from './isolated-refund-profile';
import { IsolatedRefundWorkerModule, runIsolatedRefundWorker } from './isolated-refund-worker';

const buyer = '11111111-1111-4111-8111-111111111111';
const order = '22222222-2222-4222-8222-222222222222';
const refund = '33333333-3333-4333-8333-333333333333';
const permitId = '44444444-4444-4444-8444-444444444444';
const pilotId='66666666-6666-4666-8666-666666666666';
const capture = '55555555-5555-4555-8555-555555555555';
const merchant = 'dedicated-synthetic-merchant';
const run = 'a'.repeat(24);
const env = (): NodeJS.ProcessEnv => ({
  ARU_ISOLATED_REFUND_RUNTIME: 'exact-refund-worker-v1',
  ARU_ISOLATED_REFUND_RUN_ID: run,
  ARU_ISOLATED_REFUND_DB_PORT: '35432',
  ARU_ISOLATED_REFUND_REDIS_PORT: '36379',
  ARU_ISOLATED_REFUND_PILOT_ID: pilotId,
  ARU_ISOLATED_REFUND_STAGE: 'SUBMIT',
  ARU_ISOLATED_REFUND_REFERENCE: 'synthetic-refund-only',
  ARU_ISOLATED_REFUND_MERCHANT_ID: merchant,
  ARU_ISOLATED_REFUND_BUYER_ID: buyer,
  ARU_ISOLATED_REFUND_ORDER_ID: order,
  ARU_ISOLATED_REFUND_REFUND_ID: refund,
  ARU_ISOLATED_REFUND_PERMIT_ID: permitId,
  ARU_ISOLATED_REFUND_NET_MINOR: '100000',
  ARU_ISOLATED_REFUND_GROSS_MINOR: '101600',
  DATABASE_URL: 'postgresql://fixture:fixture-only@127.0.0.1:35432/aru_isolated_refund_' + run,
  REDIS_URL: 'redis://:fixture-only@127.0.0.1:36379/0',
  APP_ENV: 'sit', PAYSTACK_DEPLOYMENT: 'sit', PAYSTACK_MERCHANT_ID: merchant,
  ARU_RESTRICTED_TEST_REFUND_KEY: ['rk','test','x'.repeat(40)].join('_'),
  PAYSTACK_EXECUTION_SUSPENDED: 'false', PAYSTACK_REFUND_ENABLED: 'true',
  PAYSTACK_SANDBOX_ACTOR_IDS: buyer, CUSTOM_ORDER_QUEUE_REFUND_SIMULATION_ENABLED: 'false',
  PAYSTACK_INITIALIZE_ENABLED: 'false', PAYSTACK_SAVED_CHARGE_ENABLED: 'false',
  PAYSTACK_RENEWAL_ENABLED: 'false', PAYSTACK_DESTINATION_ENABLED: 'false',
  PAYSTACK_PAYOUT_TRANSFERS_ENABLED: 'false', PAYSTACK_PAYOUT_FINALIZE_ENABLED: 'false',
});
const row = () => ({
  id: refund, customOrderId: order, paymentAttemptId: capture,
  currency: 'NGN', amount: new Prisma.Decimal('1000'), status: 'REQUESTED',
  attempts: 0, providerRefundId: null as string | null,
  paymentAttempt: {reference: 'synthetic-refund-only', provider: 'PAYSTACK',
    providerMode: 'test', paystackEnvironment: 'test', paystackMerchantId: merchant },
  customOrder: { buyerId: buyer },
});
const permit = () => ({
  id: permitId, paymentAttemptId: capture, reference: 'synthetic-refund-only',
  customOrderId: order, buyerId: buyer, merchantId: merchant, netMinor: 100000n,
  grossMinor: 101600n, revokedAt: null, consumedAt: null, consumedRefundId: null,
  expiresAt: new Date(Date.now() + 600_000),
});
const before = process.env;
afterEach(() => { process.env = before; jest.restoreAllMocks(); });
describe('isolated refund environment and worker guard', () => {
  it('allows normal runtime only when no pilot marker is present', () => {
    expect(() => assertOrdinaryRuntimeAllowed({APP_ENV:'sit'})).not.toThrow();
    expect(() => assertOrdinaryRuntimeAllowed(env())).toThrow('ISOLATED_REFUND_RUNTIME_DENIED');
    expect(() => assertOrdinaryRuntimeAllowed({ARU_ISOLATED_REFUND_RUNTIME:''})).toThrow();
    expect(() => assertOrdinaryRuntimeAllowed({APP_ENV:'sit',DATABASE_URL:'postgresql://fixture:fixture-only@127.0.0.1:35432/aru_isolated_refund_'+run})).toThrow();
  });
  it('rejects full API/worker bootstraps before module setup and has no general scheduling module', () => {
    const root = join(__dirname,'..');
    for (const file of ['app.module.ts','queue/queue-worker.module.ts']) {
      const text = readFileSync(join(root,file),'utf8');
      expect(text.indexOf('assertOrdinaryRuntimeAllowed();')).toBeGreaterThan(0);
      expect(text.indexOf('assertOrdinaryRuntimeAllowed();')).toBeLessThan(text.indexOf('@Module({'));
    }
    expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, IsolatedRefundWorkerModule)).toEqual([PrismaModule]);
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, IsolatedRefundWorkerModule)).toEqual(expect.arrayContaining([LedgerService,CustomOrderQueueRefundsService,
      {provide:PrivateRestrictedRefundTransport,useFactory:expect.any(Function)},
      {provide:RefundProviderClient,useClass:PrivateRestrictedRefundProvider}]));
    expect(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, IsolatedRefundWorkerModule) ?? []).toEqual([]);
  });
  it('fails before Nest or a DB is initialized when profile is absent', async () => {
    process.env = {};
    const boot = jest.spyOn(NestFactory,'createApplicationContext');
    await expect(runIsolatedRefundWorker()).rejects.toThrow('ISOLATED_REFUND_RUNTIME_DENIED');
    expect(boot).not.toHaveBeenCalled();
  });
  it('admits one immutable exact TEST submission or linked poll only', () => {
    const scope = readIsolatedRefundScope(env(), false);
    expect(Object.isFrozen(scope)).toBe(true);
    assertIsolatedRefundRow(scope,row());
    assertIsolatedRefundRow(scope,{...row(),status:'SUBMITTING',attempts:1},true);
    const poll = readIsolatedRefundScope({...env(),ARU_ISOLATED_REFUND_STAGE:'POLL',
      ARU_ISOLATED_REFUND_PROVIDER_REFUND_ID:'provider-test-1'},false);
    assertIsolatedRefundRow(poll,{...row(),status:'PROCESSING', attempts:1, providerRefundId:'provider-test-1'});
    expect(() => assertIsolatedRefundRow(poll,{...row(),status:'PROCESSING', attempts:1, providerRefundId:'other'})).toThrow();
    expect(() => assertIsolatedRefundRow(scope,{...row(),status:'FAILED', attempts:1})).toThrow();
  });
  it.each([
    ['APP_ENV','production'], ['PAYSTACK_DEPLOYMENT','live'],
    ['PAYSTACK_EXECUTION_SUSPENDED','true'], ['PAYSTACK_REFUND_ENABLED','false'],
    ['PAYSTACK_INITIALIZE_ENABLED','true'], ['PAYSTACK_PAYOUT_TRANSFERS_ENABLED','true'],
    ['PAYSTACK_RENEWAL_ENABLED',undefined], ['PAYSTACK_SANDBOX_ACTOR_IDS',buyer+','+order],
    ['PAYSTACK_SECRET','unexpected-alias'], ['PAYSTACK_HISTORICAL_SECRET_KEY','unexpected-alias'],
    ['PAYSTACK_SECRET_KEY',['sk','test','x'.repeat(40)].join('_')],['ARU_RESTRICTED_TEST_CHECKOUT_KEY','unexpected'],['ARU_RESTRICTED_TEST_REFUND_KEY',undefined],
    ['PAYSTACK_MERCHANT_ID','other-merchant'], ['DATABASE_URL','postgresql://fixture:fixture-only@shared-db:35432/aru_isolated_refund_'+run],
    ['DATABASE_URL','postgresql://fixture:fixture-only@127.0.0.1:35432/postgres'],
    ['REDIS_URL','redis://:fixture-only@127.0.0.1:6379/15'],
    ['REDIS_HOST','shared-redis'], ['HTTPS_PROXY','http://unexpected-proxy'],
    ['CUSTOM_ORDER_QUEUE_REFUND_SIMULATION_ENABLED','true'],
    ['ARU_ISOLATED_REFUND_STAGE','POLL'], ['ARU_ISOLATED_REFUND_PROVIDER_REFUND_ID','unexpected'],
    ['ARU_ISOLATED_REFUND_GROSS_MINOR','100000'], ['ARU_ISOLATED_REFUND_NOT_REVIEWED','true'],
  ])('fails closed on invalid %s', (name,value) => {
    const input = env();
    if (value === undefined) delete input[String(name)]; else input[String(name)] = String(value);
    expect(() => readIsolatedRefundScope(input,false)).toThrow('ISOLATED_REFUND_RUNTIME_DENIED');
  });
  it('rejects a dotenv file and wrong row identity, mode, amount, attempt or merchant', () => {
    expect(() => readIsolatedRefundScope(env(),true)).toThrow();
    const scope = readIsolatedRefundScope(env(),false);
    for (const invalid of [
      {...row(),id:order}, {...row(),customOrderId:refund},
      {...row(),currency:'USD'}, {...row(),amount:new Prisma.Decimal('1001')},
      {...row(),attempts:1}, {...row(),providerRefundId:'other'},
      {...row(),customOrder:{buyerId:order}},
      {...row(),paymentAttempt:{...row().paymentAttempt,reference:'other'}},
      {...row(),paymentAttempt:{...row().paymentAttempt,providerMode:'live'}},
      {...row(),paymentAttempt:{...row().paymentAttempt,paystackMerchantId:'other'}},
    ]) expect(() => assertIsolatedRefundRow(scope,invalid)).toThrow();
  });
  it('requires the exact live durable HANDOFF before provider admission',()=>{
    const scope=readIsolatedRefundScope(env(),false),now=new Date();
    const pilot={id:pilotId,stage:'HANDOFF',environment:'sit',merchantId:merchant,buyerId:buyer,orderId:order,refundId:refund,reference:scope.reference,permitId,netMinor:100000n,grossMinor:101600n,feeMinor:1600n,expiresAt:new Date(Date.now()+600000),revokedAt:null};
    expect(()=>assertIsolatedRefundPilot(scope,pilot,now)).not.toThrow();
    for(const patch of [{stage:'PERMIT_ISSUED'},{revokedAt:now},{expiresAt:now},{merchantId:'other'},{permitId:order},{feeMinor:0n},{id:refund}])expect(()=>assertIsolatedRefundPilot(scope,{...pilot,...patch},now)).toThrow();
    expect(()=>assertIsolatedRefundPilot(scope,null,now)).toThrow();
  });
  it('denies broad scan, webhook and reconciliation before DB/provider access', async () => {
    process.env = env();
    const db = {$queryRaw: jest.fn(), $transaction: jest.fn()};
    const provider = {webhookIdentity:jest.fn(),submit:jest.fn()};
    const service = new CustomOrderQueueRefundsService(db as never,{} as never,provider as never);
    await expect(service.processPending()).rejects.toThrow();
    await expect(service.handleWebhook('PAYSTACK',{},merchant)).rejects.toThrow();
    await expect(service.reconcile(refund,'other','other')).rejects.toThrow();
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(provider.submit).not.toHaveBeenCalled();
    expect(provider.webhookIdentity).not.toHaveBeenCalled();
  });
  it('selects only the exact row, stops on mixed ledger and mismatched permit', async () => {
    process.env = env();
    const db = {
      paymentAttempt:{count:jest.fn().mockResolvedValue(1)},
      customOrderQueueRefund:{count:jest.fn().mockResolvedValue(1),findUnique:jest.fn().mockResolvedValue({status:'PROCESSING'})},
      standardOrderRefund:{count:jest.fn().mockResolvedValue(0)},
      paymentCaptureRefund:{count:jest.fn().mockResolvedValue(0)},
      lateCaptureRecovery:{count:jest.fn().mockResolvedValue(0)},
      paystackTestRefundPermit:{findUnique:jest.fn().mockResolvedValue(permit())},
      $transaction:jest.fn(async(fn:any)=>fn(db)),
    };
    const service = new CustomOrderQueueRefundsService(db as never,{} as never,{} as never);
    const load = jest.spyOn(queries,'loadQueueRefundContexts').mockResolvedValue([row() as never]);
    jest.spyOn(service as any,'lockIsolatedHandoff').mockResolvedValue(undefined);
    const processOne = jest.spyOn(service as any,'processOne').mockResolvedValue(true);
    await expect(service.processIsolatedRefund()).resolves.toBe(true);
    expect(load).toHaveBeenCalledWith(db,{id:refund});
    expect(processOne).toHaveBeenCalledWith(refund,expect.objectContaining({permitId,stage:'SUBMIT'}));
    processOne.mockClear();
    db.paymentAttempt.count.mockResolvedValueOnce(2);
    await expect(service.processIsolatedRefund()).rejects.toThrow('ISOLATED_REFUND_CONTEXT_MISMATCH');
    db.paystackTestRefundPermit.findUnique.mockResolvedValueOnce({...permit(),grossMinor:100000n});
    await expect(service.processIsolatedRefund()).rejects.toThrow('ISOLATED_REFUND_CONTEXT_MISMATCH');
    expect(processOne).not.toHaveBeenCalled();
  });
  it('canonical claim cannot fall back to an ordinary submission if exact permit is missing', async () => {
    process.env = env();
    const db = { $transaction: jest.fn(async (fn: any) => fn({})) };
    const service = new CustomOrderQueueRefundsService(db as never,{} as never,{} as never);
    jest.spyOn(service as any,'lockParents').mockResolvedValue(true);
    jest.spyOn(service as any,'lockIsolatedHandoff').mockResolvedValue(undefined);
    jest.spyOn(service as any,'currentRefund').mockResolvedValue({...row(),status:'SUBMITTING',attempts:1});
    jest.spyOn(service as any,'reserve').mockResolvedValue(undefined);
    jest.spyOn(leases,'claimRefundSubmission').mockResolvedValue(1);
    jest.spyOn(ceiling,'assertReservedCaptureRefundCeiling').mockResolvedValue(undefined as never);
    jest.spyOn(permits,'consumeTestRefundPermit').mockResolvedValue(null);
    await expect((service as any).claim(row(),'owner',readIsolatedRefundScope(env(),false)))
      .rejects.toThrow('SIT_EXACT_TEST_REFUND_PERMIT_INVALID');
  });
});
