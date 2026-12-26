import { NotificationType } from '@prisma/client';
import {
  accountReactivatedEmail,
  automaticLoginLockoutEmail,
  adminEmailChangeOtpEmail,
  brandStaffInviteEmail,
  brandVerificationApprovedEmail,
  breakGlassCodeEmail,
  emailLoginCodeEmail,
  emailVerificationEmail,
  passwordResetEmail,
} from './email.templates';
import { renderNotificationEmail } from 'src/notifications/email.policy';

it('gives an automatically locked account a token-free Forgot password action', () => {
  const notice = automaticLoginLockoutEmail('Shopper', 'ARu');
  expect(notice.html).toMatch(/href="https?:\/\/[^"]+\/forgot-password"/);
  expect(notice.text).toMatch(/Forgot password: https?:\/\/\S+\/forgot-password$/);
  expect([notice.html, notice.text].join(' ')).not.toMatch(/48 hours|restore access immediately|[?&#]token=/i);
});

const joinedOutput = (value: {
  subject: string;
  html: string;
  text?: string;
}) => [value.subject, value.html, value.text ?? ''].join('\n');

const legacyBrandInput = ['Th', 'readly'].join('');
const legacyBrandPattern = new RegExp(
  `${legacyBrandInput}|${legacyBrandInput.toLowerCase()}|${legacyBrandInput.toUpperCase()}`,
);

describe('email template branding polish', () => {
  it('uses polished ARU subjects for representative active email flows', () => {
    expect(
      passwordResetEmail('https://wiez.test/reset', legacyBrandInput).subject,
    ).toBe('🔐 Reset your ARU password');
    expect(
      emailVerificationEmail('https://wiez.test/verify', legacyBrandInput)
        .subject,
    ).toBe("✨ You're almost in — confirm your ARU email");
    expect(emailLoginCodeEmail('123456', legacyBrandInput).subject).toBe(
      '🔐 Your ARU password setup code',
    );
    expect(
      emailLoginCodeEmail('123456', legacyBrandInput, 'DIRECT_LOGIN').subject,
    ).toBe('🔐 Your ARU sign-in code');
    expect(breakGlassCodeEmail('CODE-123', legacyBrandInput).subject).toBe(
      'URGENT: ARU break-glass recovery code',
    );
    expect(
      brandStaffInviteEmail({
        brandName: 'Aso Studio',
        role: 'CATALOG_MANAGER',
        expiresAt: new Date('2026-06-10T12:00:00.000Z'),
        inviteLink: 'https://wiez.test/brand/staff/invite?token=token',
        appName: legacyBrandInput,
      }).subject,
    ).toBe("🏷️ You've been invited to join Aso Studio on ARU");
    expect(
      brandVerificationApprovedEmail('Aso Studio', legacyBrandInput).subject,
    ).toBe('✅ "Aso Studio" is now verified on ARU');
    expect(accountReactivatedEmail('Ada', legacyBrandInput).subject).toBe(
      '✅ Your ARU account is active again',
    );
    expect(
      adminEmailChangeOtpEmail('123456', 'admin@wiez.test', legacyBrandInput)
        .subject,
    ).toBe('ARU admin email verification code');
  });

  it('keeps old brand names and redirect metadata out of active email output', () => {
    const outputs = [
      passwordResetEmail('https://wiez.test/reset', legacyBrandInput),
      emailVerificationEmail('https://wiez.test/verify', legacyBrandInput),
      brandVerificationApprovedEmail('Aso Studio', legacyBrandInput),
      renderNotificationEmail({
        appName: legacyBrandInput,
        heading: 'Order placed',
        message: 'Your order was placed successfully.',
        targetUrl: 'https://wiez.test/orders/order-1',
        notificationType: NotificationType.ORDER_PLACED,
      }),
    ].map(joinedOutput);

    for (const output of outputs) {
      expect(output).toContain('ARU');
      expect(output).not.toMatch(legacyBrandPattern);
      expect(output).not.toContain('[SIT');
      expect(output).not.toContain('REDIRECT');
      expect(output).not.toContain('email_fingerprint');
    }
  });
});

describe('concise customer email copy', () => {
  const link = 'https://wiez.test/reset-or-verify?token=synthetic-only';

  it('keeps reset and verification links, expiry, and single-use instructions', () => {
    const reset = passwordResetEmail(link, 'ARU');
    const verify = emailVerificationEmail(link, 'ARU');
    for (const email of [reset, verify]) {
      expect(email.html).toContain(link);
      expect(email.text).toContain(link);
      expect(email.html).toContain('15 minutes');
      expect(email.text).toContain('15 minutes');
      expect(email.html).toMatch(/single-use/);
      expect(email.text).toMatch(/single-use/);
      expect(email.html).toContain('Soteria Genesis Limited');
    }
    expect(reset.html).toContain("If you didn't request this");
    expect(reset.text).toContain('Your current password stays unchanged');
    expect(verify.html).toContain('tap Resend');
    expect(verify.text).toContain('tap Resend');
  });

  it('welcomes shoppers without assuming they own a fashion brand', () => {
    const email = renderNotificationEmail({
      appName: 'ARU',
      heading: 'Welcome',
      message: 'Account created',
      notificationType: NotificationType.SIGNUP,
      targetUrl: 'https://wiez.test/profile',
      payload: {
        displayName: '<Amara>',
        createdAtIso: '2026-01-01T12:00:00.000Z',
        device: 'Example device',
        location: 'Example location',
      },
    });
    expect(email.html).toContain('&lt;Amara&gt;');
    expect(email.html).not.toContain('as a brand');
    expect(email.text).not.toContain('as a brand');
    expect(email.html).toContain('Example device');
    expect(email.html).toContain('Example location');
    expect(email.html).toContain('https://wiez.test/profile');
    expect(email.text).toContain('https://wiez.test/profile');
  });

  it('keeps verified follow-up distinct from registration and preserves account security advice', () => {
    const email = renderNotificationEmail({
      appName: 'ARU', heading: 'Verified', message: 'Email confirmed',
      notificationType: NotificationType.SIGNUP,
      payload: { action: 'EMAIL_VERIFIED' },
      targetUrl: 'https://wiez.test/profile',
    });
    expect(email.html).toContain('Your email is verified');
    expect(email.html).not.toContain('without interruption');
    expect(email.html).toContain('reset your password');
    expect(email.text).toContain('review your account security settings immediately');
  });

  it('labels community messages by purpose, keeps the exact destination and respects missing URLs', () => {
    const args = {
      appName: 'ARU', heading: 'New comment', message: 'Someone commented.',
      notificationType: NotificationType.COMMENT,
    };
    const email = renderNotificationEmail({ ...args, targetUrl: 'https://wiez.test/design/example' });
    expect(email.html).toContain('Your community');
    expect(email.html).toContain('View update');
    expect(email.html).toContain('https://wiez.test/design/example');
    expect(email.text).toContain('View update: https://wiez.test/design/example');
    expect(renderNotificationEmail(args).html).not.toContain('Button not working?');
  });

  it('replaces internal event labels with reader-friendly email-only headings', () => {
    const args = { appName: 'ARU', heading: 'Login', message: 'New sign-in from your device' };
    const login = renderNotificationEmail({ ...args, notificationType: NotificationType.LOGIN });
    const comment = renderNotificationEmail({ ...args, heading: 'Comment', message: 'New comment received', notificationType: NotificationType.COMMENT });
    expect(login.subject).toBe('ARU: New sign-in');
    expect(login.text).toContain(args.message);
    expect(comment.subject).toBe('ARU: New comment');
    expect(comment.text).toContain('New comment received');
  });

  it('does not call approved content live before publication', () => {
    const args = { appName: 'ARU', heading: 'Review', message: 'Review updated', payload: { title: 'Aso' } };
    const approved = renderNotificationEmail({ ...args, notificationType: NotificationType.CONTENT_REVIEW_APPROVED });
    const published = renderNotificationEmail({ ...args, notificationType: NotificationType.CONTENT_PUBLISHED });
    expect(approved.subject).toContain('"Aso" approved');
    expect(approved.subject).not.toMatch(/live|published/);
    expect(published.subject).toContain('"Aso" published');
  });
});
