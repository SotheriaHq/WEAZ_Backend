import { createHmac } from 'crypto';
import { authenticatedPaystackMerchant } from './paystack-webhook';
import { assertSandboxActor, originatingPaystackSecret, paystackExecutionEnabled, paystackMerchant, resolvePaystackSecret, sandboxActorAllowed } from './paystack-secret';
import type { PaystackOperation } from './paystack-secret';

const key = (marker: string) => ['sk', 'test', marker.repeat(40)].join('_');
const sandbox = {
  PAYSTACK_DEPLOYMENT: 'sit', PAYSTACK_SECRET_KEY: key('a'), PAYSTACK_MERCHANT_ID: 'business',
  PAYSTACK_HISTORICAL_SECRET_KEY: key('b'), PAYSTACK_HISTORICAL_MERCHANT_ID: 'personal',
  PAYSTACK_WEBHOOK_KEY_ID: 'whk_current', PAYSTACK_WEBHOOK_SECRET: 'whsec_current_fixture',
  PAYSTACK_HISTORICAL_WEBHOOK_KEY_ID: 'whk_previous', PAYSTACK_HISTORICAL_WEBHOOK_SECRET: 'whsec_previous_fixture',
};
const body = '{"event":"charge.success"}';
const now = 1700000000000;
function signed(id: string, secret: string, offset = 0) {
  const t = now / 1000 + offset;
  const hex = createHmac('sha512', secret).update(t + '.' + body).digest('hex');
  return { 'paystack-signature': `t=${t},v1=${id}:${hex}` };
}

describe('Paystack migration policy', () => {
  it.each(['', 'unknown', 'production'])('refuses deployment %p regardless of Node mode', deployment => {
    expect(() => resolvePaystackSecret({ ...sandbox, NODE_ENV: 'test', PAYSTACK_DEPLOYMENT: deployment })).toThrow();
  });
  it.each(['bad', key('a').replace('_test_', '_live_'), key('a').replace('sk_', 'pk_')])('rejects invalid credential class', secret => {
    expect(() => resolvePaystackSecret({ ...sandbox, PAYSTACK_SECRET_KEY: secret })).toThrow();
  });
  it('rejects missing merchant configuration and conflicting aliases', () => {
    expect(() => paystackMerchant({ PAYSTACK_DEPLOYMENT: 'sit' })).toThrow();
    expect(() => resolvePaystackSecret({ ...sandbox, PAYSTACK_SECRET: key('b') })).toThrow();
    expect(resolvePaystackSecret({ ...sandbox, PAYSTACK_SECRET: key('a') })).toBe(key('a'));
  });
  it('uses the originating credential even during suspension', () => {
    expect(originatingPaystackSecret('personal','test',sandbox)).toBe(key('b'));
    expect(originatingPaystackSecret('business','test',sandbox)).toBe(key('a'));
    for (const merchant of [undefined,'unknown']) expect(() => originatingPaystackSecret(merchant,'test',sandbox)).toThrow();
    expect(() => originatingPaystackSecret('business','live',sandbox)).toThrow();
  });
  it.each<PaystackOperation>(['INITIALIZE','SAVED_CHARGE','RENEWAL','DESTINATION','PAYOUT_TRANSFERS','PAYOUT_FINALIZE','REFUND'])('requires explicit admission for %s', operation => {
    const setting = 'PAYSTACK_' + operation + '_ENABLED';
    for (const value of [undefined, '', 'TRUE', 'yes', '0', 'false', 'typo']) {
      expect(paystackExecutionEnabled(operation,{ ...sandbox, PAYSTACK_EXECUTION_SUSPENDED:'false', [setting]:value })).toBe(false);
    }
    expect(paystackExecutionEnabled(operation,{ ...sandbox, PAYSTACK_EXECUTION_SUSPENDED:'false', [setting]:'true' })).toBe(true);
    expect(paystackExecutionEnabled(operation,{ ...sandbox, PAYSTACK_EXECUTION_SUSPENDED:'true', [setting]:'true' })).toBe(false);
  });
  it('binds modern signed events to their merchant and enforces the timestamp', () => {
    const previous = signed('whk_previous', sandbox.PAYSTACK_HISTORICAL_WEBHOOK_SECRET);
    expect(authenticatedPaystackMerchant(previous,body,sandbox,now)).toBe('personal');
    expect(authenticatedPaystackMerchant(signed('whk_current',sandbox.PAYSTACK_WEBHOOK_SECRET),body,sandbox,now)).toBe('business');
    expect(authenticatedPaystackMerchant(previous,body,sandbox,now+301000)).toBeNull();
    expect(authenticatedPaystackMerchant(previous,body+' ',sandbox,now)).toBeNull();
    expect(authenticatedPaystackMerchant(signed('whk_current',sandbox.PAYSTACK_HISTORICAL_WEBHOOK_SECRET),body,sandbox,now)).toBeNull();
  });
  it('accepts a legacy signature only for a merchant without a signing secret, inside a bounded window', () => {
    const signature = createHmac('sha512',key('b')).update(body).digest('hex');
    const headers = {'x-paystack-signature': signature};
    const window = new Date(now+3600000).toISOString();
    const legacyPersonal = {...sandbox, PAYSTACK_HISTORICAL_WEBHOOK_KEY_ID:'', PAYSTACK_HISTORICAL_WEBHOOK_SECRET:''};
    const overlap = {...legacyPersonal, PAYSTACK_LEGACY_WEBHOOK_UNTIL:window};
    expect(authenticatedPaystackMerchant(headers,body,legacyPersonal,now)).toBeNull();
    expect(authenticatedPaystackMerchant(headers,body,overlap,now)).toBe('personal');
    expect(authenticatedPaystackMerchant({...headers,'paystack-signature':'invalid'},body,overlap,now)).toBeNull();
    expect(authenticatedPaystackMerchant(headers,body,overlap,now+3600000)).toBeNull();
    expect(authenticatedPaystackMerchant(headers,body,{...sandbox, PAYSTACK_LEGACY_WEBHOOK_UNTIL:window},now)).toBeNull();
  });
});

