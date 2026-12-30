/**
 * Proposal-only ingress policy contract. NOT imported by runtime code.
 * Inputs represent authoritative, locked server state after the existing JWT,
 * role/permission, session, adaptive-action and transaction-bound proof checks.
 * A client/body/header must NEVER supply these observation records. Returning
 * true is not authentication, actual proof validation, or an executable route.
 */
export type PilotStage = 'EMPTY' | 'PREVIEWED' | 'BAGGED' | 'QUOTED' |
  'INITIALIZED' | 'CAPTURED' | 'BRAND_ACCEPTED' | 'EXTENSION_REQUESTED' | 'DISPUTE_OPEN' | 'CLAIMED' | 'PERMIT_ISSUED' | 'HANDOFF' | 'CLOSED';

export type PilotAuthority = Readonly<{
  id: string;
  authVersion: number;
  role: 'User' | 'Admin' | 'SuperAdmin';
  current: boolean;
  verifiedMailbox: boolean;
  verifiedFactor: boolean;
}>;

export type Pilot = Readonly<{
  environment: 'sit' | 'production' | 'uat' | 'unknown';
  merchantMode: 'test' | 'live' | 'unknown';
  merchantId: string;
  expiresAt: number;
  revoked: boolean;
  stage: PilotStage;
  buyer: PilotAuthority;
  sellerOwner: PilotAuthority;
  extensionTarget: string;
  extensionDays: number;
  extensionRequestId: string | null;
  claimant: PilotAuthority;
  approver: PilotAuthority;
  configurationId: string;
  intentId: string | null;
  orderId: string | null;
  customCheckoutSessionId: string | null;
  unifiedCheckoutSessionId: string | null;
  quoteDigest: string | null;
  idempotencyKey: string | null;
  reference: string | null;
  disputeId: string | null;
  permitId: string | null;
  netMinor: bigint | null;
  grossMinor: bigint | null;
  feeMinor: bigint | null;
  approvedCheckoutCallback: string;
  approvedIssueType: string;
}>;

export type PilotActor = Readonly<{
  id: string;
  role: PilotAuthority['role'];
  authVersion: number;
  sessionId: string;
  currentSession: boolean;
  permissionCodes: readonly string[];
}>;

/** Observation of real proof verified AND consumed by the existing critical
 * transaction boundary. Tests use synthetic observations, not real factors. */
type ConsumedAction = Readonly<{
  actorId: string;
  sessionId: string;
  authVersion: number;
  digest: string;
  requestId: string;
  consumedInThisTransaction: boolean;
}>;

type ResourceObservation = Readonly<{
  configurationId?: string;
  intentId?: string;
  orderId?: string;
  customCheckoutSessionId?: string;
  unifiedCheckoutSessionId?: string;
  checkoutBuyerId?: string;
  quoteDigest?: string;
  idempotencyKey?: string;
  reference?: string;
  disputeId?: string;
  permitId?: string;
  sellerOwnerId?: string;
  acceptedOrder?: boolean;
  extensionRequestId?: string;
  extensionOpen?: boolean;
  orderBuyerId?: string;
  merchantId?: string;
  captureMode?: string;
  oneCustomBagLine?: boolean;
  noOtherCapture?: boolean;
  singleAppliedCapture?: boolean;
  buyerFeeAcceptance?: boolean;
  activeOrder?: boolean;
  activeDisputeClaimantId?: string | null;
  noOpenProposalOrHistory?: boolean;
  exactPermitUnconsumed?: boolean;
}>;
type RequestObservation = Readonly<{
  method: string;
  route: string;
  actor: PilotActor;
  requestId: string;
  operationDigest: string;
  proof?: ConsumedAction;
  resources: ResourceObservation;
  body?: Readonly<{
    paymentMethod?: string;
    gateway?: string;
    channel?: string;
    rawCardOrSavedMethod?: boolean;
    paymentConsent?: boolean;
    acceptedLegalDocuments?: boolean;
    acceptProviderFee?: boolean;
    expectedCurrency?: string;
    expectedTotalMinor?: bigint;
    callbackUrl?: string;
    promoOrStandardDelivery?: boolean;
    explicitPermitApproval?: boolean;
    netMinor?: bigint;
    grossMinor?: bigint;
    issueType?: string;
    extensionTarget?: string;
    extensionDays?: number;
    extensionResponse?: string;
    resolution?: string;
    partialAmountOrExtension?: boolean;
  }>;
  /** Persisted exact owner checkout authorization, not a buyer request field.
   * A real issuance/consumption transaction is mandatory before use. */
  checkoutApproval?: Readonly<{
    approverId: string;
    approverAuthVersion: number;
    quoteDigest: string;
    idempotencyKey: string;
    netMinor: bigint;
    expectedCurrency: string;
    callbackUrl: string;
    expiresAt: number;
    consumedInThisTransaction: boolean;
  }>;
}>;

