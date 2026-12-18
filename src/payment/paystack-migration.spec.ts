import { createHmac } from 'crypto';
import { PaymentService } from './payment.service';
import { StoreService } from '../store/store.service';
import { AdminPayoutsService } from '../admin/payouts/admin-payouts.service';
import { SubscriptionPaystackService } from '../subscriptions/subscription-paystack.service';
import { RefundProviderClient } from '../finance/refund-provider.client';

describe('Paystack account migration boundaries', () => {
  const original = process.env;
  const active = ['sk','test','a'.repeat(40)].join('_');
  const previous = ['sk','test','b'.repeat(40)].join('_');
  const billing = new SubscriptionPaystackService();
  const refunds = new RefundProviderClient();
  const bank = Object.create(StoreService.prototype);
  const payments = Object.create(PaymentService.prototype);
  const payouts = Object.create(AdminPayoutsService.prototype);
  const origin = { paystackMerchantId:'personal',paystackEnvironment:'test' };
  beforeEach(() => {
    process.env = { ...original, PAYSTACK_DEPLOYMENT:'sit', PAYSTACK_MERCHANT_ID:'business',
      PAYSTACK_HISTORICAL_MERCHANT_ID:'personal', PAYSTACK_SECRET_KEY:active, PAYSTACK_HISTORICAL_SECRET_KEY:previous,
      PAYSTACK_EXECUTION_SUSPENDED:'true', PAYSTACK_WEBHOOK_KEY_ID:'whk_current', PAYSTACK_WEBHOOK_SECRET:'whsec_isolated_test' };
    jest.spyOn(global,'fetch').mockResolvedValue({ ok:true, json:async () => ({status:true,data:{reference:'example'}}) } as Response);
  });
  afterEach(() => { process.env = original; jest.restoreAllMocks(); });
  it('verifies the original merchant while charges and new refunds are paused', async () => {
    await billing.verify('example',origin);
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/transaction/verify/'), expect.objectContaining({
      headers:expect.objectContaining({Authorization:'Bearer '+previous}) }));
    await expect(billing.initialize('example',100,'test@example.invalid')).rejects.toThrow();
    await expect(billing.charge('example',100,'authorization','test@example.invalid')).rejects.toThrow();
    await expect(billing.refund('example',100,origin)).rejects.toThrow();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
  it('reads the same reference in each stored sandbox merchant context without switching accounts', async () => {
    const business = { paystackMerchantId: 'business', paystackEnvironment: 'test' };
    await billing.verify('fixture-shared-reference', business);
    await billing.verify('fixture-shared-reference', origin);
    expect(global.fetch).toHaveBeenNthCalledWith(1,
      expect.stringContaining('/transaction/verify/fixture-shared-reference'),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer ' + active }) }));
    expect(global.fetch).toHaveBeenNthCalledWith(2,
      expect.stringContaining('/transaction/verify/fixture-shared-reference'),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer ' + previous }) }));
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });
  it('routes checkout and refund verification using the same historical policy', async () => {
    expect(refunds.secret('PAYSTACK','test',origin as any)).toBe(previous);
    await expect(payments.verifyPaystackAttempt({reference:'example',paystackMerchantId:'unknown',paystackEnvironment:'test'})).rejects.toThrow();
    expect(() => refunds.secret('PAYSTACK','test',{} as any)).toThrow();
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it('blocks transfer writes but permits historical transfer status reads', async () => {
    await expect(payouts.callPaystack('/transfer',{method:'POST'},active)).rejects.toThrow();
    await expect(payouts.callPaystack('/transfer/finalize_transfer',{method:'POST'},active)).rejects.toThrow();
    await payouts.callPaystack('/transfer/verify/fixture',{method:'GET'},previous);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
  it('blocks a destination mutation from a worker at the provider boundary', async () => {
    await expect(bank.callPaystack('/transferrecipient/fixture',{method:'DELETE'})).rejects.toThrow();
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it('offers the synthetic bank on every sandbox with a test key, and never elsewhere', () => {
    expect(bank.isTestAccountBypassEligible('001')).toBe(true);
    expect(bank.isTestAccountBypassEligible('058')).toBe(false);
    process.env.PAYSTACK_DEPLOYMENT='unrecognized';
    expect(bank.isTestAccountBypassEligible('001')).toBe(false);
    process.env.PAYSTACK_DEPLOYMENT='sit'; process.env.PAYSTACK_SECRET_KEY=active.replace('_test_','_live_');
    expect(() => bank.isTestAccountBypassEligible('001')).toThrow();
  });
  it('ignores signed identity events before any money or brand handlers run', async () => {
    const payload = {event:'customeridentification.success',data:{}};
    const rawBody = JSON.stringify(payload);
    const t = Math.floor(Date.now()/1000);
    const sig = createHmac('sha512',process.env.PAYSTACK_WEBHOOK_SECRET!).update(t+'.'+rawBody).digest('hex');
    await expect(payments.enqueueWebhook('PAYSTACK',payload,{rawBody,remoteAddress:'52.31.139.75',
      headers:{'paystack-signature':`t=${t},v1=whk_current:${sig}`}})).resolves.toBeUndefined();
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it('quarantines a queued event that resolves to another merchant before financial processing', async () => {
    const receiptUpdates = jest.fn().mockResolvedValue({count:1});
    payments.prisma = {
      paymentAttempt:{findUnique:jest.fn().mockResolvedValue({id:'p',provider:'PAYSTACK',reference:'shared',...origin})},
      paymentEvent:{updateMany:receiptUpdates,findFirst:jest.fn().mockResolvedValue({id:'r',paymentAttemptId:'p',
        payload:{receiptVersion:2,event:'charge.success',data:{reference:'shared'}},processingAttempts:1,correlationId:null})},
    };
    payments.logger = {log:jest.fn(),warn:jest.fn(),error:jest.fn()};
    jest.spyOn(payments,'emitReliabilityAlert').mockImplementation(() => undefined);
    await expect(payments.processQueuedWebhook({version:2,receiptId:'r',gateway:'PAYSTACK',reference:'shared',
      providerEventKey:'test:business:fixture'})).rejects.toThrow('merchant reconciliation');
    expect(receiptUpdates).toHaveBeenLastCalledWith(expect.objectContaining({
      data:expect.objectContaining({reviewRequiredAt:expect.any(Date),nextAttemptAt:null}) }));
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it('requires fresh authorization for a saved card from the previous merchant', async () => {
    payments.prisma = {savedPaymentMethod:{findFirst:jest.fn().mockResolvedValue({id:'card',...origin})}};
    await expect(payments.resolveSavedPaystackAuthorization('buyer','card')).rejects.toThrow('another or unknown merchant');
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it('stops a leased worker before sending a transfer to a synthetic destination', async () => {
    const service = Object.create(AdminPayoutsService.prototype);
    service.assertCommittedTransferCommand = jest.fn().mockResolvedValue(undefined);
    service.prisma = {
      payout:{findUniqueOrThrow:jest.fn().mockResolvedValue({paystackMerchantId:'business',paystackEnvironment:'test',brandId:'b',providerRecipientCode:'r'})},
      storePaymentAccount:{findUnique:jest.fn().mockResolvedValue({paystackMerchantId:'business',paystackEnvironment:'test',bankCode:'001',transferRecipientCode:'r',transferRecipientActive:true,status:'ACTIVE'})},
    };
    await expect(service.executeTransferIntent('p','lease','/transfer',{method:'POST'},'provider-initiate')).rejects.toThrow();
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it('uses the resolved peer, including when forwarding headers claim a different origin', () => {
    for (const service of [payments,payouts]) {
      expect(service.isAllowedPaystackWebhookIp({remoteAddress:'192.0.2.1',headers:{'x-forwarded-for':'52.31.139.75'}})).toBe(false);
      expect(service.isAllowedPaystackWebhookIp({remoteAddress:'52.31.139.75',headers:{}})).toBe(true);
    }
  });
});
