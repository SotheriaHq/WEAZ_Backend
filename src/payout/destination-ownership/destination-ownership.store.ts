import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { readPersonalIdentityResult } from 'src/brand-verification/identity-result';
import { paystackMerchant } from 'src/common/utils/paystack-secret';
import {
  DESTINATION_OWNERSHIP_POLICY_VERSION,
  OwnershipOutcome,
  OwnershipStatus,
  PayoutEligibility,
  decidePayoutEligibility,
  destinationOwnershipEnforced,
  destinationSubjectKind,
  effectiveOwnershipStatus,
  evaluateCorporateDestination,
  evaluatePersonalDestination,
  ownershipNextAction,
} from './destination-ownership.policy';

type Tx = Prisma.TransactionClient;
type Reader = Pick<Tx, 'payoutDestinationOwnership' | 'storePaymentAccount'>;

/** Columns ordinary brand and admin-list responses may see. No bank values, no evidence. */
const SAFE_OWNERSHIP_SELECT = {
  id: true,
  destinationRevision: true,
  status: true,
  reasonCode: true,
  subjectKind: true,
  provenance: true,
  policyVersion: true,
  expiresAt: true,
  decidedAt: true,
  updatedAt: true,
} as const;

const lockBrand = (tx: Tx, brandId: string) =>
  tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id"=${brandId}::uuid FOR UPDATE`;

/**
 * Called inside the payout-account sync's fenced finalize transaction, with the brand locked.
 * A changed bank fingerprint opens a new destination revision: the old proof is superseded in
 * the same transaction (history is kept, never rewritten) and the candidate awaits evaluation.
 * Returns the revision the account row must carry.
 */
export async function openDestinationRevision(
  tx: Tx,
  input: {
    brandId: string;
    bankFingerprint: string;
    current: { destinationRevision: number; bankClaimFingerprint: string | null } | null;
    now: Date;
  },
): Promise<number> {
  const changed =
    !input.current || input.current.bankClaimFingerprint !== input.bankFingerprint;
  const revision = !input.current
    ? 1
    : changed
      ? input.current.destinationRevision + 1
      : input.current.destinationRevision;
  if (changed) {
    await tx.payoutDestinationOwnership.updateMany({
      where: {
        brandId: input.brandId,
        destinationRevision: { lt: revision },
        status: { not: 'SUPERSEDED' },
      },
      data: { status: 'SUPERSEDED', supersededAt: input.now, reasonCode: 'DESTINATION_CHANGED' },
    });
  }
  await tx.payoutDestinationOwnership.createMany({
    skipDuplicates: true,
    data: [
      {
        id: randomUUID(),
        brandId: input.brandId,
        destinationRevision: revision,
        bankFingerprint: input.bankFingerprint,
        paystackMerchantId: paystackMerchant(),
        paystackEnvironment: 'test',
        status: 'PENDING',
        reasonCode: 'EVALUATION_PENDING',
        policyVersion: DESTINATION_OWNERSHIP_POLICY_VERSION,
      },
    ],
  });
  return revision;
}

/**
 * Evaluates the current destination revision for the authorised subject. Provider and identity
 * reads happen before the write; the write is fenced by the revision it evaluated, so a late
 * evaluation can never overwrite a newer destination or a reviewer's decision.
 */
