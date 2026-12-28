/**
 * The "order placed" system notice sits in a conversation that both the
 * shopper and the brand read. Its stored text is written for the brand
 * ("A new order for <brand> has been placed by <shopper>"), so the shopper
 * gets their own wording when the notice is shown to them.
 */

const STANDARD_PLACED = /^A new order for (.+) has been placed by .+\.$/s;
const CUSTOM_PLACED =
  /^A new custom order for "(.+)" has been placed by .+\.$/s;

export function buyerStandardOrderPlacedText(brandName: string): string {
  const name = String(brandName || '').trim();
  return name ? `You placed an order with ${name}.` : 'You placed an order.';
}

export function buyerCustomOrderPlacedText(sourceTitle: string): string {
  const title = String(sourceTitle || '').trim();
  return title
    ? `You placed a custom order for "${title}".`
    : 'You placed a custom order.';
}

/**
 * Returns the shopper's wording for a stored brand-side "order placed"
 * notice, or the text unchanged when it is any other message.
 */
export function orderPlacedTextForBuyer<T extends string | null | undefined>(
  text: T,
): T | string {
  if (typeof text !== 'string') return text;
  const standard = STANDARD_PLACED.exec(text);
  if (standard) return buyerStandardOrderPlacedText(standard[1]);
  const custom = CUSTOM_PLACED.exec(text);
  if (custom) return buyerCustomOrderPlacedText(custom[1]);
  return text;
}
