import { existsSync } from 'node:fs';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { paystackExecutionEnabled } from 'src/common/utils/paystack-secret';

const PROFILE = 'exact-refund-worker-v1';
const PREFIX = 'ARU_ISOLATED_REFUND_';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const deny = (): never => { throw new Error('ISOLATED_REFUND_RUNTIME_DENIED'); };
const required = (env: NodeJS.ProcessEnv, name: string, pattern: RegExp): string => {
  const value = env[name];
  if (typeof value !== 'string' || !pattern.test(value)) return deny();
  return value;
};

/** A marker is not isolation proof: the external network/secret-store/database
 * fencing and operator approvals in B250 remain mandatory. */
export function assertOrdinaryRuntimeAllowed(env: NodeJS.ProcessEnv = process.env): void {
  if (Object.keys(env).some(k => k.startsWith(PREFIX)) || env.ARU_ISOLATED_COMMERCE_RUNTIME !== undefined) deny();
  if(env.DATABASE_URL){
    let name:string;
    try{name=decodeURIComponent(new URL(env.DATABASE_URL).pathname);}catch{return;}
    if(/^\/aru_isolated_refund_[a-f0-9]{24}$/.test(name))deny();
  }
}

export type IsolatedRefundScope = Readonly<{
  pilotId: string;
  stage: 'SUBMIT' | 'POLL';
  reference: string;
  merchantId: string;
  buyerId: string;
  orderId: string;
  refundId: string;
  permitId: string;
  netMinor: bigint;
  grossMinor: bigint;
  providerRefundId: string | null;
}>;

function fencedUrl(raw: string | undefined, schemes: string[], port: string, database: string): void {
  try {
    const url = new URL(raw ?? '');
    if (!schemes.includes(url.protocol) || url.hostname !== '127.0.0.1' ||
        url.port !== port || url.pathname !== '/' + database ||
        !url.password || url.search || url.hash) deny();
  } catch { deny(); }
}

/** Never logs or returns secrets. Only the dedicated CLI/library calls this
 * before opening a connection. Reject unknown pilot-prefixed overrides. */
export function readIsolatedRefundScope(
  env: NodeJS.ProcessEnv = process.env,
  dotenvPresent = existsSync('.env'),
): IsolatedRefundScope {
  const accepted = [
    'RUNTIME', 'RUN_ID', 'DB_PORT', 'REDIS_PORT', 'PILOT_ID', 'STAGE', 'REFERENCE', 'MERCHANT_ID',
    'BUYER_ID', 'ORDER_ID', 'REFUND_ID', 'PERMIT_ID', 'NET_MINOR', 'GROSS_MINOR',
    'PROVIDER_REFUND_ID',
  ].map(k => PREFIX + k);
  if (dotenvPresent || env.ARU_ISOLATED_COMMERCE_RUNTIME !== undefined || Object.keys(env).some(k => k.startsWith(PREFIX) && !accepted.includes(k)) ||
      env.ARU_ISOLATED_REFUND_RUNTIME !== PROFILE ||
      env.APP_ENV !== 'sit' || env.PAYSTACK_DEPLOYMENT !== 'sit' ||
      env.PAYSTACK_EXECUTION_SUSPENDED !== 'false' ||
      !paystackExecutionEnabled('REFUND', env) ||
      env.CUSTOM_ORDER_QUEUE_REFUND_SIMULATION_ENABLED !== 'false') return deny();
  // Explicitly disable every non-refund Paystack operation in this worker.
  for (const op of ['INITIALIZE','SAVED_CHARGE','RENEWAL','DESTINATION','PAYOUT_TRANSFERS','PAYOUT_FINALIZE']) {
    if (env['PAYSTACK_' + op + '_ENABLED'] !== 'false') return deny();
  }
  // Only one canonical TEST credential; no historical/shared aliases or external transports.
  for (const name of [
    'PAYSTACK_HISTORICAL_SECRET_KEY','PAYSTACK_HISTORICAL_MERCHANT_ID',
    'PAYSTACK_SECRET','PAYSTACK_SECRET_API','PAYSTACK_TEST_SECRET_API',
    'SENTRY_DSN','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN',
    'RESEND_API_KEY','TELEGRAM_BOT_TOKEN','SMTP_URL','FLUTTERWAVE_SECRET_KEY',
    'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy',
    'REDIS_HOST','REDIS_PORT','REDIS_USERNAME','REDIS_PASSWORD','REDIS_DB',
  ]) if (env[name]) return deny();
  const run = required(env, PREFIX + 'RUN_ID', /^[a-f0-9]{24}$/);
  const dbPort = required(env, PREFIX + 'DB_PORT', /^[1-9][0-9]{4}$/);
  const redisPort = required(env, PREFIX + 'REDIS_PORT', /^[1-9][0-9]{4}$/);
  if (+dbPort < 20000 || +dbPort > 65535 || +redisPort < 20000 ||
      +redisPort > 65535 || dbPort === redisPort) return deny();
  // Dedicated disposable loopback instances on non-default ports; OS/container
  // isolation remains an external prerequisite, not implied by these names.
  fencedUrl(env.DATABASE_URL, ['postgresql:', 'postgres:'], dbPort, 'aru_isolated_refund_' + run);
  fencedUrl(env.REDIS_URL, ['redis:', 'rediss:'], redisPort, '0');
  const merchantId = required(env, PREFIX + 'MERCHANT_ID', /^[a-zA-Z0-9-]{1,80}$/);
  if(env.PAYSTACK_MERCHANT_ID!==merchantId||Object.keys(env).some(k=>k.startsWith('ARU_RESTRICTED_TEST_')&&k!=='ARU_RESTRICTED_TEST_REFUND_KEY')||
    !/^rk_test_[A-Za-z0-9]{16,128}$/.test(env.ARU_RESTRICTED_TEST_REFUND_KEY??'')||
    ['PAYSTACK_SECRET_KEY','PAYSTACK_SECRET','PAYSTACK_SECRET_API','PAYSTACK_TEST_SECRET_API','PAYSTACK_HISTORICAL_SECRET_KEY','PAYSTACK_HISTORICAL_MERCHANT_ID'].some(k=>env[k]!==undefined))return deny();
  const buyerId = required(env, PREFIX + 'BUYER_ID', UUID);
  if (env.PAYSTACK_SANDBOX_ACTOR_IDS !== buyerId) return deny();
  const stage = required(env, PREFIX + 'STAGE', /^(SUBMIT|POLL)$/) as IsolatedRefundScope['stage'];
  const providerRefundId = stage === 'POLL'
    ? required(env, PREFIX + 'PROVIDER_REFUND_ID', /^[A-Za-z0-9_-]{1,120}$/) : null;
  if (stage === 'SUBMIT' && env[PREFIX + 'PROVIDER_REFUND_ID'] !== undefined) return deny();
  const netMinor = BigInt(required(env, PREFIX + 'NET_MINOR', /^[1-9][0-9]{0,14}$/));
  const grossMinor = BigInt(required(env, PREFIX + 'GROSS_MINOR', /^[1-9][0-9]{0,14}$/));
  if (grossMinor <= netMinor) return deny();
  return Object.freeze({
    pilotId: required(env, PREFIX + 'PILOT_ID', UUID),
    stage, merchantId, buyerId, netMinor, grossMinor, providerRefundId,
    reference: required(env, PREFIX + 'REFERENCE', /^[A-Za-z0-9_-]{1,120}$/),
    orderId: required(env, PREFIX + 'ORDER_ID', UUID),
    refundId: required(env, PREFIX + 'REFUND_ID', UUID),
    permitId: required(env, PREFIX + 'PERMIT_ID', UUID),
  });
}

