import { createHash, timingSafeEqual } from 'node:crypto';

type Stage = 'CHECKOUT' | 'CHECKOUT_VERIFY' | 'REFUND_SUBMIT' | 'REFUND_POLL';
type Scope = 'transactions:write' | 'transactions:read' | 'disputes_refunds:write' | 'disputes_refunds:read';
export type RestrictedTestBinding = Readonly<{
  stage: Stage;
  merchantId: string;
  integrationId: string;
  credentialSha256: string;
  expiresAt: Date;
  approvedUntil: Date;
  scopes: readonly Scope[];
}>;
const deny = (): never => { throw new Error('ISOLATED_RESTRICTED_TEST_CREDENTIAL_DENIED'); };
const requiredScopes: Record<Stage, readonly Scope[]> = {
  CHECKOUT: ['transactions:write'],
  CHECKOUT_VERIFY: ['transactions:read'],
  REFUND_SUBMIT: ['transactions:read', 'disputes_refunds:write'],
  REFUND_POLL: ['transactions:read', 'disputes_refunds:write'],
};
const digits = /^[1-9][0-9]{0,19}$/;
const merchant = /^[A-Za-z0-9-]{1,80}$/;
const reference = /^[A-Za-z0-9.=\-]{1,120}$/;
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return deny();
  return value as Record<string, unknown>;
}
function exactId(value: unknown): string {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof id !== 'string' || !digits.test(id)) return deny();
  return id;
}
function exactMinor(value: unknown): bigint {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return BigInt(value);
  if (typeof value === 'string' && /^[1-9][0-9]{0,14}$/.test(value)) return BigInt(value);
  return deny();
}
function exactScopes(actual: readonly Scope[], expected: readonly Scope[]) {
  return actual.length === expected.length && new Set(actual).size === actual.length && expected.every(v => actual.includes(v));
}

