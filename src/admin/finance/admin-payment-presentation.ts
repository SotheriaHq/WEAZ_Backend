import { buyerRefundFeeDisclosure } from 'src/payment/paystack-customer-fee';

type LinkRow = { status: string; orderId: string | null; customOrderId: string | null };
type AttemptLinks = { orderIds?: string[] | null; customOrderId?: string | null; checkoutSession?: { status: string; lines: LinkRow[] } | null };

export const adminPaymentCheckoutLinkSelect = {
  status: true,
  lines: { where: { status: 'COMMITTED' as const }, select: { status: true, orderId: true, customOrderId: true } },
} as const;

export function linkedAdminPaymentOrders(attempt: AttemptLinks) {
  const lines = ['PAID', 'COMPLETED'].includes(attempt.checkoutSession?.status ?? '')
    ? (attempt.checkoutSession?.lines ?? []).filter(line => line.status === 'COMMITTED') : [];
  return {
    orderIds: Array.from(new Set([...(attempt.orderIds ?? []), ...lines.flatMap(line => line.orderId ? [line.orderId] : [])])),
    customOrderIds: Array.from(new Set([...(attempt.customOrderId ? [attempt.customOrderId] : []), ...lines.flatMap(line => line.customOrderId ? [line.customOrderId] : [])])),
  };
}

export function confirmedPaymentFigures(attempt: Parameters<typeof buyerRefundFeeDisclosure>[0]) {
  if (!attempt) return {};
  const fee = buyerRefundFeeDisclosure(attempt, true);
  if (!fee) return {};
  const netMinor = Math.round(Number(attempt.amount) * 100);
  return { processingFee: fee.feeMinor / 100, totalCharged: (netMinor + fee.feeMinor) / 100 };
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const fields = {
  request: ['customerFeePolicy','customerFeeAcceptedAt','customerFeeLegacyReconciled','paymentMethod','channel','saveCard','expectedTotalMinor','expectedCurrency'],
  response: ['gatewayInitializationStatus','gatewayInitializationQueuedAt','providerVerificationGateway','providerVerificationStatus','providerVerificationReference','providerVerificationTransactionId','providerVerificationAmount','providerVerificationCurrency','providerVerificationChannel','providerVerificationPaidAt','providerVerificationFeesMinor','providerVerificationRequestedMinor','providerVerificationObservedFeeMinor','providerVerificationVerifiedAt','awaitingProviderConfirmation','recoveryAction','providerWebhookAmount','providerWebhookCurrency','providerWebhookFeesMinor'],
  next: ['type','status','channel','expiresAt'],
  bank: ['bankName','expiresAt','currency'],
  event: ['reference','status','rawStatus','previousStatus','nextStatus','amount','amountMinor','expectedMinor','currency','providerTransactionId','reason','reasonCode','source','channel','outcome'],
  fee: ['outcome','orderNetMinor','grossMinor','feeMinor','reason'],
  review: ['outcome','transactionId','requiresManualResolution','reasons'],
} as const;

function pick(value: unknown, keys: readonly string[]) {
  const data = object(value);
  const result: Record<string, string | number | boolean | string[]> = {};
  for (const key of keys) {
    const field = data[key];
    if (typeof field === 'boolean' || (typeof field === 'number' && Number.isFinite(field))) result[key] = field;
    else if (typeof field === 'string' && field.length <= 180 && !/https?:\/\//i.test(field)) result[key] = field;
    else if (key === 'reasons' && Array.isArray(field)) result[key] = field.filter((entry): entry is string => typeof entry === 'string' && /^[A-Z0-9_]{1,80}$/.test(entry)).slice(0, 12);
  }
  return result;
}

export function safeAdminPaymentSnapshot(value: unknown, kind: 'request' | 'response' | 'next' | 'bank' | 'event') {
  const result: Record<string, unknown> = pick(value, fields[kind]);
  if (kind === 'response') {
    const data = object(value);
    for (const [key, allowed] of [['providerCustomerFeeBreakdown', fields.fee], ['providerEvidenceReview', fields.review]] as const) {
      const subset = pick(data[key], allowed);
      if (Object.keys(subset).length) result[key] = subset;
    }
  }
  if (kind === 'request') {
    const estimate = pick(object(value).customerFeeEstimate, fields.fee);
    if (Object.keys(estimate).length) result.customerFeeEstimate = estimate;
  }
  return Object.keys(result).length ? result : null;
}
