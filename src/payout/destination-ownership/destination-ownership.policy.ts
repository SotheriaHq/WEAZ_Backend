import { compareIdentityNames } from 'src/brand-verification/identity-names';

export const DESTINATION_OWNERSHIP_POLICY_VERSION = 'pay-p03-2026-12-06';

export type OwnershipStatus =
  | 'UNVERIFIED'
  | 'PENDING'
  | 'VERIFIED'
  | 'FAILED'
  | 'REVIEW_REQUIRED'
  | 'EXPIRED'
  | 'SUPERSEDED';

export type OwnershipSubjectKind = 'PERSON' | 'LEGAL_ENTITY' | 'UNDETERMINED';

export type NextAction =
  | 'NONE'
  | 'CONFIRM_ACCOUNT'
  | 'COMPLETE_IDENTITY'
  | 'AWAIT_REVIEW'
  | 'CHANGE_ACCOUNT'
  | 'CONTACT_SUPPORT';

export type OwnershipOutcome = {
  status: OwnershipStatus;
  subjectKind: OwnershipSubjectKind;
  reasonCode: string;
  provenance: 'NONE' | 'PERSONAL_IDENTITY_BANK_LINKAGE' | 'ADMIN_REVIEW';
};

export type PersonalEvidence = {
  synthetic: boolean;
  resolvedHolderName: string | null;
  identity: {
    subject: string;
    personalIdentity: 'VERIFIED';
    expiresAt: Date;
  } | null;
  legalNames: { firstName: string; lastName: string; middleName?: string } | null;
  bankLinkage: 'MATCH' | 'MISMATCH' | 'UNAVAILABLE';
};

const outcome = (
  status: OwnershipStatus,
  reasonCode: string,
  subjectKind: OwnershipSubjectKind,
  provenance: OwnershipOutcome['provenance'] = 'NONE',
): OwnershipOutcome => ({ status, reasonCode, subjectKind, provenance });

export function splitHolderName(holder: string): {
  firstName: string;
  lastName: string;
  middleName?: string;
} | null {
  const tokens = holder
    .normalize('NFC')
    .trim()
    .replace(/[,.]/gu, ' ')
    .split(/\s+/u)
    .filter(Boolean);
  if (tokens.length < 2) return null;
  return {
    firstName: tokens[1],
    lastName: tokens[0],
    middleName: tokens.slice(2).join(' ') || undefined,
  };
}

export function compareHolderToLegalName(
  holder: string,
  legal: { firstName: string; lastName: string; middleName?: string },
): 'VERIFIED' | 'FAILED' | 'REVIEW' {
  const tokens = holder
    .normalize('NFC')
    .trim()
    .replace(/[,.]/gu, ' ')
    .split(/\s+/u)
    .filter(Boolean);
  if (tokens.length < 2) return 'REVIEW';
  const surnameFirst = {
    lastName: tokens[0],
    firstName: tokens[1],
    middleName: tokens.slice(2).join(' ') || undefined,
  };
  const givenFirst = {
    firstName: tokens[0],
    lastName: tokens[tokens.length - 1],
    middleName: tokens.slice(1, -1).join(' ') || undefined,
  };
  const results = [surnameFirst, givenFirst].map(
    (candidate) => compareIdentityNames(candidate, legal).state,
  );
  if (results.includes('VERIFIED')) return 'VERIFIED';
  if (results.every((state) => state === 'FAILED')) return 'FAILED';
  return 'REVIEW';
}

export function evaluatePersonalDestination(
  evidence: PersonalEvidence,
  now: Date,
): OwnershipOutcome {
  const kind: OwnershipSubjectKind = 'PERSON';
  if (evidence.synthetic)
    return outcome('UNVERIFIED', 'SYNTHETIC_RESOLUTION_NOT_AUTHORITATIVE', kind);
  const holder = evidence.resolvedHolderName?.trim();
  if (!holder) return outcome('UNVERIFIED', 'RESOLUTION_UNAVAILABLE', kind);
  if (!evidence.identity || evidence.identity.expiresAt <= now)
    return outcome('UNVERIFIED', 'IDENTITY_EVIDENCE_UNAVAILABLE', kind);
  if (!evidence.legalNames)
    return outcome('REVIEW_REQUIRED', 'LEGAL_NAME_UNAVAILABLE', kind);
  const names = compareHolderToLegalName(holder, evidence.legalNames);
  if (names === 'FAILED') return outcome('FAILED', 'HOLDER_NAME_MISMATCH', kind);
  if (evidence.bankLinkage === 'MISMATCH')
    return outcome('FAILED', 'BANK_LINKAGE_MISMATCH', kind);
  if (evidence.bankLinkage === 'MATCH' && names === 'VERIFIED')
    return outcome(
      'VERIFIED',
      'PERSONAL_BANK_LINKAGE_VERIFIED',
      kind,
      'PERSONAL_IDENTITY_BANK_LINKAGE',
    );
  return outcome(
    'REVIEW_REQUIRED',
    names === 'REVIEW' ? 'HOLDER_NAME_AMBIGUOUS' : 'BANK_LINKAGE_UNAVAILABLE',
    kind,
  );
}