type Action = 'PRICE' | 'CREATE' | 'QUOTE' | 'INITIALIZE' | 'VERIFY' |
  'ACCEPT_ORDER' | 'EXTENSION' | 'OPEN_DISPUTE' | 'CLAIM' | 'PREVIEW_PERMIT' | 'ISSUE_PERMIT' | 'RESOLVE';
const ROUTES: Readonly<Record<string, Readonly<{ action: Action; stage: PilotStage; actor: 'buyer' | 'sellerOwner' | 'claimant' | 'approver' }>>> = Object.freeze({
  'POST /custom-orders/price-preview': {action:'PRICE',stage:'EMPTY',actor:'buyer'},
  'POST /custom-orders': {action:'CREATE',stage:'PREVIEWED',actor:'buyer'},
  'POST /payment/quote-isolated-unified': {action:'QUOTE',stage:'BAGGED',actor:'buyer'},
  'POST /payment/initialize-unified': {action:'INITIALIZE',stage:'QUOTED',actor:'buyer'},
  'POST /payment/verify': {action:'VERIFY',stage:'INITIALIZED',actor:'buyer'},
  'POST /brands/:brandId/custom-orders/:id/accept': {action:'ACCEPT_ORDER',stage:'CAPTURED',actor:'sellerOwner'},
  'POST /brands/:brandId/custom-orders/:id/extension-requests': {action:'EXTENSION',stage:'BRAND_ACCEPTED',actor:'sellerOwner'},
  'POST /custom-orders/:id/extension-requests/:requestId/respond': {action:'OPEN_DISPUTE',stage:'EXTENSION_REQUESTED',actor:'buyer'},
  'POST /admin/dispute-queue/:id/claim': {action:'CLAIM',stage:'DISPUTE_OPEN',actor:'claimant'},
  'GET /admin/custom-order-queue/orders/:id/test-fee-refund-permit': {action:'PREVIEW_PERMIT',stage:'CLAIMED',actor:'approver'},
  'POST /admin/custom-order-queue/orders/:id/test-fee-refund-permit': {action:'ISSUE_PERMIT',stage:'CLAIMED',actor:'approver'},
  'POST /admin/dispute-queue/:id/test-fee-refund-resolution': {action:'RESOLVE',stage:'PERMIT_ISSUED',actor:'claimant'},
});
export function lookupIsolatedCommerceRoute(method: string, canonicalNestRoute: string): Action | null {
  // No decoding, normalization, prefix or wildcard matching here.
  return ROUTES[method + ' ' + canonicalNestRoute]?.action ?? null;
}

const nonempty = (value: string | null | undefined): value is string =>
  typeof value === 'string' && value.length > 0;
function currentActor(expected: PilotAuthority, actor: PilotActor): boolean {
  return expected.current && expected.verifiedMailbox && expected.id === actor.id &&
    expected.role === actor.role && expected.authVersion === actor.authVersion &&
    actor.currentSession && nonempty(actor.sessionId);
}
function exactProof(request: RequestObservation): boolean {
  const proof = request.proof;
  return !!proof && proof.consumedInThisTransaction && nonempty(request.operationDigest) &&
    nonempty(request.requestId) && proof.actorId === request.actor.id &&
    proof.authVersion === request.actor.authVersion && proof.sessionId === request.actor.sessionId &&
    proof.digest === request.operationDigest && proof.requestId === request.requestId;
}
const permitted = (request: RequestObservation, code: string): boolean =>
  request.actor.permissionCodes.includes(code);
