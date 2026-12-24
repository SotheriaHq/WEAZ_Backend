/** Draft policy calculations. Inputs are server-verified snapshots, never client payloads. */
export const REASON_REFUND_POLICY_VERSION = '2026.12.24-v1.9' as const;

export type RefundCause =
  | 'SHOPPER_VOLUNTARY'
  | 'BRAND_CANCELLATION'
  | 'ORDINARY_DISPUTE'
  | 'STATUTORY_REMEDY'
  | 'JUMP_NOT_APPLIED'
  | 'CAPTURE_NOT_FULFILLED';
export type FeePayer = 'NONE' | 'BRAND' | 'ARU';
export type CaptureComponent = {
  id: string;
  kind: 'STANDARD' | 'CUSTOM' | 'JUMP' | 'UNAPPLIED_CAPTURE';
  principalMinor: bigint;
  brandId: string | null;
};
export type AllocatedComponent = CaptureComponent & { feeMinor: bigint };

export function allocateVerifiedFee(
  components: readonly CaptureComponent[],
  capturePrincipalMinor: bigint,
  verifiedFeeMinor: bigint,
): AllocatedComponent[] {
  if (capturePrincipalMinor <= 0n || verifiedFeeMinor < 0n || !components.length ||
      components.some(c => !c.id || c.principalMinor <= 0n) ||
      new Set(components.map(c => c.id)).size !== components.length ||
      components.reduce((s,c) => s + c.principalMinor, 0n) !== capturePrincipalMinor)
    throw new Error('REFUND_COMPONENT_SNAPSHOT_REQUIRES_RECONCILIATION');
  const ranked = components.map(c => {
    const numerator = verifiedFeeMinor * c.principalMinor;
    return { ...c, feeMinor: numerator / capturePrincipalMinor, remainder: numerator % capturePrincipalMinor };
  }).sort((a,b) => a.remainder === b.remainder
    ? a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    : a.remainder > b.remainder ? -1 : 1);
  const unallocated = verifiedFeeMinor - ranked.reduce((s,c) => s + c.feeMinor, 0n);
  return ranked.map(({ remainder: _remainder, ...component }, i) => ({
    ...component, feeMinor: component.feeMinor + (BigInt(i) < unallocated ? 1n : 0n),
  })).sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Authority comes from the trusted command/event, not a reason string. */
export type RefundAuthority =
  | { cause: 'SHOPPER_VOLUNTARY'; actor: 'BUYER'; evidenceId: string }
  | { cause: 'BRAND_CANCELLATION'; actor: 'BRAND'; evidenceId: string; sellerTermsVersion: string }
  | { cause: 'ORDINARY_DISPUTE'; actor: 'ADMIN'; evidenceId: string }
  | { cause: 'STATUTORY_REMEDY'; actor: 'ADMIN'; evidenceId: string; brandCancellationTermsVersion?: string }
  | { cause: 'JUMP_NOT_APPLIED'; actor: 'SYSTEM'; evidenceId: string; terminalFailureProven: true; jumpApplied: false }
  | { cause: 'CAPTURE_NOT_FULFILLED'; actor: 'SYSTEM' | 'ADMIN'; evidenceId: string; terminalFailureProven: true };

export function reasonRefundTerms(input: {
  authority: RefundAuthority;
  component: AllocatedComponent;
  eligiblePrincipalMinor: bigint;
  priorPrincipalMinor: bigint;
  priorFeeMinor: bigint;
  originalBuyerTermsVersion: string;
}) {
  const {authority:a, component:c, eligiblePrincipalMinor:p, priorPrincipalMinor:previous, priorFeeMinor:feePreviously} = input;
  if (!a.evidenceId || !input.originalBuyerTermsVersion || c.principalMinor <= 0n ||
      c.feeMinor < 0n || p < 0n || previous < 0n || feePreviously < 0n ||
      p + previous > c.principalMinor || feePreviously > c.feeMinor)
    throw new Error('REFUND_POLICY_EVIDENCE_OR_CAP_INVALID');
  let feePayer: FeePayer = 'NONE';
  switch (a.cause) {
    case 'SHOPPER_VOLUNTARY':
      if (a.actor !== 'BUYER') throw new Error('REFUND_POLICY_ACTOR_MISMATCH');
      break;
    case 'ORDINARY_DISPUTE':
      if (a.actor !== 'ADMIN') throw new Error('REFUND_POLICY_ACTOR_MISMATCH');
      break;
    case 'BRAND_CANCELLATION':
      if (a.actor !== 'BRAND' || !c.brandId || a.sellerTermsVersion !== REASON_REFUND_POLICY_VERSION)
        throw new Error('REFUND_BRAND_TERMS_REQUIRES_REVIEW');
      feePayer = 'BRAND';
      break;
    case 'STATUTORY_REMEDY':
      if (a.actor !== 'ADMIN' || p + previous !== c.principalMinor)
        throw new Error('REFUND_STATUTORY_FULL_REMEDY_REQUIRES_REVIEW');
      feePayer = c.brandId && a.brandCancellationTermsVersion === REASON_REFUND_POLICY_VERSION ? 'BRAND' : 'ARU';
      break;
    case 'JUMP_NOT_APPLIED':
      if (a.actor !== 'SYSTEM' || a.terminalFailureProven !== true || a.jumpApplied !== false || c.kind !== 'JUMP' || p + previous !== c.principalMinor)
        throw new Error('REFUND_JUMP_FAILURE_NOT_PROVEN');
      feePayer = 'ARU';
      break;
    case 'CAPTURE_NOT_FULFILLED':
      if (!['SYSTEM','ADMIN'].includes(a.actor) || a.terminalFailureProven !== true ||
          c.kind !== 'UNAPPLIED_CAPTURE' || p + previous !== c.principalMinor)
        throw new Error('REFUND_CAPTURE_FAILURE_NOT_PROVEN');
      feePayer = 'ARU';
      break;
    default: throw new Error('REFUND_POLICY_UNKNOWN_CAUSE');
  }
  // A current partial eligible amount gets a cumulative share only if that cause
  // warrants it. A mandatory later full remedy may repay the previously excluded share.
  const cumulativeEntitled = (c.feeMinor * (previous + p)) / c.principalMinor;
  const currentFee = feePayer === 'NONE' ? 0n :
    (a.cause === 'STATUTORY_REMEDY' || a.cause === 'JUMP_NOT_APPLIED' || a.cause === 'CAPTURE_NOT_FULFILLED')
      ? c.feeMinor - feePreviously
      : (cumulativeEntitled - (c.feeMinor * previous) / c.principalMinor);
  const remainingFee = c.feeMinor - feePreviously;
  const fee = currentFee > remainingFee ? remainingFee : currentFee;
  if (p + fee <= 0n) throw new Error('REFUND_POLICY_NO_REMAINING_ENTITLEMENT');
  return {
    version: REASON_REFUND_POLICY_VERSION, cause: a.cause,
    originalBuyerTermsVersion: input.originalBuyerTermsVersion,
    principalMinor: p, processingFeeMinor: fee,
    processingFeePayer: fee === 0n ? 'NONE' as const : feePayer,
    totalRefundMinor: p + fee, evidenceId: a.evidenceId,
  };
}

/** Read-only presentation for a validated cancellation quote. Currency is NGN;
 * do not use this preview as an execution authority or an estimated fee.
 */
export function presentReasonRefundPreview(input: Parameters<typeof reasonRefundTerms>[0] & {
  currency: 'NGN';
  quoteRevision: number;
  currentBrandAvailableMinor?: bigint;
}) {
  const terms = reasonRefundTerms(input);
  const amount = (value: bigint): string => {
    const magnitude = value < 0n ? -value : value;
    return `${value < 0n ? '-' : ''}${magnitude / 100n}.${String(magnitude % 100n).padStart(2,'0')}`;
  };
  const current = input.currentBrandAvailableMinor;
  const showBrandImpact = terms.processingFeePayer === 'BRAND' || terms.cause === 'BRAND_CANCELLATION';
  const brandImpact = showBrandImpact && current !== undefined
    ? { currentAvailable:amount(current), projectedAvailable:amount(current-terms.processingFeeMinor),
        currentDebt:amount(current < 0n ? -current : 0n),
        projectedDebt:amount(current < terms.processingFeeMinor ? terms.processingFeeMinor-current : 0n) }
    : undefined;
  if (showBrandImpact && !brandImpact) throw new Error('REFUND_POLICY_BRAND_POSITION_REQUIRED');
  return {
    version:terms.version, cause:terms.cause, currency:input.currency,
    quoteRevision:input.quoteRevision, verificationStatus:'VERIFIED' as const,
    principalAmount:amount(terms.principalMinor),
    processingFeeReimbursement:amount(terms.processingFeeMinor),
    processingFeePayer:terms.processingFeePayer, totalRefundAmount:amount(terms.totalRefundMinor),
    brandImpact, actionable:false as const,
    policyNotice:terms.processingFeePayer === 'BRAND'
      ? 'The brand funds the allocated processing fee. Insufficient available earnings create a balance owed to ARU.'
      : terms.processingFeePayer === 'ARU'
        ? 'ARU funds the processing fee reimbursement.'
        : 'The processing fee is excluded from this remedy unless a mandatory consumer right requires otherwise.',
  };
}

/**
 * Reasoned pre-Active principal eligibility. The 10% charges are ceilings, not
 * automatic entitlements. Only a specifically documented lawful voluntary
 * cancellation can deduct them; tax is never an automatic cancellation penalty.
 */
export function preActiveReasonedPrincipal(input:{
  authority:RefundAuthority;
  originalBuyerTermsVersion:string;
  garmentMinor:bigint;
  deliveryMinor:bigint;
  taxMinor:bigint;
  jumpMinor:bigint;
  capturedPrincipalMinor:bigint;
  lawfulVoluntaryCharges?:{evidenceId:string;fairGarmentMaximumMinor:bigint;fairJumpMaximumMinor:bigint};
}) {
  const {authority,garmentMinor,deliveryMinor,taxMinor,jumpMinor,capturedPrincipalMinor}=input;
  if([garmentMinor,deliveryMinor,taxMinor,jumpMinor].some(n=>n<0n) ||
     capturedPrincipalMinor<=0n || garmentMinor+deliveryMinor+taxMinor+jumpMinor!==capturedPrincipalMinor)
    throw new Error('REFUND_POLICY_PRINCIPAL_SNAPSHOT_INVALID');
  if(authority.cause!=='SHOPPER_VOLUNTARY') return {
    principalMinor:capturedPrincipalMinor,garmentChargeMinor:0n,jumpChargeMinor:0n,taxChargeMinor:0n,
  };
  const lawful=input.lawfulVoluntaryCharges;
  if(input.originalBuyerTermsVersion!==REASON_REFUND_POLICY_VERSION || !lawful?.evidenceId ||
     lawful.fairGarmentMaximumMinor<0n || lawful.fairJumpMaximumMinor<0n)
    throw new Error('REFUND_POLICY_LAWFUL_VOLUNTARY_CHARGE_REQUIRES_REVIEW');
  const min=(a:bigint,b:bigint)=>a<b?a:b;
  const garmentChargeMinor=min((garmentMinor+5n)/10n,lawful.fairGarmentMaximumMinor);
  const jumpChargeMinor=min((jumpMinor+5n)/10n,lawful.fairJumpMaximumMinor);
  return {principalMinor:capturedPrincipalMinor-garmentChargeMinor-jumpChargeMinor,garmentChargeMinor,jumpChargeMinor,taxChargeMinor:0n};
}
