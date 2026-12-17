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
