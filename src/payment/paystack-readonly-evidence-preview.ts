import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { originatingPaystackSecret, paystackMerchant, sandboxActorAllowed } from 'src/common/utils/paystack-secret';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { classifyPaystackTransaction } from './paystack-evidence';

function safeMinor(value: unknown, allowZero = false): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && (allowZero ? n >= 0 : n > 0) ? n : null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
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
    checkoutSession:{select:{status:true,expiresAt:true}},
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
  return {
    reference, existingStatus: attempt.status, currency:'NGN', expectedMinor,
    provider:{status:rawStatus,transactionId,channel,amountMinor:grossMinor,requestedMinor,feesMinor},
    evidenceOutcome:verdict.outcome, evidenceReasons:verdict.reasons,
    amountAndFeeArithmeticMatches, checkoutStatus:attempt.checkoutSession.status, checkoutExpiresAt:attempt.checkoutSession.expiresAt.toISOString(),
    actionPerformed:false, recoveryHint:'Keep this payment under finance review. Do not pay again. This preview does not authorize capture, fulfillment or refund.',
  };
}
