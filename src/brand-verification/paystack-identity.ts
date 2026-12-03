import { originatingPaystackSecret, paystackMerchant } from '../common/utils/paystack-secret';

export type IdentityScope = { merchant: string; environment: 'test' };
export type IdentityInput = { firstName: string; lastName: string; bvn: string; bankCode: string; accountNumber: string };

export function identityControls(env: NodeJS.ProcessEnv = process.env) {
  const flags = [env.KYC_COLLECTION_ENABLED, env.KYC_PROVIDER_ENABLED, env.KYC_ENFORCEMENT_ENABLED];
  const valid = flags.every(value => value === undefined || value === 'true' || value === 'false');
  const approved = valid && ['local', 'test', 'sit'].includes(env.PAYSTACK_DEPLOYMENT ?? '') &&
    [env.KYC_POLICY_VERSION, env.KYC_CONSENT_VERSION, env.KYC_PROCESSING_APPROVAL].every(value =>
      typeof value === 'string' && /^[A-Za-z0-9.-]{1,80}$/.test(value));
  const execution = approved && flags[1] === 'true';
  return { execution, collection: execution && flags[0] === 'true', enforcement: approved && flags[2] === 'true' };
}

export class IdentityProviderError extends Error {
  constructor(readonly reason: 'DISABLED' | 'INVALID' | 'UNAVAILABLE' | 'RATE_LIMITED' | 'UNKNOWN',
    readonly retryAfterSeconds?: number) { super(reason); }
}

function customerPath(code: string) {
  if (!/^CUS_[A-Za-z0-9]+$/.test(code)) throw new IdentityProviderError('INVALID');
  return '/customer/' + code;
}

export class PaystackIdentityProvider {
  private async request(scope: IdentityScope, path: string, body?: object, expected = 200) {
    if (!identityControls().execution || scope.environment !== 'test' || scope.merchant !== paystackMerchant())
      throw new IdentityProviderError('DISABLED');
    const key = originatingPaystackSecret(scope.merchant, scope.environment);
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch('https://api.paystack.co' + path, {
          method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined,
        });
        if (response.status === 429) {
          const reset = Number(response.headers.get('x-ratelimit-reset'));
          throw new IdentityProviderError('RATE_LIMITED', Number.isFinite(reset) && reset > 0 ? Math.ceil(reset) : undefined);
        }
        if (response.status >= 500) throw new IdentityProviderError(body ? 'UNKNOWN' : 'UNAVAILABLE');
        if (response.status !== expected) throw new IdentityProviderError('INVALID');
        const result = await response.json();
        if (result?.status !== true) throw new IdentityProviderError(body ? 'UNKNOWN' : 'INVALID');
        return result.data;
      } catch (error) {
        const safe = error instanceof IdentityProviderError ? error : new IdentityProviderError(body ? 'UNKNOWN' : 'UNAVAILABLE');
        if (!body && attempt === 0 && safe.reason === 'UNAVAILABLE') continue;
        throw safe;
      }
    }
  }

  async create(scope: IdentityScope, email: string) {
    const data = await this.request(scope, '/customer', { email });
    if (!data || typeof data.customer_code !== 'string' || !Number.isSafeInteger(data.id) || data.id <= 0)
      throw new IdentityProviderError('UNKNOWN');
    customerPath(data.customer_code);
    return { code: data.customer_code as string, providerId: String(data.id) };
  }

  async profile(scope: IdentityScope, code: string) {
    const data = await this.request(scope, customerPath(code));
    if (data?.customer_code !== code || typeof data.first_name !== 'string' || typeof data.last_name !== 'string')
      throw new IdentityProviderError('INVALID');
    return { firstName: data.first_name as string, lastName: data.last_name as string };
  }

  async identify(scope: IdentityScope, code: string, input: IdentityInput) {
    await this.request(scope, customerPath(code) + '/identification', {
      country: 'NG', type: 'bank_account', first_name: input.firstName, last_name: input.lastName,
      bvn: input.bvn, bank_code: input.bankCode, account_number: input.accountNumber,
    }, 202);
    return 'PENDING' as const;
  }

  async resolve(scope: IdentityScope, bankCode: string, accountNumber: string) {
    const query = new URLSearchParams({ bank_code: bankCode, account_number: accountNumber });
    const data = await this.request(scope, '/bank/resolve?' + query);
    if (data?.account_number !== accountNumber || typeof data.account_name !== 'string' || !data.account_name.trim())
      throw new IdentityProviderError('INVALID');
    return data.account_name as string;
  }
}
