import { createHash } from 'node:crypto';
import { configuredStandardDeliveryDestinations } from 'src/payment/owned-delivery-destination';
import { parseSellerDeliveryRules } from './standard-delivery-terms';

const METHOD_LABELS: Readonly<Record<string, string>> = {
  standard: 'Standard Shipping',
  express: 'Express Shipping',
};
const normalized = (v: string) => v.normalize('NFKC').trim().toLowerCase();

export function standardDeliverySettingsContract(policy: {
  brandId: string; updatedAt: Date; shippingMethods: string[]; shippingRegions: string[];
  standardDeliveryRules?: unknown;
} | null, config: { enabled: boolean; destinationCatalog?: string }) {
  const rules = parseSellerDeliveryRules(policy?.standardDeliveryRules) ?? [];
  const countries = new Set((policy?.shippingRegions ?? []).map(normalized));
  const destinations = configuredStandardDeliveryDestinations(config.destinationCatalog)
    .filter(row => row.countryCode === 'NG' && !!row.timeZones?.length &&
      [row.countryCode, ...row.countryLabels].some(country => countries.has(normalized(country))))
    .map(row => ({ destinationId: row.id, countryCode: row.countryCode, countryLabel: row.countryLabels[0],
      subdivisionCode: row.subdivisionCode, subdivisionLabel: row.subdivisionLabels[0],
      timeZones: row.timeZones ?? [] }))
    .sort((a, b) => a.destinationId.localeCompare(b.destinationId, 'en'));
  const methods = [...new Set(policy?.shippingMethods ?? [])].filter(id => Object.prototype.hasOwnProperty.call(METHOD_LABELS, id)).sort()
    .map(methodId => ({ methodId, label: METHOD_LABELS[methodId] }));
  const enabled = !!(config.enabled && policy && methods.length && destinations.length);
  const revision = enabled && policy ? createHash('sha256').update(JSON.stringify({
    brandId: policy.brandId, version: policy.updatedAt.toISOString(), rules, destinations, methods,
  })).digest('hex') : null;
  return { enabled, revision, destinations: enabled ? destinations : [], methods: enabled ? methods : [],
    rules: enabled ? rules : [], currencies: ['NGN'] as const, calendars: ['CALENDAR_DAYS'] as const };
}

export function sellerRulesFitSettingsContract(
  rules: NonNullable<ReturnType<typeof parseSellerDeliveryRules>>,
  contract: ReturnType<typeof standardDeliverySettingsContract>,
) {
  return contract.enabled && rules.every(rule =>
    contract.destinations.some(d => d.countryCode === rule.countryCode && d.subdivisionCode === rule.subdivisionCode &&
      d.timeZones.includes(rule.timeZone)) &&
    contract.methods.some(m => m.methodId === rule.methodId) && rule.currency === 'NGN');
}
