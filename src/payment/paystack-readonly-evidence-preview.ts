import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { originatingPaystackSecret, paystackMerchant, sandboxActorAllowed } from 'src/common/utils/paystack-secret';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { classifyPaystackTransaction } from './paystack-evidence';
import { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, provePaystackCustomerFee } from './paystack-customer-fee';

function safeMinor(value: unknown, allowZero = false): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && (allowZero ? n >= 0 : n > 0) ? n : null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

type RecoveryAssessmentInput = {
  originalNetMinor: number;
  providerFeeProven: boolean;
  attemptStatus: string;
  holdReleased: boolean;
  disputeOrChargeback: boolean;
  refundRecords: number;
  recoveryStatus: string | null;
  checkout: {
    status: string;
    expiresAt: Date;
    originalNetMinor: number | null;
    lines: readonly { id: string; lineType: string; status: string; quantity: number; orderId: string | null; customOrderId: string | null }[];
    inventoryReservations: readonly { checkoutSessionLineId: string | null; status: string; expiresAt: Date; quantity: number }[];
  };
  now: Date;
};

export function assessSandboxLateCheckoutRecovery(input: RecoveryAssessmentInput) {
  const checkout = input.checkout;
  const reasons: string[] = [];
  if (!input.providerFeeProven) reasons.push('AUTHENTICATED_FEE_PROOF_INCOMPLETE');
  if (input.attemptStatus === 'PAID' || checkout.status === 'COMPLETED' ||
      checkout.lines.some((line) => line.orderId || line.customOrderId || line.status === 'COMMITTED') ||
      input.recoveryStatus === 'RECONCILED_PAID' || input.recoveryStatus === 'REFUNDED') {
    return { disposition: 'EXISTING_OUTCOME_REVIEW', reasons: [...reasons, 'ALREADY_FINALIZED_OR_REFUNDED'], actionPerformed: false } as const;
  }
  if (input.refundRecords > 0 || input.recoveryStatus) reasons.push('EXISTING_REFUND_OR_RECOVERY_RECORD');
  if (input.disputeOrChargeback) reasons.push('PROVIDER_DISPUTE_OR_CHARGEBACK');
  if (input.holdReleased) reasons.push('ORIGINAL_HOLD_RELEASED');
  if (input.attemptStatus !== 'PROCESSING' || !['PENDING_PAYMENT', 'PAYMENT_PROCESSING'].includes(checkout.status) ||
      checkout.expiresAt <= input.now) reasons.push('ORIGINAL_COMMITMENT_NOT_ACTIVE');
  if (checkout.originalNetMinor !== input.originalNetMinor) reasons.push('ORIGINAL_AMOUNT_NOT_MATCHED');
  if (!checkout.lines.length || checkout.lines.some((line) => line.status !== 'PENDING')) reasons.push('ORIGINAL_LINES_NOT_UNCHANGED');
  if (checkout.lines.some((line) => line.lineType !== 'STANDARD_ITEM')) reasons.push('CUSTOM_OR_MIXED_COMMITMENT_REQUIRES_REVIEW');
  const reservationByLine = new Map<string, number>();
  for (const reservation of checkout.inventoryReservations) {
    if (reservation.checkoutSessionLineId && reservation.status === 'RESERVED' && reservation.expiresAt > input.now) {
      const id = reservation.checkoutSessionLineId;
      reservationByLine.set(id, (reservationByLine.get(id) ?? 0) + reservation.quantity);
    }
  }
  if (checkout.lines.some((line) => line.lineType === 'STANDARD_ITEM' && reservationByLine.get(line.id) !== line.quantity)) {
    reasons.push('EXACT_ORIGINAL_RESERVATION_MISSING');
  }
  const disposition = !input.providerFeeProven ? 'VERIFY_CAPTURE_EVIDENCE'
    : (input.refundRecords > 0 || input.recoveryStatus || input.disputeOrChargeback) ? 'EXISTING_OUTCOME_REVIEW'
    : reasons.length ? 'REFUND_OR_NEW_COMMITMENT_REVIEW'
    : 'CHECK_EXISTING_RECONCILIATION';
  return { disposition, reasons, actionPerformed: false } as const;
}

const allowedStatuses = new Set(['success','failed','reversed','abandoned','pending','ongoing','processing','queued','send_pin','send_otp','send_phone','send_birthday','send_address','open_url','pay_offline']);
const allowedChannels = new Set(['card','bank','bank_transfer','ussd','qr','mobile_money','eft','apple_pay']);