type ScopeRow = {
  id: string; customOrderId: string; status: string; amount: Parameters<typeof toExactMinorUnits>[0];
  currency: string; providerRefundId: string | null; attempts: number;
  paymentAttempt: { reference: string; provider: string; providerMode: string; paystackEnvironment: string | null; paystackMerchantId: string | null };
  customOrder: { buyerId: string };
};

export function assertIsolatedRefundRow(scope: IsolatedRefundScope, row: ScopeRow, claimed = false): void {
  if (scope.refundId !== row.id || scope.orderId !== row.customOrderId || scope.buyerId !== row.customOrder.buyerId ||
      scope.reference !== row.paymentAttempt.reference || row.paymentAttempt.provider !== 'PAYSTACK' ||
      row.paymentAttempt.providerMode !== 'test' || row.paymentAttempt.paystackEnvironment !== 'test' ||
      scope.merchantId !== row.paymentAttempt.paystackMerchantId || row.currency !== 'NGN' ||
      toExactMinorUnits(row.amount, 'NGN') !== scope.netMinor) deny();
  if (scope.stage === 'SUBMIT') {
    if (row.providerRefundId !== null || row.status !== (claimed ? 'SUBMITTING' : 'REQUESTED') ||
        row.attempts !== (claimed ? 1 : 0)) deny();
  } else if (row.status !== 'PROCESSING' || row.attempts !== 1 ||
    row.providerRefundId !== scope.providerRefundId || !scope.providerRefundId) deny();
}

export type DurableRefundHandoff = {
  id:string;stage:string;environment:string;merchantId:string;buyerId:string;orderId:string|null;refundId:string|null;
  reference:string|null;permitId:string|null;netMinor:bigint|null;grossMinor:bigint|null;feeMinor:bigint|null;
  expiresAt:Date;revokedAt:Date|null;
};
export function assertIsolatedRefundPilot(scope:IsolatedRefundScope,pilot:DurableRefundHandoff|null,now:Date) {
  if(!pilot||pilot.id!==scope.pilotId||pilot.stage!=='HANDOFF'||pilot.environment!=='sit'||pilot.revokedAt||pilot.expiresAt<=now||
    pilot.merchantId!==scope.merchantId||pilot.buyerId!==scope.buyerId||pilot.orderId!==scope.orderId||
    pilot.refundId!==scope.refundId||pilot.reference!==scope.reference||pilot.permitId!==scope.permitId||
    pilot.netMinor!==scope.netMinor||pilot.grossMinor!==scope.grossMinor||pilot.feeMinor!==scope.grossMinor-scope.netMinor)deny();
}