describe('Paystack sandbox actor allowlist (PAY-P07-F002)', () => {
  const admitted = { ...sandbox, PAYSTACK_INITIALIZE_ENABLED: 'true', PAYSTACK_SAVED_CHARGE_ENABLED: 'true', PAYSTACK_SANDBOX_ACTOR_IDS: ' Actor-A , actor-b ' };
  it('admits a listed actor on SIT regardless of case and spacing', () => {
    expect(sandboxActorAllowed('actor-a', admitted)).toBe(true);
    expect(sandboxActorAllowed('ACTOR-B', admitted)).toBe(true);
    expect(() => assertSandboxActor('actor-a', admitted)).not.toThrow();
  });
  it('refuses any other actor on SIT with the suspension message', () => {
    expect(sandboxActorAllowed('actor-c', admitted)).toBe(false);
    expect(() => assertSandboxActor('actor-c', admitted)).toThrow('Paystack operation is suspended.');
    for (const actor of [null, undefined, '', '   ']) expect(() => assertSandboxActor(actor, admitted)).toThrow('Paystack operation is suspended.');
  });
  it('refuses every actor on SIT when the list is empty or missing', () => {
    expect(() => assertSandboxActor('actor-a', { ...admitted, PAYSTACK_SANDBOX_ACTOR_IDS: '' })).toThrow('Paystack operation is suspended.');
    expect(() => assertSandboxActor('actor-a', { ...admitted, PAYSTACK_SANDBOX_ACTOR_IDS: ' , ' })).toThrow('Paystack operation is suspended.');
    const { PAYSTACK_SANDBOX_ACTOR_IDS: _unused, ...withoutList } = admitted;
    expect(() => assertSandboxActor('actor-a', withoutList)).toThrow('Paystack operation is suspended.');
  });
  it('does not restrict actors outside the SIT deployment', () => {
    for (const deployment of ['production', '', undefined]) {
      const env = { ...admitted, PAYSTACK_DEPLOYMENT: deployment, PAYSTACK_SANDBOX_ACTOR_IDS: '' };
      expect(sandboxActorAllowed('anyone', env)).toBe(true);
      expect(() => assertSandboxActor('anyone', env)).not.toThrow();
    }
  });
});
