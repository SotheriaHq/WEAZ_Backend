import { NotificationType } from '@prisma/client';
import { renderNotificationEmail } from './email.policy';

describe('notification email actions', () => {
  const baseArgs = {
    appName: 'ARU',
    heading: 'Custom order admin review triggered',
    message: '#CO-F9967352 needs a quick review. Tap to open it and take action.',
    notificationType: NotificationType.CUSTOM_ORDER_ADMIN_REVIEW_TRIGGERED,
    payload: { customOrderId: 'f9967352-1111-2222-3333-444455556666' },
  };

  it('turns the order code in the copy into a link to the order', () => {
    const rendered = renderNotificationEmail({
      ...baseArgs,
      targetUrl: 'https://weaz.me/admin/custom-orders/f9967352',
    });

    expect(rendered.html).toContain(
      '<a href="https://weaz.me/admin/custom-orders/f9967352"',
    );
    expect(rendered.html).toMatch(/>#CO-F9967352<\/a>/);
  });

  it('names the destination on the button instead of "Open in ARU"', () => {
    const admin = renderNotificationEmail({
      ...baseArgs,
      targetUrl: 'https://weaz.me/admin/custom-orders/f9967352',
    });
    expect(admin.html).toContain('Review order #CO-F9967352');

    const buyer = renderNotificationEmail({
      ...baseArgs,
      targetUrl: 'https://weaz.me/custom-orders/f9967352',
    });
    expect(buyer.html).toContain('View order #CO-F9967352');
    expect(buyer.html).not.toContain('Open in ARU');
  });

  it('offers the raw link too, for clients that mangle the button', () => {
    const rendered = renderNotificationEmail({
      ...baseArgs,
      targetUrl: 'https://weaz.me/custom-orders/f9967352',
    });
    expect(rendered.html).toContain('Button not working?');
  });

  it('says the same thing in the plain-text part', () => {
    const rendered = renderNotificationEmail({
      ...baseArgs,
      targetUrl: 'https://weaz.me/custom-orders/f9967352',
    });
    expect(rendered.text).toContain(
      'View order #CO-F9967352: https://weaz.me/custom-orders/f9967352',
    );
  });

  it('renders cleanly with no destination rather than a dead button', () => {
    const rendered = renderNotificationEmail(baseArgs);
    expect(rendered.html).not.toContain('Button not working?');
    expect(rendered.html).toContain('#CO-F9967352');
    expect(rendered.html).not.toMatch(/>#CO-F9967352<\/a>/);
  });

  it('links the customer to their profile and shows the order as its code', () => {
    const rendered = renderNotificationEmail({
      appName: 'ARU',
      heading: 'Custom order review required',
      message: 'Payment confirmed. The order is ready for production updates.',
      notificationType: NotificationType.CUSTOM_ORDER_REVIEW_REQUIRED,
      targetUrl: 'https://weaz.me/studio/custom-orders/f9967352',
      payload: {
        customOrderId: 'f9967352-1111-2222-3333-444455556666',
        buyerDisplayName: 'Jayde Druid',
        buyerUsername: 'jayde',
        sourceBrandName: 'Danny’s Anime Stuff',
      },
    });

    expect(rendered.html).toContain('/u/jayde');
    expect(rendered.html).toMatch(/>Jayde Druid<\/a>/);
    expect(rendered.html).toContain('#CO-F9967352');
    expect(rendered.html).not.toContain('f9967352-1111-2222-3333-444455556666');
  });

  it('escapes names and never emits raw markup from a payload', () => {
    const rendered = renderNotificationEmail({
      appName: 'ARU',
      heading: 'Custom order review required',
      message: 'Payment confirmed.',
      notificationType: NotificationType.CUSTOM_ORDER_REVIEW_REQUIRED,
      targetUrl: 'https://weaz.me/studio/custom-orders/f9967352',
      payload: {
        customOrderId: 'f9967352-1111-2222-3333-444455556666',
        buyerDisplayName: '<img src=x onerror=alert(1)>',
        buyerUsername: 'not a valid handle!',
      },
    });

    expect(rendered.html).not.toContain('<img src=x');
    expect(rendered.html).toContain('&lt;img src=x');
    expect(rendered.html).not.toContain('/u/not a valid handle!');
  });
});
