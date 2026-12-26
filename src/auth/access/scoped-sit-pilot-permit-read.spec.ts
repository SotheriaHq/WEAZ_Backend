import type { Prisma } from '@prisma/client';
import { readShopperPilot } from 'src/payment/standard-delivery-pilot';
import { scopedFactorAuthorityDigest } from './scoped-sit-pilot-factor-authority';
import { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from 'src/payment/paystack-customer-fee';

describe('scoped pilot permit downstream read gate', () => {
  const now = new Date();
  const shopperId = '00000000-0000-4000-8000-000000000001';
  const actor = { role: 'SuperAdmin', status: 'ACTIVE', authVersion: 4, mustResetPassword: false };
  const permit = { id: 'permit', issuedById: 'target', issuedByAuthVersion: 4, shopperId,
    sellerId: 'seller', sellerOwnerId: 'owner', variantId: 'variant', merchant: 'scoped-fixture',
    expiresAt: new Date(now.getTime() + 60_000) };
  const factors = [{ id: 'factor', kind: 'TOTP', verifiedAt: now }];
  const digest = scopedFactorAuthorityDigest(factors)!;
  const lease = { id: 'lease', issuerId: 'issuer', issuerAuthVersion: 2, issuerFactorDigest: digest,
    operatorAuthVersion: 4, operatorFactorDigest: digest, operatorSessionId: 'session', boundPermitId: permit.id,
    activatedAt: now, revokedAt: null, expiresAt: permit.expiresAt, shopperId, sellerId: permit.sellerId,
    sellerOwnerId: permit.sellerOwnerId, variantId: permit.variantId, merchantId: permit.merchant };
  let original: NodeJS.ProcessEnv;
  beforeEach(() => {
    original = process.env;
    process.env = { ...original, APP_ENV: 'sit', PAYSTACK_DEPLOYMENT: 'sit', PAYSTACK_SANDBOX_ACTOR_IDS: shopperId,
      PAYSTACK_MERCHANT_ID: permit.merchant, PAYSTACK_SECRET_KEY: 'sk_test_' + 'c'.repeat(40),
      PAYSTACK_CUSTOMER_FEE_MERCHANT_ID: permit.merchant, PAYSTACK_CUSTOMER_FEE_POLICY: PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,
      SCOPED_SIT_PILOT_OPERATOR_RUNTIME_ENABLED: 'true', SCOPED_SIT_PILOT_INDEPENDENT_ISSUER_ID: lease.issuerId };
  });
  afterEach(() => { process.env = original; });
  const db = (marker: typeof lease | null, issuer = { ...actor, authVersion: 2 }) => ({
    standardDeliveryPilotPermit: { findFirst: jest.fn().mockResolvedValue(permit) },
    user: { findUnique: jest.fn().mockResolvedValueOnce(actor).mockResolvedValueOnce({
      isEmailVerified: true, scopedPilotOperatorLease: marker, securityFactors: factors,
    }).mockResolvedValueOnce({ refreshTokens: [{ id: lease.operatorSessionId }] }).mockResolvedValueOnce({ ...issuer, isEmailVerified: true, scopedPilotOperatorLease: null, securityFactors: factors }) },
  }) as unknown as Pick<Prisma.TransactionClient, 'standardDeliveryPilotPermit' | 'user'>;
  it('preserves ordinary permit read; scopes exact independent authority', async () => {
    expect(await readShopperPilot(db(null),shopperId,now)).toEqual(permit);
    expect(await readShopperPilot(db(lease),shopperId,now)).toEqual(permit);
    expect(await readShopperPilot(db({...lease,boundPermitId:'other'}),shopperId,now)).toBeNull();
    expect(await readShopperPilot(db({...lease,operatorFactorDigest:'different'}),shopperId,now)).toBeNull();
    expect(await readShopperPilot(db({...lease,issuerFactorDigest:'different'}),shopperId,now)).toBeNull();
    expect(await readShopperPilot(db({...lease,expiresAt:now}),shopperId,now)).toBeNull();
    expect(await readShopperPilot(db(lease,{...actor,authVersion:3}),shopperId,now)).toBeNull();
    process.env.SCOPED_SIT_PILOT_OPERATOR_RUNTIME_ENABLED = 'false';
    expect(await readShopperPilot(db(lease),shopperId,now)).toBeNull();
    expect(await readShopperPilot(db(null),shopperId,now)).toEqual(permit);
  });
});
