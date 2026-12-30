import {
  canIssueScopedLease,
  canActivateScopedLease,
  canUseScopedLease,
  type Authority,
  type ExactProof,
  type Lease,
  type PendingLease,
  type Scope,
} from './scoped-sit-pilot-operator-policy';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const now = 1_800_000_000_000;
const context = { environment: 'sit', merchantMode: 'test', now };
const scope: Scope = { shopperId: uid(1), sellerId: uid(2), variantId: uid(3), destinationId: 'ng-la', merchantId: 'test-fixture-only' };
const issuer: Authority = { id: uid(4), role: 'SuperAdmin', status: 'ACTIVE', authVersion: 1, mustResetPassword: false, mailboxVerified: true, enrolledFactor: true, scopedPrincipal: false };
const operator: Authority = { ...issuer, id: uid(5), authVersion: 3, scopedPrincipal: true };
const action = { sessionId: uid(6), operationDigest: '0'.repeat(12) + ':' + 'a'.repeat(64) };
const proof = (actor: Authority): ExactProof => ({ actorId: actor.id, sessionId: action.sessionId, authVersion: actor.authVersion, operationDigest: action.operationDigest, verifiedAt: now - 2000, expiresAt: now + 10_000, challengeConsumedForThisRequest: true });
const lease: Lease = { phase: 'active', id: uid(7), operatorId: operator.id, issuerId: issuer.id, operatorAuthVersion: operator.authVersion, activatedAt: now - 500, issuerAuthVersion: issuer.authVersion, issuedAt: now - 1000, expiresAt: now + 3600_000, revokedAt: null, scope, boundPermitId: null };
const issue = { context, issuer, subjectId: operator.id, scope, sellerOwnerId: uid(8), expiresAt: now + 3600_000, newSubjectReservedAndEmailAvailable: true, action, proof: proof(issuer) };
const pending: PendingLease = { ...lease, phase: 'pending', operatorAuthVersion: null, activatedAt: null };
const activation = { context, pending, operator, issuer, scope, sellerOwnerId: uid(8), action, proof: proof(issuer) };
const use = { context, lease, operator, issuer, scope, sellerOwnerId: uid(8), operation: 'issue' as const, action, proof: proof(operator) };

describe('scoped SIT pilot operator policy kernel, synthetic inputs only', () => {
  it('allows exact independently verified issuance precondition and validated active lease use', () => {
    expect(canIssueScopedLease(issue)).toBe(true);
    expect(canUseScopedLease(use)).toBe(true);
  });
  it('activates only after genuine onboarding and independent issuer action proof', () => {
    expect(canActivateScopedLease(activation)).toBe(true);
    expect(canActivateScopedLease({ ...activation, operator: { ...operator, mailboxVerified: false } })).toBe(false);
    expect(canActivateScopedLease({ ...activation, operator: { ...operator, enrolledFactor: false } })).toBe(false);
    expect(canActivateScopedLease({ ...activation, proof: proof(operator) })).toBe(false);
    expect(canActivateScopedLease({ ...activation, issuer: { ...issuer, authVersion: 2 } })).toBe(false);
    expect(canActivateScopedLease({ ...activation, pending: { ...pending, revokedAt: now } })).toBe(false);
  });
  it('does not trust a dummy, scoped, self, conflicted, or nonparticipant issuer', () => {
    for (const patch of [{ mailboxVerified: false }, { enrolledFactor: false }, { scopedPrincipal: true }, { mustResetPassword: true }, { status: 'SUSPENDED' }, { role: 'Admin' }]) {
      expect(canIssueScopedLease({ ...issue, issuer: { ...issuer, ...patch } })).toBe(false);
    }
    expect(canIssueScopedLease({ ...issue, subjectId: issuer.id })).toBe(false);
    expect(canIssueScopedLease({ ...issue, subjectId: scope.shopperId })).toBe(false);
    expect(canIssueScopedLease({ ...issue, sellerOwnerId: issuer.id })).toBe(false);
    expect(canIssueScopedLease({ ...issue, newSubjectReservedAndEmailAvailable: false })).toBe(false);
  });
  it('rejects production, UAT, non-test merchant, and malformed environment', () => {
    for (const environment of ['production', 'uat', 'unknown', '']) {
      expect(canIssueScopedLease({ ...issue, context: { ...context, environment } })).toBe(false);
      expect(canUseScopedLease({ ...use, context: { ...context, environment } })).toBe(false);
    }
    expect(canIssueScopedLease({ ...issue, context: { ...context, merchantMode: 'live' } })).toBe(false);
    expect(canUseScopedLease({ ...use, context: { ...context, merchantMode: 'live' } })).toBe(false);
  });
  it('requires exact, independent, current, action-bound non-replayed proof', () => {
    const p = proof(operator);
    for (const altered of [
      { ...p, actorId: issuer.id }, { ...p, sessionId: uid(11) }, { ...p, authVersion: 1 },
      { ...p, operationDigest: '0'.repeat(12) + ':' + 'b'.repeat(64) }, { ...p, verifiedAt: now + 1 },
      { ...p, verifiedAt: now - 300_000 }, { ...p, expiresAt: now },
      { ...p, challengeConsumedForThisRequest: false },
    ]) expect(canUseScopedLease({ ...use, proof: altered })).toBe(false);
    expect(canUseScopedLease({ ...use, proof: null })).toBe(false);
    expect(canIssueScopedLease({ ...issue, proof: proof(operator) })).toBe(false);
  });
  it('denies unverified or incomplete onboarding and actor changes after activation', () => {
    for (const patch of [{ mailboxVerified: false }, { enrolledFactor: false }, { mustResetPassword: true }, { authVersion: 4 }, { status: 'DEACTIVATED' }, { scopedPrincipal: false }]) {
      expect(canUseScopedLease({ ...use, operator: { ...operator, ...patch } })).toBe(false);
    }
    expect(canUseScopedLease({ ...use, issuer: { ...issuer, authVersion: 2 } })).toBe(false);
    expect(canUseScopedLease({ ...use, issuer: { ...issuer, enrolledFactor: false } })).toBe(false);
  });
  it('denies a moved scope, expired, revoked, future, oversized or used lease', () => {
    for (const patch of [{ shopperId: uid(12) }, { sellerId: uid(13) }, { variantId: uid(14) }, { merchantId: 'different-test-merchant' }]) {
      expect(canUseScopedLease({ ...use, scope: { ...scope, ...patch } })).toBe(false);
    }
    for (const patch of [{ revokedAt: now - 1 }, { expiresAt: now }, { issuedAt: now + 1 }, { activatedAt: now + 1 }, { expiresAt: now + 3 * 3600_000 }, { boundPermitId: uid(9) }]) {
      expect(canUseScopedLease({ ...use, lease: { ...lease, ...patch } })).toBe(false);
    }
    expect(canUseScopedLease({ ...use, sellerOwnerId: operator.id })).toBe(false);
    expect(canIssueScopedLease({ ...issue, expiresAt: now + 2 * 3600_000 + 1 })).toBe(false);
  });
  it('revocation is restricted to the one exact durable permit binding', () => {
    const bound = { ...lease, boundPermitId: uid(9) };
    expect(canUseScopedLease({ ...use, lease: bound, operation: 'revoke', permitId: uid(9) })).toBe(true);
    expect(canUseScopedLease({ ...use, lease: bound, operation: 'revoke', permitId: uid(10) })).toBe(false);
    expect(canUseScopedLease({ ...use, operation: 'revoke', permitId: uid(9) })).toBe(false);
  });
});
