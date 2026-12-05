import {
  compareCorporateHolder,
  compareHolderToLegalName,
  decidePayoutEligibility,
  destinationOwnershipEnforced,
  destinationSubjectKind,
  effectiveOwnershipStatus,
  evaluateCorporateDestination,
  evaluatePersonalDestination,
  normalizeCorporateName,
  ownershipNextAction,
  PersonalEvidence,
} from './destination-ownership.policy';

const NOW = new Date('2026-12-06T12:00:00.000Z');
const LATER = new Date('2027-01-06T12:00:00.000Z');
const legal = { firstName: 'Ada', lastName: 'Okafor' };

const personal = (overrides: Partial<PersonalEvidence> = {}): PersonalEvidence => ({
  synthetic: false,
  resolvedHolderName: 'OKAFOR ADA',
  identity: { subject: 'user-1', personalIdentity: 'VERIFIED', expiresAt: LATER },
  legalNames: legal,
  bankLinkage: 'MATCH',
  ...overrides,
});

describe('personal destination policy', () => {
  it.each([
    ['verified identity, matching holder and bank linkage', {}, 'VERIFIED', 'PERSONAL_BANK_LINKAGE_VERIFIED'],
    ['the development test bank', { synthetic: true }, 'UNVERIFIED', 'SYNTHETIC_RESOLUTION_NOT_AUTHORITATIVE'],
    ['no resolved holder', { resolvedHolderName: null }, 'UNVERIFIED', 'RESOLUTION_UNAVAILABLE'],
    ['a blank resolved holder', { resolvedHolderName: '   ' }, 'UNVERIFIED', 'RESOLUTION_UNAVAILABLE'],
    ['no identity result (identity execution off)', { identity: null }, 'UNVERIFIED', 'IDENTITY_EVIDENCE_UNAVAILABLE'],
    [
      'an expired identity result',
      { identity: { subject: 'user-1', personalIdentity: 'VERIFIED' as const, expiresAt: NOW } },
      'UNVERIFIED',
      'IDENTITY_EVIDENCE_UNAVAILABLE',
    ],
    ['no reviewed legal names', { legalNames: null }, 'REVIEW_REQUIRED', 'LEGAL_NAME_UNAVAILABLE'],
    ['a different holder', { resolvedHolderName: 'BELLO MUSA' }, 'FAILED', 'HOLDER_NAME_MISMATCH'],
    ['a provider linkage mismatch', { bankLinkage: 'MISMATCH' as const }, 'FAILED', 'BANK_LINKAGE_MISMATCH'],
    ['an ambiguous holder', { resolvedHolderName: 'OKAFOR ADA-CHI' }, 'REVIEW_REQUIRED', 'HOLDER_NAME_AMBIGUOUS'],
    ['a single-token holder', { resolvedHolderName: 'OKAFOR' }, 'REVIEW_REQUIRED', 'HOLDER_NAME_AMBIGUOUS'],
    [
      'a matching holder without bank linkage (the SIT default)',
      { bankLinkage: 'UNAVAILABLE' as const },
      'REVIEW_REQUIRED',
      'BANK_LINKAGE_UNAVAILABLE',
    ],
  ])('%s', (_label, overrides, status, reasonCode) => {
    const result = evaluatePersonalDestination(personal(overrides), NOW);
    expect(result).toMatchObject({ status, reasonCode, subjectKind: 'PERSON' });
    expect(result.provenance).toBe(status === 'VERIFIED' ? 'PERSONAL_IDENTITY_BANK_LINKAGE' : 'NONE');
  });

  it('never verifies on a resolved name alone, however well it matches', () => {
    for (const bankLinkage of ['UNAVAILABLE', 'MISMATCH'] as const)
      expect(evaluatePersonalDestination(personal({ bankLinkage }), NOW).status).not.toBe('VERIFIED');
  });

  it('a name mismatch fails before linkage is considered', () => {
    expect(
      evaluatePersonalDestination(personal({ resolvedHolderName: 'BELLO MUSA', bankLinkage: 'MATCH' }), NOW),
    ).toMatchObject({ status: 'FAILED', reasonCode: 'HOLDER_NAME_MISMATCH' });
  });
});

