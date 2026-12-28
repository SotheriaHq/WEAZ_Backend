import { formatMoneyText } from 'src/common/money-text';
import {
  buyerCustomOrderPlacedText,
  buyerStandardOrderPlacedText,
  orderPlacedTextForBuyer,
} from 'src/messaging/order-placed-wording';
import { NotificationRegistry } from './notifications.registry';
import {
  customOrderProgressNoticeText,
  messageNoticeText,
  tidyNoticeEnding,
} from './notice-wording';

describe('shopper notice wording', () => {
  it('writes money with the naira sign and thousands separators', () => {
    expect(formatMoneyText(107500, 'NGN')).toBe('₦107,500.00');
    expect(formatMoneyText('56760.5', 'ngn')).toBe('₦56,760.50');
    expect(formatMoneyText(1250, 'USD')).toBe('USD 1,250.00');
  });

  it("gives the shopper their own words for the brand's order-placed notice", () => {
    expect(
      orderPlacedTextForBuyer(
        'A new order for The 02 Liners has been placed by Dean Daniels.',
      ),
    ).toBe('You placed an order with The 02 Liners.');
    expect(
      orderPlacedTextForBuyer(
        'A new custom order for "Midnight Plum" has been placed by Dean Daniels.',
      ),
    ).toBe('You placed a custom order for "Midnight Plum".');
    expect(orderPlacedTextForBuyer('Hello there.')).toBe('Hello there.');
    expect(orderPlacedTextForBuyer(null)).toBeNull();
    expect(buyerStandardOrderPlacedText('The 02 Liners')).toBe(
      'You placed an order with The 02 Liners.',
    );
    expect(buyerCustomOrderPlacedText('')).toBe('You placed a custom order.');
  });

  it('rewrites a stored order-placed notice for the shopper only, not the brand', () => {
    const brandText =
      'A new order for The 02 Liners has been placed by Dean Daniels.';
    expect(
      messageNoticeText(brandText, {
        recipientId: 'buyer',
        payload: {
          actionType: 'STANDARD_ORDER_PLACED',
          targetUrl: '/messages?thread=t',
        },
      }),
    ).toBe('You placed an order with The 02 Liners.');
    expect(
      messageNoticeText(brandText, {
        recipientId: 'brand',
        payload: {
          actionType: 'STANDARD_ORDER_PLACED',
          targetUrl: '/studio/messages?thread=t',
        },
      }),
    ).toBe(brandText);
  });

  it('turns stored internal refund and Active wording into plain words', () => {
    const refund =
      'An order-scoped refund of NGN 107500.00 has been reserved. Provider confirmation is pending.';
    expect(
      customOrderProgressNoticeText(refund, {
        targetUrl: '/profile?tab=orders',
      }),
    ).toBe(
      "₦107,500.00 is being refunded to you. We'll tell you when it's done.",
    );
    expect(
      customOrderProgressNoticeText(refund, {
        targetUrl: '/studio/custom-orders/x',
      }),
    ).toBe(
      "₦107,500.00 is being refunded to the shopper. We'll tell you when it's done.",
    );
    const active =
      'Your custom order is now Active. Production dates start today; the brand acceptance portion is available under the settlement policy.';
    expect(
      customOrderProgressNoticeText(active, { targetUrl: '/profile' }),
    ).toBe('Your custom order is now Active. Production dates start today.');
    expect(
      customOrderProgressNoticeText(active, { targetUrl: '/studio/x' }),
    ).not.toMatch(/settlement policy|acceptance portion/);
  });

  it('ends a notice in one full stop and keeps an ellipsis', () => {
    expect(tidyNoticeEnding('Tap to accept or decline..')).toBe(
      'Tap to accept or decline.',
    );
    expect(tidyNoticeEnding('Loading...')).toBe('Loading...');
    expect(tidyNoticeEnding('Done.')).toBe('Done.');
  });

  it('formats the extension request and the stored notices through the registry', () => {
    const registry = NotificationRegistry.createDefault();
    const extension = registry.getConfig(
      'CUSTOM_ORDER_EXTENSION_REQUESTED' as any,
    )!;
    const text = extension.formatter({
      payload: { customOrderId: 'abcdef12-0000', requestedExtraDays: 2 },
    });
    expect(text).toBe(
      'Your maker needs 2 more days on #CO-ABCDEF12. Tap to accept or decline.',
    );
    const progress = registry.getConfig(
      'CUSTOM_ORDER_PROGRESS_UPDATED' as any,
    )!;
    expect(
      progress.formatter({
        payload: {
          customOrderId: 'abcdef12-0000',
          targetUrl: '/profile?tab=orders',
          message:
            'An order-scoped refund of NGN 107500.00 has been reserved. Provider confirmation is pending.',
        },
      }),
    ).toBe(
      "₦107,500.00 is being refunded to you. We'll tell you when it's done.",
    );
    const message = registry.getConfig('MESSAGE_RECEIVED' as any)!;
    expect(
      message.formatter({
        recipientId: 'buyer-1',
        payload: {
          actionType: 'CUSTOM_ORDER_PLACED',
          customerId: 'buyer-1',
          targetUrl: '/profile?tab=orders',
          message:
            'A new custom order for "Midnight Plum" has been placed by Dean Daniels.',
        },
      }),
    ).toBe('You placed a custom order for "Midnight Plum".');
  });
});