export async function evaluateDestinationOwnership(
  prisma: Pick<Prisma.TransactionClient, '$queryRaw'> & {
    $transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  },
  input: { brandId: string; actorId: string; synthetic: boolean; now?: Date },
): Promise<OwnershipOutcome | null> {
  const facts = await prisma.$transaction(async (tx) => {
    const account = await tx.storePaymentAccount.findUnique({
      where: { brandId: input.brandId },
      select: { destinationRevision: true, accountName: true, bankClaimFingerprint: true },
    });
    if (!account?.bankClaimFingerprint) return null;
    const [application] = await tx.$queryRaw<
      Array<{
        legalEntityType: string | null;
        ownerLegalFirstName: string | null;
        ownerLegalLastName: string | null;
      }>
    >`SELECT v."legalEntityType"::text AS "legalEntityType", v."ownerLegalFirstName", v."ownerLegalLastName"
      FROM "Brand" b JOIN "BrandVerificationAttempt" v ON v."brandId"=b."_id" AND v."attemptNumber"=b."verificationAttemptNumber"
      WHERE b."_id"=${input.brandId}::uuid`;
    const [binding] = await tx.$queryRaw<
      Array<{ id: string; applicationId: string; revision: string; policy: string; merchant: string; subject: string }>
    >`SELECT a.id, a."applicationId", a.revision, a.policy, c.merchant, c.subject
      FROM "BrandIdentityCheck" a JOIN "IdentityCustomer" c ON c.id=a."customerId"
      WHERE a."brandId"=${input.brandId}::uuid AND c.subject=${input.actorId}::uuid AND a.state='VERIFIED'
      ORDER BY a."verifiedAt" DESC LIMIT 1`;
    // The Phase 2 reader is the authority on identity. It returns null while identity
    // execution is off (SIT), for a different subject, purpose, policy, merchant or
    // consent version, and for withdrawn or expired evidence. Null leaves ownership unverified.
    const identity = binding
      ? await readPersonalIdentityResult(tx, input.actorId, {
          subject: binding.subject,
          brandId: input.brandId,
          applicationId: binding.applicationId,
          attemptId: binding.id,
          revision: binding.revision,
          merchant: binding.merchant,
          environment: 'test',
          policy: binding.policy,
          purpose: 'brand-kyc',
        })
      : null;
    return { account, application: application ?? null, identity, binding: binding ?? null };
  });
  if (!facts) return null;
  const now = input.now ?? new Date();
  const kind = destinationSubjectKind(facts.application?.legalEntityType ?? null);
  const evaluated: OwnershipOutcome =
    kind === 'PERSON'
      ? evaluatePersonalDestination(
          {
            synthetic: input.synthetic,
            resolvedHolderName: facts.account.accountName,
            identity: facts.identity,
            legalNames:
              facts.application?.ownerLegalFirstName && facts.application.ownerLegalLastName
                ? {
                    firstName: facts.application.ownerLegalFirstName,
                    lastName: facts.application.ownerLegalLastName,
                  }
                : null,
            // No approved provider capability links a verified person to an exact bank account yet.
            bankLinkage: 'UNAVAILABLE',
          },
          now,
        )
      : kind === 'LEGAL_ENTITY'
        ? evaluateCorporateDestination({
            synthetic: input.synthetic,
            resolvedHolderName: facts.account.accountName,
            legalEntityType: facts.application?.legalEntityType ?? null,
            reviewedLegalName: null,
          })
        : input.synthetic
          ? { status: 'UNVERIFIED', reasonCode: 'SYNTHETIC_RESOLUTION_NOT_AUTHORITATIVE', subjectKind: 'UNDETERMINED', provenance: 'NONE' }
          : { status: 'REVIEW_REQUIRED', reasonCode: 'TRADING_NAME_REVIEW', subjectKind: 'UNDETERMINED', provenance: 'NONE' };

  await prisma.$transaction(async (tx) => {
    await lockBrand(tx, input.brandId);
    const account = await tx.storePaymentAccount.findUnique({
      where: { brandId: input.brandId },
      select: { destinationRevision: true, bankClaimFingerprint: true },
    });
    // Fence: a destination changed while we evaluated, so this result describes an old account.
    if (
      !account ||
      account.destinationRevision !== facts.account.destinationRevision ||
      account.bankClaimFingerprint !== facts.account.bankClaimFingerprint
    )
      return;
    await tx.payoutDestinationOwnership.updateMany({
      where: {
        brandId: input.brandId,
        destinationRevision: account.destinationRevision,
        bankFingerprint: account.bankClaimFingerprint!,
        decidedAt: null,
        status: { not: 'SUPERSEDED' },
      },
      data: {
        status: evaluated.status,
        reasonCode: evaluated.reasonCode,
        subjectKind: evaluated.subjectKind,
        provenance: evaluated.provenance,
        subjectUserId: evaluated.subjectKind === 'PERSON' ? input.actorId : null,
        evidenceRef: evaluated.status === 'VERIFIED' ? facts.binding?.id ?? null : null,
        expiresAt: evaluated.status === 'VERIFIED' ? facts.identity?.expiresAt ?? null : null,
        policyVersion: DESTINATION_OWNERSHIP_POLICY_VERSION,
        evidenceVersion: { increment: 1 },
      },
    });
  });
  return evaluated;
}

export type DestinationState = {
  revision: number | null;
  ownership: {
    id: string;
    destinationRevision: number;
    status: OwnershipStatus;
    reasonCode: string | null;
    expiresAt: Date | null;
    updatedAt: Date;
  } | null;
  effectiveStatus: OwnershipStatus | 'UNKNOWN';
  eligibility: PayoutEligibility;
};

/** One indexed lookup on (brandId, destinationRevision). */
export async function readDestinationState(
  client: Reader,
  brandId: string,
  revision: number | null,
  now = new Date(),
): Promise<DestinationState> {
  const ownership =
    revision == null
      ? null
      : await client.payoutDestinationOwnership.findUnique({
          where: {
            brandId_destinationRevision: { brandId, destinationRevision: revision },
          },
          select: SAFE_OWNERSHIP_SELECT,
        });
  const typed = ownership
    ? { ...ownership, status: ownership.status as OwnershipStatus }
    : null;
  return {
    revision,
    ownership: typed,
    effectiveStatus: effectiveOwnershipStatus(typed, now),
    eligibility: decidePayoutEligibility({
      enforced: destinationOwnershipEnforced(),
      accountRevision: revision,
      ownership: typed,
      now,
    }),
  };
}