describe('holder name comparison', () => {
  it.each([
    ['OKAFOR ADA', 'VERIFIED'],
    ['ADA OKAFOR', 'VERIFIED'],
    ['Okafor, Ada', 'VERIFIED'],
    ['  okafor   ada  ', 'VERIFIED'],
    ['BELLO MUSA', 'FAILED'],
    ['OKAFOR ADA-CHI', 'REVIEW'],
    ['OKAFOR', 'REVIEW'],
    ['', 'REVIEW'],
  ])('%j against Ada Okafor gives %s', (holder, expected) => {
    expect(compareHolderToLegalName(holder, legal)).toBe(expected);
  });
});

describe('corporate destination policy', () => {
  const corporate = {
    synthetic: false,
    resolvedHolderName: 'ADA FABRICS LIMITED',
    legalEntityType: 'LIMITED_COMPANY',
    reviewedLegalName: 'Ada Fabrics Ltd.',
  };

  it.each([
    ['a matching reviewed legal name still needs a decision', {}, 'REVIEW_REQUIRED', 'CORPORATE_DECISION_REQUIRED'],
    ['a different company', { resolvedHolderName: 'BELLO TEXTILES LTD' }, 'REVIEW_REQUIRED', 'CORPORATE_NAME_DISCREPANCY'],
    ['no reviewed legal name', { reviewedLegalName: null }, 'REVIEW_REQUIRED', 'CORPORATE_LEGAL_NAME_UNREVIEWED'],
    ['a partnership', { legalEntityType: 'PARTNERSHIP' }, 'REVIEW_REQUIRED', 'PARTNERSHIP_MANDATE_REVIEW'],
    ['the development test bank', { synthetic: true }, 'UNVERIFIED', 'SYNTHETIC_RESOLUTION_NOT_AUTHORITATIVE'],
    ['no resolved holder', { resolvedHolderName: null }, 'UNVERIFIED', 'RESOLUTION_UNAVAILABLE'],
  ])('%s', (_label, overrides, status, reasonCode) => {
    expect(evaluateCorporateDestination({ ...corporate, ...overrides })).toEqual({
      status,
      reasonCode,
      subjectKind: 'LEGAL_ENTITY',
      provenance: 'NONE',
    });
  });

  it('never verifies a company destination automatically', () => {
    const inputs = [corporate, { ...corporate, legalEntityType: 'PARTNERSHIP' }, { ...corporate, reviewedLegalName: null }];
    for (const input of inputs) expect(evaluateCorporateDestination(input).status).not.toBe('VERIFIED');
  });

  it.each([
    ['ADA FABRICS LIMITED', 'Ada Fabrics Ltd.', 'MATCH'],
    ['Ada & Sons Enterprise', 'ADA AND SONS ENTERPRISES', 'MATCH'],
    ['ADA FABRICS NIG LTD', 'Ada Fabrics Nigeria Limited', 'MATCH'],
    ['ADA FABRICS LTD', 'Ada Fabrics PLC', 'DISCREPANCY'],
    ['ADA FABRICS LTD', 'Ada Textiles Ltd', 'DISCREPANCY'],
    ['...', 'Ada Fabrics Ltd', 'UNAVAILABLE'],
  ])('%j vs %j is %s', (holder, reviewed, expected) => {
    expect(compareCorporateHolder(holder, reviewed)).toBe(expected);
  });

  it('keeps the legal suffix as a meaningful component', () => {
    expect(normalizeCorporateName('Ada Fabrics Limited')).toBe('ada fabrics ltd');
    expect(normalizeCorporateName('Ada Fabrics')).toBe('ada fabrics');
  });
});

describe('subject kind', () => {
  it.each([
    ['LIMITED_COMPANY', 'LEGAL_ENTITY'],
    ['PARTNERSHIP', 'LEGAL_ENTITY'],
    ['SOLE_PROPRIETORSHIP', 'PERSON'],
    [null, 'PERSON'],
    [undefined, 'PERSON'],
    ['BUSINESS_NAME', 'UNDETERMINED'],
    ['OTHER', 'UNDETERMINED'],
  ])('%s maps to %s', (type, kind) => {
    expect(destinationSubjectKind(type)).toBe(kind);
  });
});