export function sandboxProviderFeePreviewAvailable(
  attempt: { reference?: string; subjectType?: string; buyerId?: string | null; provider?: string; paystackEnvironment?: string | null; paystackMerchantId?: string | null; currency?: string; checkoutSessionId?: string | null; responseSnapshot?: unknown } | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!attempt || env.PAYSTACK_DEPLOYMENT?.trim().toLowerCase() !== 'sit' ||
      !/^TH-UC-[A-Za-z0-9-]{1,110}$/.test(attempt.reference ?? '')) return false;
  const review = record(record(attempt.responseSnapshot).providerEvidenceReview);
  if (attempt.subjectType !== 'UNIFIED_CHECKOUT' || attempt.provider !== 'PAYSTACK' ||
      attempt.paystackEnvironment !== 'test' || !sandboxActorAllowed(attempt.buyerId,env) ||
      attempt.currency !== 'NGN' || !attempt.checkoutSessionId ||
      review.outcome !== 'DISCREPANCY' || !Array.isArray(review.reasons) || !review.reasons.includes('OVERPAID')) return false;
  try { return attempt.paystackMerchantId === paystackMerchant(env); } catch { return false; }
}

export async function previewSandboxProviderFeeEvidence(
  db: Pick<PrismaService, 'paymentAttempt'>,
  reference: string,
  transport: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (env.PAYSTACK_DEPLOYMENT?.trim().toLowerCase() !== 'sit' ||
    !/^TH-UC-[A-Za-z0-9-]{1,110}$/.test(reference)) {
    throw new NotFoundException('Payment evidence preview unavailable');
  }
  let merchant: string;
  try { merchant = paystackMerchant(env); } catch {
    throw new ServiceUnavailableException('Sandbox provider configuration unavailable');
  }
  const attempt = await db.paymentAttempt.findUnique({ where: { reference }, select: {
    reference:true, subjectType:true, buyerId:true, provider:true, paystackEnvironment:true, paystackMerchantId:true,
    currency:true, amount:true, status:true, requestSnapshot:true, responseSnapshot:true, checkoutSessionId:true,
    holdReleasedAt:true,
    lateCaptureRecovery:{select:{status:true}},
    _count:{select:{captureRefunds:true,queueRefunds:true,standardOrderRefunds:true}},
    checkoutSession:{select:{
      status:true,expiresAt:true,currency:true,grandTotal:true,
      lines:{select:{id:true,lineType:true,status:true,quantity:true,orderId:true,customOrderId:true}},
      inventoryReservations:{select:{checkoutSessionLineId:true,status:true,expiresAt:true,quantity:true}},
    }},
  } });
  if (!attempt || attempt.reference !== reference || !attempt.checkoutSession ||
      !sandboxProviderFeePreviewAvailable(attempt,env)) {
    throw new NotFoundException('Payment evidence preview unavailable');
  }
  let payload: Record<string, unknown>;
  try {
    const secret = originatingPaystackSecret(merchant,'test',env);
    const response = await transport(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      method:'GET', redirect:'error', headers:{Authorization:`Bearer ${secret}`,Accept:'application/json'}, signal:AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error('Unavailable');
    payload = record(await response.json());
    if (payload.status !== true || !payload.data) throw new Error('Unavailable');
  } catch { throw new ServiceUnavailableException('Authenticated provider evidence unavailable; keep this payment under review.'); }
  const data = record(payload.data);
  if (data.reference !== reference || data.domain !== 'test' || data.currency !== 'NGN') {
    throw new ConflictException('Provider evidence identity does not match this sandbox payment.');
  }
  const request = record(attempt.requestSnapshot);
  const verdict = classifyPaystackTransaction(data,{reference,currency:attempt.currency,amount:attempt.amount,environment:'test',
    customerEmail: typeof request.email === 'string' ? request.email : null});
  const rawStatus = typeof data.status==='string' && allowedStatuses.has(data.status.toLowerCase()) ? data.status.toLowerCase() : null;
  const channel = typeof data.channel==='string' && allowedChannels.has(data.channel.toLowerCase()) ? data.channel.toLowerCase() : null;
  const transactionId = (typeof data.id==='string'||typeof data.id==='number') && /^\d{1,32}$/.test(String(data.id)) ? String(data.id) : null;
  const grossMinor = safeMinor(data.amount);
  const requestedMinor = safeMinor(data.requested_amount);
  const feesMinor = safeMinor(data.fees,true);
  const expectedMinor = Number(toExactMinorUnits(attempt.amount,'NGN'));
  const amountAndFeeArithmeticMatches = transactionId !== null && rawStatus==='success' && grossMinor!==null &&
    requestedMinor===expectedMinor && feesMinor!==null && grossMinor-feesMinor===expectedMinor;
  const response = record(attempt.responseSnapshot);
  const review = record(response.providerEvidenceReview);
  const proof = provePaystackCustomerFee({ policy: PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, currency: 'NGN', expectedNetMinor: expectedMinor, evidence: data });
  const isolatedOverpayment = verdict.outcome === 'DISCREPANCY' && verdict.reasons.length === 1 &&
    verdict.reasons[0] === 'OVERPAID' && Array.isArray(review.reasons) && review.reasons.length === 1 &&
    review.reasons[0] === 'OVERPAID' && review.requiresManualResolution !== true;
  const linkedTransaction = review.transactionId ?? response.providerVerificationTransactionId;
  const providerFeeProven = proof.outcome === 'PROVEN' && amountAndFeeArithmeticMatches &&
    isolatedOverpayment && (linkedTransaction == null || String(linkedTransaction) === transactionId);
  let checkoutNetMinor: number | null = null;
  try {
    if (attempt.checkoutSession.currency === attempt.currency) {
      checkoutNetMinor = Number(toExactMinorUnits(attempt.checkoutSession.grandTotal, attempt.currency));
    }
  } catch { checkoutNetMinor = null; }
  const now = new Date();
  const heldOrSuperseded = Boolean(attempt.holdReleasedAt || response.holdDeadlineReachedAt || response.supersededAt);
  const providerDispute = response.hasActivePaystackDispute === true || response.hasLostPaystackChargeback === true;
  const existingRefunds = (attempt._count?.captureRefunds ?? 0) + (attempt._count?.queueRefunds ?? 0) + (attempt._count?.standardOrderRefunds ?? 0);
  const lines = attempt.checkoutSession.lines ?? [];
  const reservations = attempt.checkoutSession.inventoryReservations ?? [];
  const canRequestReleasedFeeReview = providerFeeProven && !request.customerFeePolicy &&
    ['PROCESSING', 'EXPIRED', 'FAILED'].includes(attempt.status) &&
    Boolean(attempt.holdReleasedAt || response.holdDeadlineReachedAt) &&
    !providerDispute && !existingRefunds && !attempt.lateCaptureRecovery &&
    attempt.checkoutSession.status !== 'COMPLETED' && attempt.checkoutSession.expiresAt <= now &&
    checkoutNetMinor === expectedMinor && lines.length > 0 &&
    lines.every(line => line.lineType === 'STANDARD_ITEM' && !line.orderId && !line.customOrderId && line.status !== 'COMMITTED') &&
    reservations.every(reservation => reservation.status !== 'RESERVED' && reservation.status !== 'COMMITTED');
  const recoveryAssessment = assessSandboxLateCheckoutRecovery({
    originalNetMinor: expectedMinor,
    providerFeeProven,
    attemptStatus: attempt.status,
    holdReleased: heldOrSuperseded,
    disputeOrChargeback: providerDispute,
    refundRecords: existingRefunds,
    recoveryStatus: attempt.lateCaptureRecovery?.status ?? null,
    checkout: { ...attempt.checkoutSession, originalNetMinor: checkoutNetMinor, lines, inventoryReservations: reservations },
    now,
  });
  return {
    reference, existingStatus: attempt.status, currency:'NGN', expectedMinor,
    provider:{status:rawStatus,transactionId,channel,amountMinor:grossMinor,requestedMinor,feesMinor},
    evidenceOutcome:verdict.outcome, evidenceReasons:verdict.reasons,
    amountAndFeeArithmeticMatches, providerFeeProven, recoveryAssessment, canRequestReleasedFeeReview, checkoutStatus:attempt.checkoutSession.status, checkoutExpiresAt:attempt.checkoutSession.expiresAt.toISOString(),
    actionPerformed:false, recoveryHint:'Keep this payment under finance review. Do not pay again. This preview does not authorize capture, fulfillment or refund.',
  };
}