function ownedOrder(pilot: Pilot, r: ResourceObservation): boolean {
  return nonempty(pilot.orderId) && r.orderId === pilot.orderId && r.orderBuyerId === pilot.buyer.id;
}
function exactCheckout(pilot: Pilot, r: ResourceObservation): boolean {
  return nonempty(pilot.intentId) && r.intentId === pilot.intentId &&
    r.configurationId === pilot.configurationId && nonempty(pilot.customCheckoutSessionId) &&
    r.customCheckoutSessionId === pilot.customCheckoutSessionId && r.checkoutBuyerId === pilot.buyer.id &&
    pilot.orderId === null && r.oneCustomBagLine === true;
}
function captureBound(pilot: Pilot, r: ResourceObservation): boolean {
  return nonempty(pilot.reference) && r.reference === pilot.reference &&
    nonempty(pilot.unifiedCheckoutSessionId) && r.unifiedCheckoutSessionId === pilot.unifiedCheckoutSessionId &&
    r.checkoutBuyerId === pilot.buyer.id && nonempty(pilot.intentId) && r.intentId === pilot.intentId &&
    r.merchantId === pilot.merchantId && r.captureMode === 'test';
}
function eligibleAppliedCapture(pilot: Pilot, r: ResourceObservation): boolean {
  return ownedOrder(pilot,r) && captureBound(pilot,r) && r.singleAppliedCapture === true &&
    r.buyerFeeAcceptance === true && r.noOpenProposalOrHistory === true &&
    pilot.netMinor !== null && pilot.netMinor > 0n &&
    pilot.feeMinor !== null && pilot.feeMinor > 0n && pilot.grossMinor === pilot.netMinor + pilot.feeMinor;
}
function exactClaim(pilot: Pilot, r: ResourceObservation): boolean {
  return nonempty(pilot.disputeId) && r.disputeId === pilot.disputeId &&
    r.activeDisputeClaimantId === pilot.claimant.id && eligibleAppliedCapture(pilot,r);
}

/** Design predicate only; require live authorization, lock and actual proof
 * enforcement outside this function on every authoritative mutation. */