describe('read-time status and next action', () => {
  it('projects an expired verification as EXPIRED without a background job', () => {
    expect(effectiveOwnershipStatus({ status: 'VERIFIED', expiresAt: NOW }, NOW)).toBe('EXPIRED');
    expect(effectiveOwnershipStatus({ status: 'VERIFIED', expiresAt: LATER }, NOW)).toBe('VERIFIED');
    expect(effectiveOwnershipStatus({ status: 'VERIFIED', expiresAt: null }, NOW)).toBe('VERIFIED');
    expect(effectiveOwnershipStatus({ status: 'FAILED', expiresAt: NOW }, NOW)).toBe('FAILED');
    expect(effectiveOwnershipStatus(null, NOW)).toBe('UNKNOWN');
  });

  it.each([
    ['VERIFIED', null, 'NONE'],
    ['REVIEW_REQUIRED', 'BANK_LINKAGE_UNAVAILABLE', 'AWAIT_REVIEW'],
    ['PENDING', 'EVALUATION_PENDING', 'AWAIT_REVIEW'],
    ['FAILED', 'HOLDER_NAME_MISMATCH', 'CHANGE_ACCOUNT'],
    ['EXPIRED', null, 'COMPLETE_IDENTITY'],
    ['UNVERIFIED', 'IDENTITY_EVIDENCE_UNAVAILABLE', 'COMPLETE_IDENTITY'],
    ['UNVERIFIED', 'SYNTHETIC_RESOLUTION_NOT_AUTHORITATIVE', 'CONTACT_SUPPORT'],
    ['SUPERSEDED', 'DESTINATION_CHANGED', 'CONFIRM_ACCOUNT'],
    ['UNKNOWN', null, 'NONE'],
  ] as const)('%s / %s asks for %s', (status, reason, action) => {
    expect(ownershipNextAction(status, reason)).toBe(action);
  });
});

describe('payout eligibility', () => {
  const verified = { destinationRevision: 3, status: 'VERIFIED' as const, expiresAt: LATER };
  const decide = (overrides: Partial<Parameters<typeof decidePayoutEligibility>[0]> = {}) =>
    decidePayoutEligibility({ enforced: true, accountRevision: 3, ownership: verified, now: NOW, ...overrides });

  it('never blocks while enforcement is off, whatever the evidence', () => {
    expect(decide({ enforced: false, ownership: null, accountRevision: null })).toEqual({
      status: 'NOT_ENFORCED',
      reasonCode: null,
    });
  });

  it('is eligible only for a current, unexpired verification on the same revision', () => {
    expect(decide()).toEqual({ status: 'ELIGIBLE', reasonCode: null });
  });

  it.each([
    ['no payout account', { accountRevision: null }, 'PAYOUT_ACCOUNT_MISSING'],
    ['no ownership row', { ownership: null }, 'DESTINATION_OWNERSHIP_UNKNOWN'],
    ['a verification for an older revision', { accountRevision: 4 }, 'DESTINATION_OWNERSHIP_STALE'],
    ['an expired verification', { ownership: { ...verified, expiresAt: NOW } }, 'DESTINATION_OWNERSHIP_EXPIRED'],
    ['a review in progress', { ownership: { ...verified, status: 'REVIEW_REQUIRED' as const } }, 'DESTINATION_OWNERSHIP_REVIEW_REQUIRED'],
    ['a failed check', { ownership: { ...verified, status: 'FAILED' as const } }, 'DESTINATION_OWNERSHIP_FAILED'],
    ['a superseded row', { ownership: { ...verified, status: 'SUPERSEDED' as const } }, 'DESTINATION_OWNERSHIP_SUPERSEDED'],
  ])('blocks %s', (_label, overrides, reasonCode) => {
    expect(decide(overrides)).toEqual({ status: 'BLOCKED', reasonCode });
  });

  it('reads enforcement only from an exact "true"', () => {
    expect(destinationOwnershipEnforced({})).toBe(false);
    expect(destinationOwnershipEnforced({ PAYOUT_DESTINATION_OWNERSHIP_ENFORCED: 'TRUE' })).toBe(false);
    expect(destinationOwnershipEnforced({ PAYOUT_DESTINATION_OWNERSHIP_ENFORCED: '1' })).toBe(false);
    expect(destinationOwnershipEnforced({ PAYOUT_DESTINATION_OWNERSHIP_ENFORCED: 'true' })).toBe(true);
  });
});
