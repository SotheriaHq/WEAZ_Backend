import { BadRequestException } from '@nestjs/common';

export function resolveStoreCustomOrderCapabilities(shippingRules: unknown) {
  const rules = shippingRules && typeof shippingRules === 'object' && !Array.isArray(shippingRules)
    ? shippingRules as Record<string, unknown> : {};
  const raw = rules.customOrderSettings;
  const settings = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown> : {};
  // Stores created before these settings were introduced keep their existing entitlement.
  const customOrdersAllowed = settings.customOrdersEnabled !== false;
  const rushAllowed = customOrdersAllowed && settings.rushSupported !== false;
  return { customOrdersAllowed, rushAllowed };
}

export function storeCustomOrderCapabilityError(shippingRules: unknown, rushSelected = false) {
  const capabilities = resolveStoreCustomOrderCapabilities(shippingRules);
  if (!capabilities.customOrdersAllowed) return {
    code: 'STORE_CUSTOM_ORDERS_DISABLED',
    field: 'customOrderEnabled',
    message: 'Custom orders are disabled in Store Settings. Enable them there before accepting new custom orders.',
  };
  if (rushSelected && !capabilities.rushAllowed) return {
    code: 'STORE_RUSH_ORDERS_DISABLED',
    field: 'rushEnabled',
    message: 'Rush custom orders are disabled in Store Settings. Enable them there before offering rush production.',
  };
  return null;
}

export function assertStoreCustomOrderCapability(shippingRules: unknown, rushSelected = false) {
  const error = storeCustomOrderCapabilityError(shippingRules, rushSelected);
  if (error) throw new BadRequestException(error);
}
