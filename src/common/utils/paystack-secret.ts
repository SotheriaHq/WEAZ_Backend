const PAYSTACK_SECRET_ENV_KEYS = [
  'PAYSTACK_SECRET_KEY', 'PAYSTACK_SECRET', 'PAYSTACK_SECRET_API', 'PAYSTACK_TEST_SECRET_API',
] as const;

type Environment = NodeJS.ProcessEnv;
const sandboxDeployments = new Set(['local', 'development', 'test', 'sit']);

export function isPaystackSandbox(env: Environment = process.env): boolean {
  return sandboxDeployments.has(env.PAYSTACK_DEPLOYMENT?.trim().toLowerCase() ?? '');
}

function validatedSecret(value: string, env: Environment): string {
  if (!isPaystackSandbox(env) || !/^sk_test_[a-zA-Z0-9]{32,}$/.test(value)) {
    throw new Error('Paystack credential or deployment is not approved for sandbox use.');
  }
  return value;
}

export function resolvePaystackSecret(env: Environment = process.env): string {
  const values = new Set(PAYSTACK_SECRET_ENV_KEYS.map(key => env[key]?.trim()).filter(Boolean));
  if (values.size > 1) throw new Error('Conflicting Paystack credential aliases.');
  const secret = values.values().next().value;
  return secret ? validatedSecret(secret, env) : '';
}

export function paystackMerchant(env: Environment = process.env): string {
  const id = env.PAYSTACK_MERCHANT_ID?.trim() ?? '';
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(id) || !resolvePaystackSecret(env)) {
    throw new Error('Paystack merchant configuration is incomplete.');
  }
  if (env.PAYSTACK_HISTORICAL_SECRET_KEY?.trim() === resolvePaystackSecret(env)) throw new Error('Paystack merchant credentials overlap.');
  if (id === env.PAYSTACK_HISTORICAL_MERCHANT_ID?.trim()) throw new Error('Paystack merchant roles overlap.');
  return id;
}

export function originatingPaystackSecret(merchant: string | null | undefined, environment: string | null | undefined, env: Environment = process.env): string {
  if (!merchant || environment !== 'test') throw new Error('Paystack origin requires reconciliation.');
  if (merchant === paystackMerchant(env)) return resolvePaystackSecret(env);
  if (merchant !== env.PAYSTACK_HISTORICAL_MERCHANT_ID?.trim()) throw new Error('Unrecognized Paystack merchant.');
  const historical = validatedSecret(env.PAYSTACK_HISTORICAL_SECRET_KEY?.trim() ?? '', env);
  if (historical === resolvePaystackSecret(env)) throw new Error('Paystack merchant credentials overlap.');
  return historical;
}

export function hasLivePaystackSecret(env: Environment = process.env): boolean {
  return PAYSTACK_SECRET_ENV_KEYS.some(key => env[key]?.trim().toLowerCase().startsWith('sk_live_'));
}

export function describePaystackSecretEnvKeys(): string {
  return PAYSTACK_SECRET_ENV_KEYS.join(', ');
}

export type PaystackOperation = 'INITIALIZE' | 'SAVED_CHARGE' | 'RENEWAL' | 'DESTINATION' | 'PAYOUT_TRANSFERS' | 'PAYOUT_FINALIZE' | 'REFUND';

export function paystackExecutionEnabled(operation: PaystackOperation, env: Environment = process.env): boolean {
  return isPaystackSandbox(env) && env.PAYSTACK_EXECUTION_SUSPENDED === 'false'
    && env[`PAYSTACK_${operation}_ENABLED`] === 'true';
}

export function requirePaystackExecution(operation: PaystackOperation): void {
  if (!paystackExecutionEnabled(operation)) throw new Error('Paystack operation is suspended.');
  paystackMerchant();
}

export function sandboxActorGateApplies(env: Environment = process.env): boolean {
  return env.PAYSTACK_DEPLOYMENT?.trim().toLowerCase() === 'sit';
}

export function sandboxActorAllowed(actorId: string | null | undefined, env: Environment = process.env): boolean {
  if (!sandboxActorGateApplies(env)) return true;
  const allowed = String(env.PAYSTACK_SANDBOX_ACTOR_IDS ?? '')
    .split(',')
    .map(id => id.trim().toLowerCase())
    .filter(Boolean);
  const actor = String(actorId ?? '').trim().toLowerCase();
  return actor.length > 0 && allowed.includes(actor);
}

export function assertSandboxActor(actorId: string | null | undefined, env: Environment = process.env): void {
  if (!sandboxActorAllowed(actorId, env)) throw new Error('Paystack operation is suspended.');
}

export type PaystackOrigin = { paystackMerchantId?: string | null; paystackEnvironment?: string | null };

export function assertActivePaystackOrigin(origin: PaystackOrigin): void {
  if (origin.paystackEnvironment !== 'test' || origin.paystackMerchantId !== paystackMerchant()) {
    throw new Error('Paystack resource belongs to another or unknown merchant.');
  }
}
