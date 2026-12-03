import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';

/** Intake blocks and subscription lapses do not freeze earned funds; safety enforcement does. */
export async function assertBrandPayoutSafe(client: PrismaService | Prisma.TransactionClient, brandId: string) {
  const brand = await client.brand.findUnique({ where: { id: brandId }, select: { verificationStatus: true, owner: { select: { status: true } } } });
  if (!brand) throw new NotFoundException('Brand not found');
  if (brand.owner.status !== 'ACTIVE' || brand.verificationStatus !== 'APPROVED') throw new BadRequestException({ code: 'PAYOUT_SAFETY_HOLD', message: 'Payouts are paused while this brand is under an account or verification safety restriction. Contact WIEZ support.' });
}

export function hasActiveOrLostPaystackDispute(responseSnapshot: unknown): boolean {
  if (!responseSnapshot || typeof responseSnapshot !== 'object') {
    return false;
  }
  const snap = responseSnapshot as Record<string, unknown>;
  return snap.hasActivePaystackDispute === true || snap.hasLostPaystackChargeback === true;
}

export async function isPaymentReferencePaystackDisputed(
  client: { paymentAttempt?: Pick<Prisma.TransactionClient['paymentAttempt'], 'findUnique'> },
  paymentReference: string | null | undefined,
): Promise<boolean> {
  const ref = String(paymentReference ?? '').trim();
  if (!ref || typeof client.paymentAttempt?.findUnique !== 'function') {
    return false;
  }
  const attempt = await client.paymentAttempt.findUnique({
    where: { reference: ref },
    select: { responseSnapshot: true },
  });
  return Boolean(attempt && hasActiveOrLostPaystackDispute(attempt.responseSnapshot));
}

export async function assertNoPaystackDisputeForReference(
  client: { paymentAttempt?: Pick<Prisma.TransactionClient['paymentAttempt'], 'findUnique'> },
  paymentReference: string | null | undefined,
): Promise<void> {
  if (await isPaymentReferencePaystackDisputed(client, paymentReference)) {
    throw new ConflictException('ESCROW_RELEASE_BLOCKED_BY_PAYSTACK_DISPUTE');
  }
}