export function proposedIsolatedCommerceAdmission(pilot: Pilot, request: RequestObservation, dbNow: number): boolean {
  const rule = ROUTES[request.method + ' ' + request.route];
  if (!rule || pilot.environment !== 'sit' || pilot.merchantMode !== 'test' || !nonempty(pilot.merchantId) ||
      pilot.revoked || !Number.isFinite(dbNow) || !Number.isFinite(pilot.expiresAt) || pilot.expiresAt <= dbNow || pilot.stage !== rule.stage ||
      new Set([pilot.buyer.id,pilot.sellerOwner.id,pilot.claimant.id,pilot.approver.id]).size !== 4 ||
      ![pilot.buyer.id,pilot.sellerOwner.id,pilot.claimant.id,pilot.approver.id].every(nonempty) || pilot.buyer.role !== 'User' || pilot.sellerOwner.role!=='User' || !pilot.sellerOwner.current || !pilot.sellerOwner.verifiedMailbox ||
      !pilot.claimant.current || !pilot.approver.current || !pilot.claimant.verifiedMailbox ||
      !pilot.approver.verifiedMailbox || !pilot.claimant.verifiedFactor || !pilot.approver.verifiedFactor ||
      pilot.approver.role !== 'SuperAdmin' || !['Admin','SuperAdmin'].includes(pilot.claimant.role) ||
      !currentActor(pilot[rule.actor],request.actor)) return false;
  const r = request.resources, b = request.body ?? {};
  switch(rule.action) {
    case 'PRICE': return r.configurationId === pilot.configurationId && pilot.intentId === null && r.noOtherCapture === true;
    case 'CREATE': return r.configurationId === pilot.configurationId && nonempty(pilot.intentId) &&
      r.intentId === pilot.intentId && pilot.customCheckoutSessionId === null && pilot.orderId === null && r.noOtherCapture === true;
    case 'QUOTE': return exactCheckout(pilot,r) && r.noOtherCapture === true;
    case 'INITIALIZE': {
      const a = request.checkoutApproval;
      return exactCheckout(pilot,r) && r.noOtherCapture === true && pilot.reference === null && pilot.unifiedCheckoutSessionId === null &&
        nonempty(pilot.quoteDigest) && r.quoteDigest === pilot.quoteDigest &&
        nonempty(pilot.idempotencyKey) && r.idempotencyKey === pilot.idempotencyKey &&
        pilot.netMinor !== null && pilot.netMinor > 0n && b.expectedTotalMinor === pilot.netMinor &&
        b.expectedCurrency === 'NGN' && b.paymentMethod === 'PAYSTACK' && b.channel === 'CARD' &&
        b.rawCardOrSavedMethod === false && b.paymentConsent === true && b.acceptedLegalDocuments === true &&
        b.acceptProviderFee === true && b.promoOrStandardDelivery === false &&
        b.callbackUrl === pilot.approvedCheckoutCallback &&
        !!a && a.approverId === pilot.approver.id && a.approverAuthVersion === pilot.approver.authVersion &&
        a.quoteDigest === pilot.quoteDigest && a.idempotencyKey === pilot.idempotencyKey &&
        a.netMinor === pilot.netMinor && a.expectedCurrency === 'NGN' &&
        a.callbackUrl === pilot.approvedCheckoutCallback && a.expiresAt > dbNow && a.consumedInThisTransaction;
    }
    case 'VERIFY': return captureBound(pilot,r) && pilot.orderId === null && b.gateway === 'PAYSTACK';
    case 'ACCEPT_ORDER': return eligibleAppliedCapture(pilot,r)&&r.activeOrder===true&&r.sellerOwnerId===pilot.sellerOwner.id;
    case 'EXTENSION': return eligibleAppliedCapture(pilot,r)&&r.activeOrder===true&&r.acceptedOrder===true&&r.sellerOwnerId===pilot.sellerOwner.id&&pilot.extensionRequestId===null&&b.extensionTarget===pilot.extensionTarget&&b.extensionDays===pilot.extensionDays;
    case 'OPEN_DISPUTE': return eligibleAppliedCapture(pilot,r) && r.activeOrder === true && pilot.disputeId === null && nonempty(pilot.extensionRequestId)&&r.extensionRequestId===pilot.extensionRequestId&&r.extensionOpen===true&&b.extensionResponse==='REJECTED'&&pilot.approvedIssueType==='UNREASONABLE_DELAY';
    case 'CLAIM': return eligibleAppliedCapture(pilot,r) && nonempty(pilot.disputeId) &&
      r.disputeId === pilot.disputeId && r.activeDisputeClaimantId === null && permitted(request,'disputes.claim');
    case 'PREVIEW_PERMIT': return exactClaim(pilot,r) && permitted(request,'disputes.refund') && pilot.permitId === null;
    case 'ISSUE_PERMIT': return exactClaim(pilot,r) && permitted(request,'disputes.refund') &&
      pilot.permitId === null && b.explicitPermitApproval === true &&
      b.netMinor === pilot.netMinor && b.grossMinor === pilot.grossMinor && exactProof(request);
    case 'RESOLVE': return exactClaim(pilot,r) && permitted(request,'disputes.resolve') &&
      permitted(request,'disputes.refund') && nonempty(pilot.permitId) && r.permitId === pilot.permitId &&
      r.exactPermitUnconsumed === true && b.resolution === 'CANCEL_AND_REFUND' &&
      b.partialAmountOrExtension === false && exactProof(request);
  }
}