// A binding must originate from independent operator-approved key issuance, not a request body.
// This resolver cannot attest actual Paystack scopes or replace B264 runtime/authority gates.
export function resolveIsolatedRestrictedTestKey(binding: RestrictedTestBinding, now: Date, env: NodeJS.ProcessEnv = process.env): string {
  if (!Object.prototype.hasOwnProperty.call(requiredScopes, binding.stage) || !merchant.test(binding.merchantId) ||
      !digits.test(binding.integrationId) || !/^[a-f0-9]{64}$/.test(binding.credentialSha256)) return deny();
  const expected = requiredScopes[binding.stage];
  if (env.APP_ENV !== 'sit' || env.PAYSTACK_DEPLOYMENT !== 'sit' ||
      env.PAYSTACK_MERCHANT_ID !== binding.merchantId || !exactScopes(binding.scopes, expected) ||
      !Number.isFinite(now.getTime()) || !Number.isFinite(binding.expiresAt.getTime()) ||
      !Number.isFinite(binding.approvedUntil.getTime()) || binding.expiresAt <= now ||
      binding.approvedUntil <= now || binding.approvedUntil > binding.expiresAt ||
      binding.expiresAt.getTime() - now.getTime() > 7 * 86_400_000) return deny();
  for (const name of ['PAYSTACK_SECRET_KEY','PAYSTACK_SECRET','PAYSTACK_SECRET_API','PAYSTACK_TEST_SECRET_API',
    'PAYSTACK_HISTORICAL_SECRET_KEY','PAYSTACK_HISTORICAL_MERCHANT_ID']) if (env[name] !== undefined) return deny();
  const checkout = binding.stage === 'CHECKOUT' || binding.stage === 'CHECKOUT_VERIFY';
  if (checkout ? env.ARU_ISOLATED_COMMERCE_RUNTIME !== 'exact-commerce-api-v1' ||
      env.ARU_ISOLATED_REFUND_RUNTIME !== undefined || env.ARU_ISOLATED_COMMERCE_PROVIDER_STAGE!==(binding.stage==='CHECKOUT'?'CHECKOUT_WRITE':'CHECKOUT_READ') :
      env.ARU_ISOLATED_REFUND_RUNTIME !== 'exact-refund-worker-v1' ||
      env.ARU_ISOLATED_COMMERCE_RUNTIME !== undefined ||
      env.ARU_ISOLATED_REFUND_STAGE !== (binding.stage === 'REFUND_SUBMIT' ? 'SUBMIT' : 'POLL')) return deny();
  const selected = binding.stage==='CHECKOUT'?'ARU_RESTRICTED_TEST_CHECKOUT_KEY':binding.stage==='CHECKOUT_VERIFY'?'ARU_RESTRICTED_TEST_VERIFY_KEY':'ARU_RESTRICTED_TEST_REFUND_KEY';
  if (Object.keys(env).some(k => k.startsWith('ARU_RESTRICTED_TEST_') && k !== selected)) return deny();
  const key = env[selected];
  if (!key || !/^rk_test_[A-Za-z0-9]{16,128}$/.test(key)) return deny();
  const actual = createHash('sha256').update(key).digest();
  if (!timingSafeEqual(actual, Buffer.from(binding.credentialSha256, 'hex'))) return deny();
  return key;
}
export type ExactRestrictedPayment = Readonly<{
  merchantId: string;
  integrationId: string;
  reference: string;
  transactionId: string;
  grossMinor: bigint;
  netMinor: bigint;
  refundReference: string;
}>;
function assertPayment(binding: RestrictedTestBinding, expected: ExactRestrictedPayment) {
  if (expected.merchantId !== binding.merchantId || expected.integrationId !== binding.integrationId ||
      !merchant.test(expected.merchantId) || !digits.test(expected.integrationId) || !digits.test(expected.transactionId) ||
      !reference.test(expected.reference) || !/^[A-Za-z0-9_-]{8,64}$/.test(expected.refundReference) || expected.netMinor <= 0n || expected.grossMinor <= expected.netMinor ||
      expected.grossMinor > 999_999_999_999_999n) deny();
}
function successfulData(payload: unknown): Record<string, unknown> {
  const body = object(payload);
  if (body.status !== true) return deny();
  const data = object(body.data);
  if (data.domain !== 'test' || data.currency !== 'NGN') return deny();
  return data;
}
export function assertRestrictedTestCapture(binding: RestrictedTestBinding, expected: ExactRestrictedPayment, payload: unknown): void {
  if (binding.stage === 'REFUND_POLL' || binding.stage === 'CHECKOUT') deny();
  assertPayment(binding, expected);
  const data = successfulData(payload);
  // Verify API's documented TEST response may omit integration. The exact credential
  // fingerprint must therefore be independently bound to the expected integration first.
  if (data.status !== 'success' || exactId(data.id) !== expected.transactionId ||
      data.reference !== expected.reference || exactMinor(data.amount) !== expected.grossMinor ||
      (data.integration !== undefined && exactId(data.integration) !== binding.integrationId)) deny();
}
export function assertRestrictedTestRefund(binding: RestrictedTestBinding, expected: ExactRestrictedPayment,
    payload: unknown, expectedRefundId: string | null): string {
  if (binding.stage === 'CHECKOUT' || binding.stage === 'CHECKOUT_VERIFY' || (binding.stage === 'REFUND_POLL' && !expectedRefundId) ||
      (binding.stage === 'REFUND_SUBMIT' && expectedRefundId !== null)) return deny();
  assertPayment(binding, expected);
  const data = successfulData(payload);
  const refundId = exactId(data.id);
  const transaction = data.transaction;
  let transactionId: string;
  if (transaction && typeof transaction === 'object') {
    const details = object(transaction);
    if (details.reference !== expected.reference) return deny();
    if (details.domain !== undefined && details.domain !== 'test') return deny();
    if (details.currency !== undefined && details.currency !== 'NGN') return deny();
    if (details.amount !== undefined && exactMinor(details.amount) !== expected.grossMinor) return deny();
    transactionId = exactId(details.id);
  } else transactionId = exactId(transaction);
  if (exactId(data.integration) !== binding.integrationId || transactionId !== expected.transactionId ||
      (binding.stage === 'REFUND_SUBMIT' ? data.reference !== expected.refundReference : (data.reference !== undefined && data.reference !== expected.refundReference)) ||
      exactMinor(data.amount) !== expected.netMinor || (expectedRefundId !== null && refundId !== expectedRefundId) ||
      !['pending','processing','processed','failed','needs-attention'].includes(String(data.status))) return deny();
  return refundId;
}

type ExactOperation='VERIFY_CAPTURE'|'REFUND_HISTORY'|'SUBMIT_REFUND'|'POLL_REFUND';
export function exactRestrictedTestRequest(binding:RestrictedTestBinding,expected:ExactRestrictedPayment,
 operation:ExactOperation,refundId?:string): Readonly<{method:'GET'|'POST';url:string;body?:Readonly<Record<string,string|number>>}> {
 assertPayment(binding,expected);
 const base='https://api.paystack.co';
 switch(operation){
  case 'VERIFY_CAPTURE':
   if(binding.stage==='REFUND_POLL'||binding.stage==='CHECKOUT')return deny();
   return Object.freeze({method:'GET',url:base+'/transaction/verify/'+encodeURIComponent(expected.reference)});
  case 'REFUND_HISTORY':
   if(binding.stage!=='REFUND_SUBMIT')return deny();
   return Object.freeze({method:'GET',url:base+'/refund?'+new URLSearchParams({transaction:expected.transactionId,perPage:'100',page:'1'}).toString()});
  case 'SUBMIT_REFUND':
   if(binding.stage!=='REFUND_SUBMIT')return deny();
   return Object.freeze({method:'POST',url:base+'/refund',body:Object.freeze({transaction:expected.reference,amount:Number(expected.netMinor),currency:'NGN',reference:expected.refundReference})});
  case 'POLL_REFUND':
   if(binding.stage!=='REFUND_POLL'||!refundId||!digits.test(refundId))return deny();
   return Object.freeze({method:'GET',url:base+'/refund/'+refundId});
  default:return deny();
 }
}
