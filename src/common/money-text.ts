/**
 * Money for people to read: "₦107,500.00" for naira, "USD 12.50" otherwise,
 * always with thousands separators and two decimals.
 */
export function formatMoneyText(
  amount: number | string | null | undefined,
  currency?: string | null,
): string {
  const value = Number(amount ?? 0);
  const safe = Number.isFinite(value) ? value : 0;
  const digits = Math.abs(safe).toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const sign = safe < 0 ? '-' : '';
  const code = String(currency || 'NGN')
    .trim()
    .toUpperCase();
  return code === 'NGN' ? `${sign}₦${digits}` : `${sign}${code} ${digits}`;
}
