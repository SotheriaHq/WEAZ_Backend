export const STANDARD_DELIVERY_CALENDAR = 'CALENDAR_DAYS' as const;
export type StandardSellerDeliveryRule = {
  countryCode: string; subdivisionCode: string; methodId: string; currency: string;
  calendar: typeof STANDARD_DELIVERY_CALENDAR; timeZone: string;
  dispatchMinDays: number; dispatchMaxDays: number; transitMinDays: number; transitMaxDays: number;
  rateMinor: number;
};

const subdivision = /^[A-Z0-9]{1,6}$/;
const method = /^[a-z0-9-]{1,64}$/;
const integer = (value: unknown, low: number, high: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= low && value <= high;
const key = (rule: Pick<StandardSellerDeliveryRule, 'countryCode' | 'subdivisionCode' | 'methodId' | 'currency'>) =>
  `${rule.countryCode}|${rule.subdivisionCode}|${rule.methodId}|${rule.currency}`;
const zone = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length > 64 || !/^(?:[A-Za-z_]+\/)+[A-Za-z_+-]+$/.test(value)) return false;
  try { return !!new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone; }
  catch { return false; }
};

export function parseSellerDeliveryRules(input: unknown): StandardSellerDeliveryRule[] | null {
  if (!Array.isArray(input) || input.length > 100) return null;
  const out: StandardSellerDeliveryRule[] = [];
  const seen = new Set<string>();
  for (const value of input) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const r = value as Record<string, unknown>;
    if (typeof r.countryCode !== 'string' || !/^[A-Z]{2}$/.test(r.countryCode) ||
        typeof r.subdivisionCode !== 'string' || !subdivision.test(r.subdivisionCode) ||
        typeof r.methodId !== 'string' || !method.test(r.methodId) ||
        typeof r.currency !== 'string' || !/^[A-Z]{3}$/.test(r.currency) ||
        r.calendar !== STANDARD_DELIVERY_CALENDAR || !zone(r.timeZone) ||
        !integer(r.dispatchMinDays, 0, 365) || !integer(r.dispatchMaxDays, r.dispatchMinDays, 365) ||
        !integer(r.transitMinDays, 0, 365) || !integer(r.transitMaxDays, r.transitMinDays, 365) ||
        !integer(r.rateMinor, 0, 10000000000)) return null;
    const rule: StandardSellerDeliveryRule = {
      countryCode: r.countryCode, subdivisionCode: r.subdivisionCode, methodId: r.methodId, currency: r.currency,
      calendar: r.calendar, timeZone: r.timeZone, rateMinor: r.rateMinor,
      dispatchMinDays: r.dispatchMinDays, dispatchMaxDays: r.dispatchMaxDays,
      transitMinDays: r.transitMinDays, transitMaxDays: r.transitMaxDays,
    };
    const id = key(rule);
    if (seen.has(id)) return null;
    seen.add(id);
    out.push(rule);
  }
  return out.sort((a, b) => key(a).localeCompare(key(b), 'en'));
}

export function rateSellerDelivery(
  rules: unknown,
  selection: Pick<StandardSellerDeliveryRule, 'countryCode' | 'subdivisionCode' | 'methodId' | 'currency'>,
  checkoutAt: Date,
) {
  if (!Number.isFinite(checkoutAt.getTime())) return null;
  const rule = parseSellerDeliveryRules(rules)?.find(r => key(r) === key(selection));
  if (!rule) return null;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: rule.timeZone, year: 'numeric',
    month: '2-digit', day: '2-digit' }).formatToParts(checkoutAt);
  const part = (name: string) => Number(parts.find(p => p.type === name)?.value);
  const start = Date.UTC(part('year'), part('month') - 1, part('day'));
  const date = (days: number) => new Date(start + days * 86400000).toISOString().slice(0, 10);
  return {
    checkoutDate: date(0),
    calendar: rule.calendar,
    timeZone: rule.timeZone,
    rateMinor: rule.rateMinor,
    earliestDispatchDate: date(rule.dispatchMinDays),
    latestDispatchDate: date(rule.dispatchMaxDays),
    earliestDate: date(rule.dispatchMinDays + rule.transitMinDays),
    latestDate: date(rule.dispatchMaxDays + rule.transitMaxDays),
    termsVersion: `dated-calendar-v1:${Object.values(rule).join(':')}`,
  };
}
