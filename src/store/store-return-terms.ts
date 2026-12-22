import { BadRequestException } from '@nestjs/common';

type StoreReturnPolicy = {
  returnsAccepted?: boolean | null;
  returnWindow?: string | null;
  returnConditions?: string[] | null;
  refundMethod?: string | null;
  shippingRules?: unknown;
};
const allowedConditions = new Set(['unworn', 'original-packaging', 'receipt', 'undamaged']);
const allowedRefundMethods = new Set(['original', 'store-credit', 'exchange']);
const cancellationWindows = new Set(['none', '1h', '6h', '24h']);

export function resolveStoreReturnTerms(policy: StoreReturnPolicy | null | undefined, itemReturnsEligible?: boolean | null) {
  const storeReturnsAccepted = typeof policy?.returnsAccepted === 'boolean' ? policy.returnsAccepted : null;
  const itemEligible = itemReturnsEligible !== false;
  const window = policy?.returnWindow === '7' || policy?.returnWindow === '14' ? Number(policy.returnWindow) : null;
  const shippingRules = policy?.shippingRules && typeof policy.shippingRules === 'object' && !Array.isArray(policy.shippingRules)
    ? policy.shippingRules as Record<string, unknown> : {};
  const orderSettings = shippingRules.orderSettings && typeof shippingRules.orderSettings === 'object' && !Array.isArray(shippingRules.orderSettings)
    ? shippingRules.orderSettings as Record<string, unknown> : {};
  const cancellation = typeof orderSettings.orderCancellationWindow === 'string' && cancellationWindows.has(orderSettings.orderCancellationWindow)
    ? orderSettings.orderCancellationWindow : null;
  return {
    storeReturnsAccepted,
    itemReturnsEligible: itemEligible,
    returnsEligible: itemEligible && storeReturnsAccepted !== false,
    returnWindowDays: itemEligible && storeReturnsAccepted === true ? window : null,
    returnConditions: Array.isArray(policy?.returnConditions) ? Array.from(new Set(policy.returnConditions.filter((condition) => allowedConditions.has(condition)))).sort() : [],
    configuredRefundMethod: typeof policy?.refundMethod === 'string' && allowedRefundMethods.has(policy.refundMethod) ? policy.refundMethod : null,
    configuredCancellationWindow: cancellation,
    paymentRefundMethod: 'original' as const,
    buyerSelfCancellationSupported: false as const,
  };
}

export function assertStoreReturnOptIn(policy: StoreReturnPolicy | null | undefined, requested: boolean | undefined, previous?: boolean) {
  if (policy?.returnsAccepted === false && requested === true && previous !== true) {
    throw new BadRequestException({
      code: 'STORE_RETURNS_DISABLED', field: 'returnsEligible',
      message: 'Returns are disabled in Store Settings. Enable them there before offering returns for this item.',
    });
  }
}
