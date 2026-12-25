/**
 * Draft policy kernel for an eventual scoped SIT operator lease. All arguments
 * must be derived from locked server-side persistence and validated security
 * context, never from DTOs, headers, query parameters, or claimed actor IDs.
 *
 * Intentionally not wired to a controller or runtime authorizer. It grants no
 * privileges; implementation of durable issuance, verification, session and
 * transactional fences must be reviewed before integration.
 */
const MAX_LEASE_MS = 2 * 60 * 60 * 1000;
const MAX_PROOF_AGE_MS = 5 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST = /^[0-9a-f]{12}:[0-9a-f]{64}$/i;

export type Scope = Readonly<{
  shopperId: string;
  sellerId: string;
  variantId: string;
  destinationId: 'ng-la';
  merchantId: string;
}>;
export type Authority = Readonly<{
  id: string;
  role: string;
  status: string;
  authVersion: number;
  mustResetPassword: boolean;
  /** Durable mailbox verification, established by supported verification workflow. */
  mailboxVerified: boolean;
  /** Current, non-revoked authenticator enrollment from persistence. */
  enrolledFactor: boolean;
  /** True for an already restricted temporary principal; cannot provision others. */
  scopedPrincipal: boolean;
}>;
export type ExactProof = Readonly<{
  actorId: string;
  sessionId: string;
  authVersion: number;
  operationDigest: string;
  verifiedAt: number;
  expiresAt: number;
  /** Correlates to this transaction's validated/consumed challenge. */
  challengeConsumedForThisRequest: boolean;
}>;
type Context = Readonly<{ environment: string; merchantMode: string; now: number }>;
type ActionContext = Readonly<{ sessionId: string; operationDigest: string }>;
export type Lease = Readonly<{
  phase: 'active';
  id: string;
  operatorId: string;
  issuerId: string;
  /** Bound only after genuine setup and independent activation, never at initial creation. */
  operatorAuthVersion: number;
  activatedAt: number;
  issuerAuthVersion: number;
  issuedAt: number;
  expiresAt: number;
  revokedAt: number | null;
  scope: Scope;
  /** Set by durable one-time pilot binding, never supplied by the operator. */
  boundPermitId: string | null;
}>;

export type PendingLease = Readonly<Omit<Lease, 'phase' | 'operatorAuthVersion' | 'activatedAt'> & {
  phase: 'pending';
  operatorAuthVersion: null;
  activatedAt: null;
}>;

function validContext(context: Context): boolean {
  return context.environment === 'sit' && context.merchantMode === 'test' &&
    Number.isSafeInteger(context.now) && context.now > 0;
}
function validScope(scope: Scope): boolean {
  return [scope.shopperId, scope.sellerId, scope.variantId].every(id => UUID.test(id)) &&
    scope.destinationId === 'ng-la' && typeof scope.merchantId === 'string' &&
    scope.merchantId.length > 0;
}
function exactScope(left: Scope, right: Scope): boolean {
  return validScope(left) && validScope(right) &&
    left.shopperId === right.shopperId && left.sellerId === right.sellerId &&
    left.variantId === right.variantId && left.destinationId === right.destinationId &&
    left.merchantId === right.merchantId;
}
function currentAuthority(actor: Authority): boolean {
  return UUID.test(actor.id) && actor.role === 'SuperAdmin' && actor.status === 'ACTIVE' &&
    Number.isSafeInteger(actor.authVersion) && actor.authVersion >= 0 &&
    !actor.mustResetPassword && actor.mailboxVerified === true && actor.enrolledFactor === true;
}
function exactProof(context: Context, actor: Authority, action: ActionContext, proof: ExactProof | null): boolean {
  return Boolean(proof && UUID.test(action.sessionId) && DIGEST.test(action.operationDigest) &&
    proof.actorId === actor.id && proof.authVersion === actor.authVersion &&
    proof.sessionId === action.sessionId && proof.operationDigest === action.operationDigest &&
    Number.isSafeInteger(proof.verifiedAt) && Number.isSafeInteger(proof.expiresAt) &&
    proof.verifiedAt <= context.now && context.now - proof.verifiedAt < MAX_PROOF_AGE_MS &&
    proof.expiresAt > context.now && proof.expiresAt <= proof.verifiedAt + MAX_PROOF_AGE_MS &&
    proof.challengeConsumedForThisRequest === true);
}
function validWindow(issuedAt: number, expiresAt: number, now: number): boolean {
  return Number.isSafeInteger(issuedAt) && Number.isSafeInteger(expiresAt) &&
    issuedAt > 0 && issuedAt <= now && expiresAt > now &&
    expiresAt - issuedAt <= MAX_LEASE_MS;
}