/** Brand-facing projection of the ownership state. Safe reason codes only. */
export function presentOwnership(state: DestinationState) {
  const reasonCode = state.ownership?.reasonCode ?? null;
  return {
    ownership: {
      status: state.effectiveStatus,
      reasonCode,
      nextAction: ownershipNextAction(state.effectiveStatus, reasonCode),
      updatedAt: state.ownership?.updatedAt?.toISOString() ?? null,
    },
    payoutEligibility: state.eligibility,
  };
}

/**
 * The shared destination-eligibility gate for every path that can authorise a new payout or
 * transfer. Must run inside the transaction that reserves or admits the payout, after the
 * brand lock, so a destination change cannot slip between the check and the write.
 */
export async function assertDestinationEligible(
  tx: Reader,
  brandId: string,
  expectedRevision: number | null,
  now = new Date(),
): Promise<{ revision: number; ownershipId: string | null }> {
  const account = await tx.storePaymentAccount.findUnique({
    where: { brandId },
    select: { destinationRevision: true },
  });
  if (!account)
    throw new BadRequestException({
      code: 'PAYOUT_ACCOUNT_MISSING',
      message: 'Add the bank account ARU should pay you into before requesting a payout.',
    });
  if (expectedRevision != null && expectedRevision !== account.destinationRevision)
    throw new ConflictException({
      code: 'PAYOUT_DESTINATION_CHANGED',
      message: 'Your payout account changed after this payout was requested. Request a new payout to authorise the new account.',
    });
  const state = await readDestinationState(tx, brandId, account.destinationRevision, now);
  if (state.eligibility.status === 'BLOCKED')
    throw new BadRequestException({
      code: 'PAYOUT_DESTINATION_NOT_VERIFIED',
      reason: state.eligibility.reasonCode,
      message: 'ARU has not confirmed that this payout account belongs to you yet. Open your payout settings to see what is needed.',
    });
  return { revision: account.destinationRevision, ownershipId: state.ownership?.id ?? null };
}

/** Assigns a review to a reviewer. Bound to the exact revision; stale assignments are refused. */
export async function assignDestinationReviewer(
  tx: Tx,
  input: { actorId: string; brandId: string; destinationRevision: number; reviewerId: string; ip?: string | null; userAgent?: string | null },
) {
  await lockBrand(tx, input.brandId);
  const row = await currentReviewable(tx, input.brandId, input.destinationRevision);
  await tx.payoutDestinationOwnership.update({
    where: { id: row.id },
    data: { assignedReviewerId: input.reviewerId },
  });
  await tx.adminAuditLog.create({
    data: {
      id: randomUUID(),
      actorUserId: input.actorId,
      action: 'ADMIN_PAYOUT_DESTINATION_ASSIGN',
      targetType: 'PayoutDestinationOwnership',
      targetId: row.id,
      previousState: { assignedReviewerId: row.assignedReviewerId },
      newState: { assignedReviewerId: input.reviewerId, destinationRevision: input.destinationRevision },
      ipAddress: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    },
  });
  return { id: row.id, destinationRevision: row.destinationRevision, assignedReviewerId: input.reviewerId };
}

async function currentReviewable(tx: Tx, brandId: string, destinationRevision: number, now = new Date()) {
  const account = await tx.storePaymentAccount.findUnique({
    where: { brandId },
    select: { destinationRevision: true },
  });
  if (!account) throw new NotFoundException('Payout account not found');
  if (account.destinationRevision !== destinationRevision)
    throw new ConflictException({
      code: 'STALE_DESTINATION_DECISION',
      message: 'The brand changed its payout account. Review the current account instead.',
    });
  const row = await tx.payoutDestinationOwnership.findUnique({
    where: { brandId_destinationRevision: { brandId, destinationRevision } },
  });
  if (!row || row.status === 'SUPERSEDED')
    throw new ConflictException({ code: 'STALE_DESTINATION_DECISION', message: 'This payout account is no longer current.' });
  const expiredApproval = row.status === 'VERIFIED' && row.expiresAt && row.expiresAt <= now;
  if (row.decidedAt && !expiredApproval)
    throw new ConflictException({ code: 'DESTINATION_ALREADY_DECIDED', message: 'A reviewer already decided this payout account.' });
  return row;
}