const LEGAL_SUFFIXES = new Map<string, string>([
  ['limited', 'ltd'],
  ['ltd', 'ltd'],
  ['plc', 'plc'],
  ['llp', 'llp'],
  ['enterprise', 'enterprises'],
  ['enterprises', 'enterprises'],
  ['nig', 'nigeria'],
  ['nigeria', 'nigeria'],
]);

export function normalizeCorporateName(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/&/gu, ' and ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/u)
    .filter(Boolean)
    .map((token) => LEGAL_SUFFIXES.get(token) ?? token)
    .join(' ');
}

export function compareCorporateHolder(
  holder: string,
  reviewedLegalName: string,
): 'MATCH' | 'DISCREPANCY' | 'UNAVAILABLE' {
  const a = normalizeCorporateName(holder);
  const b = normalizeCorporateName(reviewedLegalName);
  if (!a || !b) return 'UNAVAILABLE';
  return a === b ? 'MATCH' : 'DISCREPANCY';
}

export type CorporateEvidence = {
  synthetic: boolean;
  resolvedHolderName: string | null;
  legalEntityType: string | null;
  reviewedLegalName: string | null;
};

export function evaluateCorporateDestination(evidence: CorporateEvidence): OwnershipOutcome {
  const kind: OwnershipSubjectKind = 'LEGAL_ENTITY';
  if (evidence.synthetic)
    return outcome('UNVERIFIED', 'SYNTHETIC_RESOLUTION_NOT_AUTHORITATIVE', kind);
  const holder = evidence.resolvedHolderName?.trim();
  if (!holder) return outcome('UNVERIFIED', 'RESOLUTION_UNAVAILABLE', kind);
  if (evidence.legalEntityType === 'PARTNERSHIP')
    return outcome('REVIEW_REQUIRED', 'PARTNERSHIP_MANDATE_REVIEW', kind);
  if (!evidence.reviewedLegalName)
    return outcome('REVIEW_REQUIRED', 'CORPORATE_LEGAL_NAME_UNREVIEWED', kind);
  return compareCorporateHolder(holder, evidence.reviewedLegalName) === 'MATCH'
    ? outcome('REVIEW_REQUIRED', 'CORPORATE_DECISION_REQUIRED', kind)
    : outcome('REVIEW_REQUIRED', 'CORPORATE_NAME_DISCREPANCY', kind);
}

export function destinationSubjectKind(
  legalEntityType: string | null | undefined,
): OwnershipSubjectKind {
  switch (legalEntityType) {
    case 'LIMITED_COMPANY':
    case 'PARTNERSHIP':
      return 'LEGAL_ENTITY';
    case 'SOLE_PROPRIETORSHIP':
    case null:
    case undefined:
      return 'PERSON';
    default:
      return 'UNDETERMINED';
  }
}

export function effectiveOwnershipStatus(
  row: { status: OwnershipStatus; expiresAt: Date | null } | null,
  now: Date,
): OwnershipStatus | 'UNKNOWN' {
  if (!row) return 'UNKNOWN';
  if (row.status === 'VERIFIED' && row.expiresAt && row.expiresAt <= now) return 'EXPIRED';
  return row.status;
}

export function ownershipNextAction(
  status: OwnershipStatus | 'UNKNOWN',
  reasonCode: string | null,
): NextAction {
  switch (status) {
    case 'VERIFIED':
      return 'NONE';
    case 'REVIEW_REQUIRED':
    case 'PENDING':
      return 'AWAIT_REVIEW';
    case 'FAILED':
      return 'CHANGE_ACCOUNT';
    case 'EXPIRED':
      return 'COMPLETE_IDENTITY';
    case 'UNVERIFIED':
      return reasonCode === 'IDENTITY_EVIDENCE_UNAVAILABLE'
        ? 'COMPLETE_IDENTITY'
        : 'CONTACT_SUPPORT';
    case 'SUPERSEDED':
      return 'CONFIRM_ACCOUNT';
    default:
      return 'NONE';
  }
}

export type PayoutEligibility = {
  status: 'ELIGIBLE' | 'BLOCKED' | 'NOT_ENFORCED';
  reasonCode: string | null;
};

export function decidePayoutEligibility(input: {
  enforced: boolean;
  accountRevision: number | null;
  ownership: {
    destinationRevision: number;
    status: OwnershipStatus;
    expiresAt: Date | null;
  } | null;
  now: Date;
}): PayoutEligibility {
  if (!input.enforced) return { status: 'NOT_ENFORCED', reasonCode: null };
  if (input.accountRevision == null)
    return { status: 'BLOCKED', reasonCode: 'PAYOUT_ACCOUNT_MISSING' };
  if (!input.ownership)
    return { status: 'BLOCKED', reasonCode: 'DESTINATION_OWNERSHIP_UNKNOWN' };
  if (input.ownership.destinationRevision !== input.accountRevision)
    return { status: 'BLOCKED', reasonCode: 'DESTINATION_OWNERSHIP_STALE' };
  const status = effectiveOwnershipStatus(input.ownership, input.now);
  return status === 'VERIFIED'
    ? { status: 'ELIGIBLE', reasonCode: null }
    : { status: 'BLOCKED', reasonCode: `DESTINATION_OWNERSHIP_${status}` };
}

export function destinationOwnershipEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PAYOUT_DESTINATION_OWNERSHIP_ENFORCED === 'true';
}