/** Precondition for a new, initially unverified principal, never a promotion. */
export function canIssueScopedLease(input: Readonly<{
  context: Context;
  issuer: Authority;
  subjectId: string;
  scope: Scope;
  sellerOwnerId: string;
  expiresAt: number;
  /** Server checks both current and pending emails under the issuance transaction. */
  newSubjectReservedAndEmailAvailable: boolean;
  action: ActionContext;
  proof: ExactProof | null;
}>): boolean {
  const { context, issuer, subjectId, scope, sellerOwnerId, expiresAt, action, proof } = input;
  return validContext(context) && currentAuthority(issuer) && issuer.scopedPrincipal === false &&
    UUID.test(subjectId) && subjectId !== issuer.id && validScope(scope) && 
    UUID.test(sellerOwnerId) && ![scope.shopperId, sellerOwnerId].includes(subjectId) &&
    ![scope.shopperId, sellerOwnerId].includes(issuer.id) &&
    validWindow(context.now, expiresAt, context.now) &&
    input.newSubjectReservedAndEmailAvailable === true && exactProof(context, issuer, action, proof);
}

/** Activation binds the actual post-setup auth version; it is a separate issuer-approved step. */
export function canActivateScopedLease(input: Readonly<{
  context: Context;
  pending: PendingLease;
  operator: Authority;
  issuer: Authority;
  scope: Scope;
  sellerOwnerId: string;
  action: ActionContext;
  proof: ExactProof | null;
}>): boolean {
  const { context, pending, operator, issuer, scope, sellerOwnerId, action, proof } = input;
  return validContext(context) && pending.phase === 'pending' &&
    pending.operatorAuthVersion === null && pending.activatedAt === null &&
    UUID.test(pending.id) && pending.revokedAt === null &&
    pending.boundPermitId === null && validWindow(pending.issuedAt, pending.expiresAt, context.now) &&
    currentAuthority(operator) && currentAuthority(issuer) &&
    operator.scopedPrincipal === true && issuer.scopedPrincipal === false &&
    operator.id === pending.operatorId && issuer.id === pending.issuerId &&
    issuer.id !== operator.id && issuer.authVersion === pending.issuerAuthVersion &&
    exactScope(pending.scope, scope) && UUID.test(sellerOwnerId) &&
    ![scope.shopperId, sellerOwnerId].includes(operator.id) &&
    ![scope.shopperId, sellerOwnerId].includes(issuer.id) &&
    exactProof(context, issuer, action, proof);
}

/** Exact sensitive pilot operation; unrelated routes must be denied independently. */
export function canUseScopedLease(input: Readonly<{
  context: Context;
  lease: Lease;
  operator: Authority;
  issuer: Authority;
  scope: Scope;
  /** Seller owner must be checked using the actual current brand relationship. */
  sellerOwnerId: string;
  operation: 'issue' | 'revoke';
  permitId?: string;
  action: ActionContext;
  proof: ExactProof | null;
}>): boolean {
  const { context, lease, operator, issuer, scope, action, proof, sellerOwnerId } = input;
  if (!validContext(context) || lease.phase !== 'active' || !UUID.test(lease.id) || lease.revokedAt !== null ||
      !validWindow(lease.issuedAt, lease.expiresAt, context.now) ||
      !Number.isSafeInteger(lease.activatedAt) || lease.activatedAt < lease.issuedAt || lease.activatedAt > context.now ||
      !currentAuthority(operator) || !currentAuthority(issuer) ||
      operator.scopedPrincipal !== true || issuer.scopedPrincipal !== false ||
      lease.operatorId !== operator.id || lease.issuerId !== issuer.id ||
      issuer.id === operator.id || lease.operatorAuthVersion !== operator.authVersion ||
      lease.issuerAuthVersion !== issuer.authVersion ||
      !exactScope(lease.scope, scope) || !UUID.test(sellerOwnerId) ||
      [scope.shopperId, sellerOwnerId].includes(operator.id) ||
      [scope.shopperId, sellerOwnerId].includes(issuer.id) ||
      !exactProof(context, operator, action, proof)) return false;
  if (input.operation === 'issue') return lease.boundPermitId === null && input.permitId === undefined;
  if (input.operation === 'revoke') return typeof input.permitId === 'string' &&
    UUID.test(input.permitId) && input.permitId === lease.boundPermitId;
  return false;
}