/**
 * An authorised reviewer's decision on one exact destination revision. The reviewer must be
 * the assigned reviewer when one is assigned, and can never be an owner of the brand.
 */
export async function decideDestinationOwnership(
  tx: Tx,
  input: {
    reviewerId: string;
    brandId: string;
    destinationRevision: number;
    decision: 'APPROVE' | 'REJECT';
    subjectKind: 'PERSON' | 'LEGAL_ENTITY';
    reason: string;
    reviewedLegalName?: string | null;
    ip?: string | null;
    userAgent?: string | null;
    now?: Date;
  },
) {
  const reason = input.reason.trim();
  if (reason.length < 10 || reason.length > 500)
    throw new BadRequestException('Give a decision reason between 10 and 500 characters.');
  const legalName = input.reviewedLegalName?.trim() || null;
  if (input.decision === 'APPROVE' && input.subjectKind === 'LEGAL_ENTITY' && !legalName)
    throw new BadRequestException('Record the reviewed legal name before approving a company account.');
  await lockBrand(tx, input.brandId);
  const brand = await tx.brand.findUnique({ where: { id: input.brandId }, select: { ownerId: true } });
  if (!brand) throw new NotFoundException('Brand not found');
  const membership = await tx.brandMember.findUnique({
    where: { brandId_userId: { brandId: input.brandId, userId: input.reviewerId } },
    select: { status: true },
  });
  if (brand.ownerId === input.reviewerId || membership)
    throw new ForbiddenException('Reviewers cannot decide payout accounts for a brand they belong to.');
  const now = input.now ?? new Date();
  const row = await currentReviewable(tx, input.brandId, input.destinationRevision, now);
  if (row.assignedReviewerId && row.assignedReviewerId !== input.reviewerId)
    throw new ForbiddenException('This payout account is assigned to another reviewer.');
  const status = input.decision === 'APPROVE' ? 'VERIFIED' : 'FAILED';
  const updated = await tx.payoutDestinationOwnership.update({
    where: { id: row.id },
    data: {
      status,
      reasonCode: input.decision === 'APPROVE' ? 'REVIEWER_APPROVED' : 'REVIEWER_REJECTED',
      provenance: input.decision === 'APPROVE' ? 'ADMIN_REVIEW' : row.provenance,
      subjectKind: input.subjectKind,
      reviewedLegalName: input.subjectKind === 'LEGAL_ENTITY' ? legalName : null,
      decidedById: input.reviewerId,
      decisionReason: reason,
      decidedAt: now,
      expiresAt: input.decision === 'APPROVE' ? new Date(now.getTime() + 24 * 60 * 60 * 1000) : null,
      assignedReviewerId: row.assignedReviewerId ?? input.reviewerId,
      policyVersion: DESTINATION_OWNERSHIP_POLICY_VERSION,
      evidenceVersion: { increment: 1 },
    },
    select: SAFE_OWNERSHIP_SELECT,
  });
  await tx.adminAuditLog.create({
    data: {
      id: randomUUID(),
      actorUserId: input.reviewerId,
      action: 'ADMIN_PAYOUT_DESTINATION_DECISION',
      targetType: 'PayoutDestinationOwnership',
      targetId: row.id,
      previousState: { status: row.status, reasonCode: row.reasonCode },
      newState: {
        status,
        destinationRevision: row.destinationRevision,
        subjectKind: input.subjectKind,
        policyVersion: DESTINATION_OWNERSHIP_POLICY_VERSION,
      },
      ipAddress: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    },
  });
  return updated;
}

/**
 * Bounded review queue: one ownership query and one brand-name query for the whole page,
 * regardless of page size (Prisma's select-relation batching). No bank values leave here.
 */
export async function listDestinationReviews(
  client: Pick<Tx, 'payoutDestinationOwnership'>,
  input: { cursor?: string | null; take?: number; status?: 'REVIEW_REQUIRED' | 'PENDING' },
) {
  const take = Math.min(Math.max(Math.trunc(input.take ?? 25), 1), 50);
  const now = new Date();
  const rows = await client.payoutDestinationOwnership.findMany({
    where: input.status === 'PENDING'
      ? { status: 'PENDING' }
      : { OR: [{ status: 'REVIEW_REQUIRED' }, { status: 'VERIFIED', expiresAt: { lte: now } }] },
    orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
    take: take + 1,
    ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
    select: {
      ...SAFE_OWNERSHIP_SELECT,
      brandId: true,
      assignedReviewerId: true,
      brand: { select: { name: true } },
    },
  });
  const items = rows.slice(0, take).map(({ brand, ...row }) => ({ ...row, status: effectiveOwnershipStatus(row, now), brandName: brand.name }));
  return { items, nextCursor: rows.length > take ? items[items.length - 1].id : null };
}
