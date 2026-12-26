import { EmailContent } from './email.types';
import { EMAIL_LINK_TTL_LABEL } from '../auth/email-link-policy';
import {
  EMAIL_COLORS,
  escapeHtml,
  normalizeCompanyName,
  renderEmailButton,
  renderEmailShell,
  resolveAppUrl,
  toEmailHref,
} from './email.branding';

const BRAND_PRIMARY = EMAIL_COLORS.brandPrimary;
const BRAND_ACCENT = EMAIL_COLORS.brandAccent;
const TEXT_SECONDARY = EMAIL_COLORS.textSecondary;
const TEXT_MUTED = EMAIL_COLORS.textMuted;

function wrap(
  title: string,
  body: string,
  appName: string,
  footerContext?: string,
): string {
  return renderEmailShell({
    appName: normalizeCompanyName(appName),
    title,
    bodyHtml: body,
    footerContextText: footerContext,
  });
}

function btn(href: string, label: string): string {
  return renderEmailButton(href, label);
}

const infoBox = (html: string) =>
  `<div style="background:#f5f3ff;border-left:4px solid ${BRAND_PRIMARY};border-radius:0 12px 12px 0;padding:14px 18px;margin:16px 0">${html}</div>`;

const successBox = (html: string) =>
  `<div style="background:#f0fdf4;border-left:4px solid #16a34a;border-radius:0 12px 12px 0;padding:14px 18px;margin:16px 0">${html}</div>`;

const warningBox = (html: string) =>
  `<div style="background:#fff7ed;border-left:4px solid #ea580c;border-radius:0 12px 12px 0;padding:14px 18px;margin:16px 0">${html}</div>`;

const errorBox = (html: string) =>
  `<div style="background:#fef2f2;border-left:4px solid #dc2626;border-radius:0 12px 12px 0;padding:14px 18px;margin:16px 0">${html}</div>`;

const p = (text: string) =>
  `<p style="color:${TEXT_SECONDARY};line-height:1.75;margin:0 0 14px;font-size:15px">${text}</p>`;

const muted = (text: string) =>
  `<p style="color:${TEXT_MUTED};font-size:13px;line-height:1.6;margin:6px 0 0">${text}</p>`;

const linkFallback = (url: string, label: string) =>
  `<p style="color:${TEXT_MUTED};font-size:12px;line-height:1.6;margin:14px 0 0">Button not working?
      <a href="${escapeHtml(toEmailHref(url))}" style="color:${BRAND_PRIMARY};font-weight:700;text-decoration:underline">${escapeHtml(label)}</a></p>`;

const VERIFICATION_WORKSPACE_URL = resolveAppUrl('/studio/verification');


export function passwordResetEmail(
  resetLink: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);

  return {
    subject: `🔐 Reset your ${companyName} password`,
    html: wrap(
      '🔐 Reset your password',
      `${p(`Someone requested a password reset for your <strong>${companyName}</strong> account.`)}
      ${p(`Choose a new password using this single-use link within <strong>${EMAIL_LINK_TTL_LABEL}</strong>.`)}
      <div style="text-align:center;margin:24px 0">${btn(resetLink, 'Reset My Password')}</div>
      ${linkFallback(resetLink, 'Reset your password')}
      ${warningBox(`<p style="margin:0;color:#9a3412;font-size:13px">If you didn't request this, ignore this email. Your current password stays unchanged.</p>`)}`,
      companyName,
    ),
    text: `Reset Your Password\n\nWe received a request to reset your ${companyName} password. Choose a new password:\n\n${resetLink}\n\nThis link expires in ${EMAIL_LINK_TTL_LABEL} and is single-use. If you didn't request this, ignore this email. Your current password stays unchanged.`,
  };
}

export function emailVerificationEmail(
  verifyLink: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);

  return {
    subject: `✨ You're almost in — confirm your ${companyName} email`,
    html: wrap(
      `✨ Confirm your ${companyName} email`,
      `${p(`Welcome to <strong>${companyName}</strong>. Verify your email to secure your account and get started.`)}
      <div style="text-align:center;margin:24px 0">${btn(verifyLink, 'Verify my email')}</div>
      ${linkFallback(verifyLink, 'Verify your email')}
      ${infoBox(`<p style="margin:0;color:${BRAND_PRIMARY};font-size:13px">This link is single-use and works for ${EMAIL_LINK_TTL_LABEL}. If it has expired, open ${companyName} and tap Resend for a fresh one.</p>`)}`,
      companyName,
      `This email was sent because someone signed up for a ${companyName} account with this address.`,
    ),
    text: `Welcome to ${companyName}!\n\nVerify your email to secure your account and get started:\n\n${verifyLink}\n\nThis link is single-use and expires in ${EMAIL_LINK_TTL_LABEL}. If it expires, open ${companyName} and tap Resend.`,
  };
}

export function adminEmailVerificationEmail(verifyLink: string, appName: string): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `Verify your ${companyName} Admin email`,
    html: wrap(
      'Verify your Admin email',
      `${p(`Confirm that you control the email address on your <strong>${companyName}</strong> Admin account. This is an account security check before you continue setting up multi-factor authentication.`)}
      <div style="text-align:center;margin:24px 0">${btn(verifyLink, 'Verify Admin email')}</div>
      ${linkFallback(verifyLink, 'Verify your Admin email')}
      ${p(`Open this single-use link in your browser within ${EMAIL_LINK_TTL_LABEL}. It does not sign you in or change your security settings. If you didn't request it, ignore this email.`)}`,
      companyName,
    ),
    text: `Verify your Admin email\n\nConfirm that you control the email address on your ${companyName} Admin account so you can continue setting up multi-factor authentication. Open this single-use link in your browser within ${EMAIL_LINK_TTL_LABEL}:\n\n${verifyLink}\n\nIt does not sign you in or change your security settings. If you didn't request it, ignore this email.`,
  };
}

export type EmailLoginCodeVariant = 'PASSWORD_SETUP' | 'DIRECT_LOGIN';

const renderCodeBox = (safeCode: string) =>
  `<div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;padding:18px;text-align:center;margin:20px 0">
        <span style="font-size:28px;font-weight:700;letter-spacing:6px;color:${BRAND_PRIMARY};font-family:monospace">${safeCode}</span>
      </div>`;

const CODE_EXPIRY_WARNING = warningBox(
  `<p style="margin:0;color:#9a3412;font-size:13px">This code expires in <strong>10 minutes</strong> and can only be used once. If you didn't request it, ignore this email.</p>`,
);

export function phoneChangeCodeEmail(
  code: string,
  newPhoneNumber: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  const safeCode = escapeHtml(code);
  const safePhone = escapeHtml(newPhoneNumber);

  return {
    subject: `📱 Your ${companyName} phone change code`,
    html: wrap(
      '📱 Confirm your new phone number',
      `${p(`Enter this code in ${companyName} to set <strong>${safePhone}</strong> as the phone number on your account.`)}
      ${renderCodeBox(safeCode)}
      ${CODE_EXPIRY_WARNING}
      ${p(`If you did not ask to change your phone number, ignore this email and consider changing your password — someone with access to your account started this.`)}`,
      companyName,
      `This email was sent because a phone-number change was requested on your ${companyName} account.`,
    ),
    text: `Confirm your new phone number\n\nEnter this code in ${companyName} to set ${newPhoneNumber} as your account phone number:\n\n${code}\n\nThis code expires in 10 minutes and can only be used once. If you did not request it, ignore this email.`,
  };
}

export function payoutRequestCodeEmail(
  code: string,
  amountLabel: string,
  brandName: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  const safeCode = escapeHtml(code);
  const safeAmount = escapeHtml(amountLabel);
  const safeBrand = escapeHtml(brandName);

  return {
    subject: `💸 Confirm your ${companyName} payout of ${amountLabel}`,
    html: wrap(
      '💸 Confirm your payout',
      `${p(`Enter this code in ${companyName} to release a payout of <strong>${safeAmount}</strong> from <strong>${safeBrand}</strong> to your settlement bank account.`)}
      ${renderCodeBox(safeCode)}
      ${CODE_EXPIRY_WARNING}
      ${p(`If you did not request this payout, do not share this code. Change your password immediately and contact support — someone with access to your account started it.`)}`,
      companyName,
      `This email was sent because a payout was requested on your ${companyName} brand account.`,
    ),
    text: `Confirm your payout\n\nEnter this code in ${companyName} to release a payout of ${amountLabel} from ${brandName} to your settlement bank account:\n\n${code}\n\nThis code expires in 10 minutes and can only be used once.\n\nIf you did not request this payout, do not share this code. Change your password immediately and contact support.`,
  };
}

export function emailLoginCodeEmail(
  code: string,
  appName: string,
  variant: EmailLoginCodeVariant = 'PASSWORD_SETUP',
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  const safeCode = escapeHtml(code);

  if (variant === 'DIRECT_LOGIN') {
    return {
      subject: `🔐 Your ${companyName} sign-in code`,
      html: wrap(
        '🔐 Your sign-in code',
        `${p(`Use this one-time code to sign in to your <strong>${companyName}</strong> account.`)}
      ${renderCodeBox(safeCode)}
      ${CODE_EXPIRY_WARNING}`,
        companyName,
        `This email was sent because someone requested a sign-in code for this ${companyName} account. This is not a password reset.`,
      ),
      text: `Your ${companyName} sign-in code\n\nUse this one-time code to sign in: ${code}\n\nThis code expires in 10 minutes and can only be used once. If you didn't request it, ignore this email.`,
    };
  }

  return {
    subject: `🔐 Your ${companyName} password setup code`,
    html: wrap(
      '🔐 Create your password',
      `${p(`Use this verification code to create a password for your <strong>${companyName}</strong> account.`)}
      ${renderCodeBox(safeCode)}
      ${CODE_EXPIRY_WARNING}`,
      companyName,
      `This email was sent because someone requested password setup for a Google-created ${companyName} account.`,
    ),
    text: `Create Your Password\n\nYour ${companyName} verification code is: ${code}\n\nThis code expires in 10 minutes and can only be used once. If you didn't request it, ignore this email.`,
  };
}

export function breakGlassCodeEmail(
  code: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);

  return {
    subject: `URGENT: ${companyName} break-glass recovery code`,
    html: wrap(
      'Break-glass recovery code',
      `<p style="color:#374151;line-height:1.6">A new daily break-glass code has been generated for ${companyName}. Store this securely — do not share it.</p>
      <div style="background:#fef2f2;border:2px solid ${BRAND_ACCENT};padding:16px;border-radius:8px;text-align:center;margin:16px 0">
        <span style="font-size:24px;font-weight:700;letter-spacing:4px;color:${BRAND_PRIMARY}">${code}</span>
      </div>
      <p style="color:#9ca3af;font-size:13px">Valid for 24 hours. Store in a secure password manager. Do not share or commit to any repository.</p>`,
      companyName,
    ),
    text: `BREAK-GLASS RECOVERY CODE\n\nCode: ${code}\n\nValid for 24 hours. Store securely. Do not share.`,
  };
}

export function breakGlassSuperAdminRecoveryEmail(args: {
  email: string;
  temporaryPassword: string;
  appName: string;
}): EmailContent {
  const companyName = normalizeCompanyName(args.appName);
  const safeEmail = escapeHtml(args.email);
  const safePassword = escapeHtml(args.temporaryPassword);

  return {
    subject: `URGENT: ${companyName} SuperAdmin recovery credentials`,
    html: wrap(
      'SuperAdmin recovery completed',
      `${p(`Break-glass recovery created or reactivated a <strong>SuperAdmin</strong> account for <strong>${safeEmail}</strong>.`)}
      ${warningBox('<p style="margin:0;color:#9a3412;font-size:13px;font-weight:600">Use this temporary password only once. The account is flagged for mandatory password rotation on first sign-in.</p>')}
      <table style="width:100%;margin:16px 0;border-collapse:collapse;border-radius:12px;overflow:hidden">
        <tr style="background:#f9fafb"><td style="padding:12px 16px;color:#6b7280;font-size:14px;border-bottom:1px solid #e5e7eb">Email</td><td style="padding:12px 16px;font-weight:600;font-size:14px;border-bottom:1px solid #e5e7eb">${safeEmail}</td></tr>
        <tr><td style="padding:12px 16px;color:#6b7280;font-size:14px">Temporary Password</td><td style="padding:12px 16px;font-weight:600;font-family:monospace;font-size:15px;letter-spacing:1px">${safePassword}</td></tr>
      </table>
      ${p('This event has been written to the admin audit log. If you did not initiate this recovery, rotate platform secrets and investigate admin access immediately.')}`,
      companyName,
    ),
    text: `SuperAdmin recovery completed\n\nEmail: ${args.email}\nTemporary password: ${args.temporaryPassword}\n\nUse this password only once. The account must rotate the password on first sign-in. If you did not initiate this recovery, rotate platform secrets and investigate admin access immediately.`,
  };
}

export function adminAccountCreatedEmail(
  email: string,
  tempPassword: string,
  loginUrl: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);

  return {
    subject: `Your ${companyName} admin account is ready`,
    html: wrap(
      'Admin account ready',
      `${p(`An administrator account has been set up for you on <strong>${companyName}</strong>. Here are your login credentials:`)}
      <table style="width:100%;margin:16px 0;border-collapse:collapse;border-radius:12px;overflow:hidden">
        <tr style="background:#f9fafb"><td style="padding:12px 16px;color:#6b7280;font-size:14px;border-bottom:1px solid #e5e7eb">Email</td><td style="padding:12px 16px;font-weight:600;font-size:14px;border-bottom:1px solid #e5e7eb">${escapeHtml(email)}</td></tr>
        <tr><td style="padding:12px 16px;color:#6b7280;font-size:14px">Temporary Password</td><td style="padding:12px 16px;font-weight:600;font-family:monospace;font-size:15px;letter-spacing:1px">${escapeHtml(tempPassword)}</td></tr>
      </table>
      ${warningBox(`<p style="margin:0;color:#9a3412;font-size:13px;font-weight:600">⚠️ You must change your password immediately on first login. Temporary credentials expire after 24 hours.</p>`)}
      <div style="text-align:center;margin:24px 0">${btn(loginUrl, 'Log In to Admin Console')}</div>`,
      companyName,
    ),
    text: `Admin Account Created\n\nEmail: ${email}\nTemporary Password: ${tempPassword}\n\nChange your password on first login. Link: ${loginUrl}`,
  };
}

export function brandStaffInviteEmail(args: {
  brandName: string;
  inviterDisplayName?: string | null;
  inviterEmail?: string | null;
  role: string;
  expiresAt: Date | string;
  inviteLink: string;
  appName: string;
}): EmailContent {
  const companyName = normalizeCompanyName(args.appName);
  const brandName = args.brandName || 'a brand';
  const roleLabel = args.role.replace(/_/g, ' ').toLowerCase();
  const inviterLabel =
    args.inviterDisplayName ||
    args.inviterEmail ||
    `A ${companyName} brand owner`;
  const expiresAt =
    args.expiresAt instanceof Date ? args.expiresAt : new Date(args.expiresAt);
  const expiryLabel = Number.isNaN(expiresAt.getTime())
    ? 'soon'
    : expiresAt.toLocaleString('en-NG', {
        dateStyle: 'medium',
        timeStyle: 'short',
      });

  return {
    subject: `🏷️ You've been invited to join ${brandName} on ${companyName}`,
    html: wrap(
      '🏷️ Brand staff invitation',
      `${p(`${escapeHtml(inviterLabel)} invited you to join <strong>${escapeHtml(brandName)}</strong> on <strong>${companyName}</strong> as <strong>${escapeHtml(roleLabel)}</strong>.`)}
      ${p(`Use the button below to review and accept or reject this invitation. It expires on <strong>${escapeHtml(expiryLabel)}</strong>.`)}
      <div style="text-align:center;margin:24px 0">${btn(args.inviteLink, 'Review Invitation')}</div>
      ${warningBox(`<p style="margin:0;color:#9a3412;font-size:13px">Only accept this invite if you expected access to this brand workspace. If this looks unfamiliar, reject it or ignore this email.</p>`)}`,
      companyName,
      `This email was sent because a ${companyName} brand owner invited this address to a brand workspace.`,
    ),
    text: `Brand Staff Invitation\n\n${inviterLabel} invited you to join ${brandName} on ${companyName} as ${args.role}.\n\nReview the invitation here:\n${args.inviteLink}\n\nThis invite expires on ${expiryLabel}. Only accept if expected.`,
  };
}


export function brandVerificationApprovedEmail(
  brandName: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `✅ "${brandName}" is now verified on ${companyName}`,
    html: wrap(
      "✅ You're verified",
      `${successBox(`<p style="margin:0;color:#166534;font-size:15px;font-weight:600">🎉 Congratulations — <strong>${escapeHtml(brandName)}</strong> is now verified on ${companyName}!</p>`)}
      ${p('Your verified badge is visible on your public brand profile, helping buyers recognise that your brand has completed verification.')}
      <div style="text-align:center;margin:24px 0">${btn(VERIFICATION_WORKSPACE_URL, 'View verification')}</div>`,
      companyName,
    ),
    text: `Congratulations! "${brandName}" is now verified on ${companyName}.\n\nYour verified badge is live. View it here: ${VERIFICATION_WORKSPACE_URL}`,
  };
}

export function verificationSubmittedEmail(
  brandName: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `📥 Verification request received for "${brandName}"`,
    html: wrap(
      '📥 Verification submitted',
      `${infoBox(`<p style="margin:0;color:${BRAND_PRIMARY};font-size:14px">📥 Your verification request for <strong>${escapeHtml(brandName)}</strong> is in our review queue.</p>`)}
      ${p('Our team will review your brand details and documents. We will contact you if we need anything else.')}
      ${p('Most requests are resolved within <strong>1–3 business days</strong>. We will email you when a decision is made.')}
      <div style="text-align:center;margin:24px 0">${btn(VERIFICATION_WORKSPACE_URL, 'Track My Verification')}</div>`,
      companyName,
    ),
    text: `Verification Submitted for "${brandName}"\n\nYour request is in our review queue. Most reviews complete in 1–3 business days. Track it here: ${VERIFICATION_WORKSPACE_URL}`,
  };
}

export function verificationInReviewEmail(
  brandName: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `👀 "${brandName}" verification is under review`,
    html: wrap(
      '👀 Under review',
      `${infoBox(`<p style="margin:0;color:${BRAND_PRIMARY};font-size:14px">A reviewer is checking the verification request for <strong>${escapeHtml(brandName)}</strong>.</p>`)}
      ${p(`No action is needed right now. We’re reviewing your brand profile, documents and contact details.`)}
      ${p(`We’ll contact you if we need more information and email you when a decision is made.`)}
      <div style="text-align:center;margin:24px 0">${btn(VERIFICATION_WORKSPACE_URL, 'Check Verification Status')}</div>`,
      companyName,
    ),
    text: `"${brandName}" verification is now under active review.\n\nNo action needed — you'll hear from us soon. Check status: ${VERIFICATION_WORKSPACE_URL}`,
  };
}

export function verificationInfoRequestedEmail(
  brandName: string,
  requestedItems: string[],
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  const itemsMarkup = requestedItems.length
    ? `<ul style="color:${TEXT_SECONDARY};line-height:1.9;padding-left:22px;margin:8px 0 16px;font-size:14px">${requestedItems
        .map((item) => `<li>📎 ${escapeHtml(item)}</li>`)
        .join('')}</ul>`
    : '';
  const itemsText = requestedItems.length
    ? requestedItems.map((item) => `- ${item}`).join('\n')
    : 'Please review your submitted verification details.';

  return {
    subject: `📎 Action needed: "${brandName}" verification needs info`,
    html: wrap(
      '📎 A little more info needed',
      `${warningBox(`<p style="margin:0;color:#9a3412;font-size:14px">We need more information to complete the review for <strong>${escapeHtml(brandName)}</strong>.</p>`)}
      ${p(`Please review the requested details:`)}
      ${itemsMarkup}
      ${p(`Open your verification workspace to make the updates.`)}
      <div style="text-align:center;margin:24px 0">${btn(VERIFICATION_WORKSPACE_URL, 'Submit Requested Info')}</div>
      ${muted("We’ll continue the review once you submit the updates.")}`,
      companyName,
    ),
    text: `Action Needed: Additional info for "${brandName}"\n\n${itemsText}\n\nSubmit updates here: ${VERIFICATION_WORKSPACE_URL}`,
  };
}

export function brandVerificationRejectedEmail(
  brandName: string,
  reason: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `Verification update for "${brandName}" — next steps`,
    html: wrap(
      'Verification not approved',
      `${p(`Thank you for applying for brand verification on ${companyName}. After reviewing <strong>${escapeHtml(brandName)}</strong>, we were unable to approve the request at this time.`)}
      ${errorBox(`<p style="color:#991b1b;margin:0;font-size:14px;line-height:1.6"><strong>Reason:</strong> ${escapeHtml(reason)}</p>`)}
      ${p(`To reapply, review the feedback and update the requested details.`)}
      <ul style="color:${TEXT_SECONDARY};line-height:1.9;padding-left:22px;margin:0 0 16px;font-size:14px">
        <li>📖 Review the feedback carefully</li>
        <li>✏️ Update the missing or unclear details on your brand profile</li>
        <li>📤 Resubmit when eligible</li>
      </ul>
      <div style="text-align:center;margin:24px 0">${btn(VERIFICATION_WORKSPACE_URL, 'Review Feedback & Resubmit')}</div>
      ${muted(`You can check your eligibility to reapply in the verification workspace.`)}`,
      companyName,
    ),
    text: `Verification Update for "${brandName}"\n\nReason: ${reason}\n\nReview feedback and resubmit: ${VERIFICATION_WORKSPACE_URL}`,
  };
}

export function verificationCooldownExpiredEmail(
  brandName: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `✅ "${brandName}" can re-apply for ${companyName} verification`,
    html: wrap(
      '✅ Ready to reapply',
      `${successBox(`<p style="margin:0;color:#166534;font-size:14px">✅ The verification cooldown for <strong>${escapeHtml(brandName)}</strong> has expired — you can submit a new request.</p>`)}
      ${p(`Take a moment to review your brand profile before reapplying. Make sure your brand name, logo, category, and any documents are complete and accurate.`)}
      ${p(`Clear photos, a consistent brand story and accurate contact details help us review your application.`)}
      <div style="text-align:center;margin:24px 0">${btn(VERIFICATION_WORKSPACE_URL, 'Start a New Application')}</div>`,
      companyName,
    ),
    text: `"${brandName}" can now re-apply for verification.\n\nStart a new application: ${VERIFICATION_WORKSPACE_URL}`,
  };
}

export function verificationNudgeEmail(
  brandName: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `🏅 Build more trust — verify "${brandName}" on ${companyName}`,
    html: wrap(
      '🏅 Make your brand stand out',
      `${p(`<strong>${escapeHtml(brandName)}</strong> is live on ${companyName}. Ready to apply for verification?`)}
      ${p('Verification adds a badge to your public profile so buyers can recognise that your brand has completed the review. We typically review requests within 1–3 business days.')}
      <div style="text-align:center;margin:24px 0">${btn(VERIFICATION_WORKSPACE_URL, 'Start Verification Now')}</div>`,
      companyName,
    ),
    text: `Get "${brandName}" verified on ${companyName} to help buyers recognise your verified status.\n\nStart here: ${VERIFICATION_WORKSPACE_URL}`,
  };
}


export function automaticLoginLockoutEmail(
  firstName: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  const recoveryUrl = resolveAppUrl('/forgot-password');
  const help = "If this was you, use Forgot password to request a secure reset link. If you didn't try to sign in, reset your password to protect your account.";
  return {
    subject: `Security alert: Sign-in paused on your ${companyName} account`,
    html: wrap(
      'Sign-in paused',
      `${p(`Hi ${escapeHtml(firstName)}, we paused sign-in after several failed attempts.`)}
      ${p(help)}
      <div style="text-align:center;margin:24px 0">${btn(recoveryUrl, 'Forgot password')}</div>`,
      companyName,
    ),
    text: `Hi ${firstName}, we paused sign-in after several failed attempts.\n\n${help}\n\nForgot password: ${recoveryUrl}`,
  };
}

export function accountSuspendedEmail(
  firstName: string,
  reason: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `Important: Your ${companyName} account has been suspended`,
    html: wrap(
      'Account suspended',
      `${p(`Hi ${escapeHtml(firstName)}, we're reaching out regarding your ${companyName} account.`)}
      ${errorBox(`<p style="color:#991b1b;margin:0;font-size:14px;line-height:1.6"><strong>Reason for suspension:</strong> ${reason || 'Policy violation'}</p>`)}
      ${p(`We take community safety seriously. If you believe this decision was made in error, you can submit a reactivation request — our team will review it within 48 hours.`)}
      ${muted(`Your data is preserved during suspension. Approved reactivations restore full access.`)}`,
      companyName,
    ),
    text: `Account Suspended\n\nHi ${firstName}, your ${companyName} account has been suspended.\nReason: ${reason || 'Policy violation'}\n\nSubmit a reactivation request if you believe this is an error.`,
  };
}

export function accountReactivationRejectedEmail(
  firstName: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  const message = 'We reviewed your account reactivation request and could not approve it. Your account status has not changed.';
  return {
    subject: `Update on your ${companyName} account request`,
    html: wrap('Account request update', p(`Hi ${escapeHtml(firstName)}, ${message}`), companyName),
    text: `Hi ${firstName}, ${message}`,
  };
}

export function accountReactivatedEmail(
  firstName: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `✅ Your ${companyName} account is active again`,
    html: wrap(
      `✅ Welcome back, ${firstName}`,
      `${successBox(`<p style="margin:0;color:#166534;font-size:15px;font-weight:600">✅ Your ${companyName} account has been fully reactivated, ${escapeHtml(firstName)}.</p>`)}
      ${p(`We're glad to have you back.`)}
      <div style="text-align:center;margin:24px 0">${btn(resolveAppUrl('/'), `Back to ${companyName}`)}</div>`,
      companyName,
    ),
    text: `Welcome back, ${firstName}! Your ${companyName} account access has been restored.`,
  };
}

export function confirmEmailChangeEmail(
  confirmLink: string,
  newEmail: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `Confirm your new ${companyName} email address`,
    html: wrap(
      'Confirm email change',
      `${p(`We received a request to change the email address on your <strong>${companyName}</strong> account to <strong>${escapeHtml(newEmail)}</strong>.`)}
      ${p(`Click the button below to confirm the new email address. Your current email stays active until you complete this confirmation. The link works for ${EMAIL_LINK_TTL_LABEL}, once.`)}
      <div style="text-align:center;margin:24px 0">${btn(confirmLink, 'Confirm New Email')}</div>
      ${warningBox('<p style="margin:0;color:#9a3412;font-size:13px">If you did not request this change, you can ignore this email and your account email will remain unchanged.</p>')}`,
      companyName,
    ),
    text: `Confirm your new ${companyName} email address\n\nConfirm this email change: ${confirmLink}\n\nThis link expires in ${EMAIL_LINK_TTL_LABEL} and is single-use. If you did not request it, ignore this email.`,
  };
}

export function passwordChangedSecurityAlertEmail(
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `${companyName} security alert: password changed`,
    html: wrap(
      'Password Changed',
      `${successBox('<p style="margin:0;color:#166534;font-size:14px;font-weight:600">Your password was updated successfully.</p>')}
      ${p("If this was you, no further action is needed. If this wasn't you, secure your account immediately by resetting your password and reviewing recent sessions.")}
      <div style="text-align:center;margin:24px 0">${btn(resolveAppUrl('/settings?tab=account-security'), 'Review Account Security')}</div>`,
      companyName,
    ),
    text: `Your ${companyName} password was changed.\n\nIf this wasn't you, secure your account immediately: ${resolveAppUrl('/settings?tab=account-security')}`,
  };
}

export function emailChangedSecurityAlertEmail(
  previousEmail: string,
  newEmail: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `${companyName} security alert: email address changed`,
    html: wrap(
      'Email address changed',
      `${infoBox(`<p style="margin:0;color:${BRAND_PRIMARY};font-size:14px">Your account email was changed from <strong>${escapeHtml(previousEmail)}</strong> to <strong>${escapeHtml(newEmail)}</strong>.</p>`)}
      ${p("If this was you, you're all set. If this wasn't you, secure your account immediately and contact support.")}`,
      companyName,
    ),
    text: `Your ${companyName} account email changed from ${previousEmail} to ${newEmail}. If this wasn't you, secure your account immediately.`,
  };
}

export function emailChangeRequestedSecurityAlertEmail(
  currentEmail: string,
  requestedEmail: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  const safeCurrent = escapeHtml(currentEmail);
  const safeRequested = escapeHtml(requestedEmail);
  const resetUrl = resolveAppUrl('/forgot-password');
  const securityUrl = resolveAppUrl('/settings?tab=account-security');
  return {
    subject: `${companyName} security alert: email change requested`,
    html: wrap(
      'Email change requested',
      `${infoBox(`<p style="margin:0;color:${BRAND_PRIMARY};font-size:14px">Someone signed in to your account asked to change its email from <strong>${safeCurrent}</strong> to <strong>${safeRequested}</strong>.</p>`)}
      ${p(`<strong>Your email has not changed.</strong> The change only happens if the link sent to the new address is opened within ${EMAIL_LINK_TTL_LABEL}.`)}
      ${p('If this was you, there is nothing more to do here.')}
      ${warningBox(`<p style="margin:0;color:#9a3412;font-size:13px">If this was not you, reset your password now. A password reset cancels the pending change and signs out every device.</p>`)}
      <div style="text-align:center;margin:24px 0">${btn(resetUrl, 'Reset Password')}</div>
      ${muted(`You can also review signed-in devices in account security: ${escapeHtml(securityUrl)}`)}`,
      companyName,
    ),
    text: `${companyName} security alert: email change requested\n\nSomeone signed in to your account asked to change its email from ${currentEmail} to ${requestedEmail}.\n\nYour email has not changed. It only changes if the link sent to the new address is opened within ${EMAIL_LINK_TTL_LABEL}.\n\nIf this was not you, reset your password now: ${resetUrl}\nA password reset cancels the pending change and signs out every device.\n\nReview signed-in devices: ${securityUrl}`,
  };
}


export function collectionPublishedEmail(
  brandName: string,
  designTitle: string,
  designUrl: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);

  return {
    subject: `🎨 "${designTitle}" is live on ${companyName}!`,
    html: wrap(
      '🎨 Your design is live',
      `${successBox(`<p style="margin:0;color:#166534;font-size:15px;font-weight:600">🎨 <strong>${escapeHtml(designTitle)}</strong> is now published and visible to the ${companyName} community!</p>`)}
      ${p(`<strong>${escapeHtml(brandName)}</strong>, your latest work is ready for people to discover, save and discuss.`)}
      ${p(`Help people discover it:`)}
      <ul style="color:${TEXT_SECONDARY};line-height:1.9;padding-left:22px;margin:0 0 16px;font-size:14px">
        <li>📲 Share the design link on your socials and stories</li>
        <li>🏷️ Add relevant tags and categories</li>
        <li>💬 Join the conversation in the comments</li>
        <li>📸 Add other photo angles if available</li>
      </ul>
      <div style="text-align:center;margin:24px 0">${btn(designUrl, 'View My Live Design')}</div>
      ${muted(`Keep sharing the work you are proud of.`)}`,
      companyName,
      `This notification was sent because you published a design on your ${companyName} brand account.`,
    ),
    text: `"${designTitle}" is now live on ${companyName}!\n\nGreat work, ${brandName}. View your design here:\n${toEmailHref(designUrl)}`,
  };
}


export function disputeResolvedEmail(
  disputeId: string,
  resolution: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `✅ Dispute #${disputeId.slice(0, 8)} has been resolved`,
    html: wrap(
      '✅ Dispute resolved',
      `${p(`A dispute you were involved in on ${companyName} has been closed and a resolution has been reached.`)}
      ${successBox(`<p style="color:#166534;margin:0;font-size:14px;line-height:1.6"><strong>Resolution:</strong> ${escapeHtml(resolution)}</p>`)}
      ${p(`If you have questions about this outcome or believe the decision needs review, please reply to this email — our team is here to help.`)}`,
      companyName,
    ),
    text: `Dispute Resolved\n\nDispute #${disputeId.slice(0, 8)} has been resolved.\nResolution: ${resolution}`,
  };
}

export function payoutProcessedEmail(
  amount: string,
  currency: string,
  status: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  const isSuccess =
    status.toLowerCase() === 'processed' || status.toLowerCase() === 'success';

  return {
    subject: isSuccess
      ? `💸 Your ${companyName} payout of ${currency} ${amount} is on the way`
      : `Payout update: ${currency} ${amount} — ${status}`,
    html: wrap(
      isSuccess ? '💸 Payout sent' : 'Payout update',
      isSuccess
        ? `${successBox(`<p style="margin:0;color:#166534;font-size:15px;font-weight:600">💸 ${currency} ${amount} is on its way to your account!</p>`)}
          ${p(`Your payout has been processed and is headed to your registered payout account. Depending on your bank, funds typically arrive within <strong>1–3 business days</strong>.`)}
          <div style="text-align:center;margin:24px 0">${btn(resolveAppUrl('/store/payouts'), 'View Payout History')}</div>`
        : `${p(`Your payout of <strong>${currency} ${amount}</strong> has a status update: <strong>${status}</strong>.`)}
          ${infoBox(`<p style="margin:0;color:${BRAND_PRIMARY};font-size:13px">If you have questions about this payout, check your payout history or contact support.</p>`)}
          <div style="text-align:center;margin:24px 0">${btn(resolveAppUrl('/store/payouts'), 'View Payout Details')}</div>`,
      companyName,
    ),
    text: `Payout Update\n\n${currency} ${amount} — ${status}.\n\nView payout history: ${resolveAppUrl('/store/payouts')}`,
  };
}


export function adminEmailChangeOtpEmail(
  otp: string,
  newEmail: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `${companyName} admin email verification code`,
    html: wrap(
      'Admin email verification',
      `${p(`You requested an email address change on your <strong>${companyName}</strong> admin account. Use the code below to verify ownership of <strong>${escapeHtml(newEmail)}</strong>.`)}
      <div style="text-align:center;margin:28px 0">
        <div style="display:inline-block;background:#f5f3ff;border:2px dashed ${BRAND_PRIMARY};border-radius:12px;padding:18px 36px">
          <span style="font-size:36px;font-weight:700;letter-spacing:10px;color:${BRAND_PRIMARY};font-family:monospace">${otp}</span>
        </div>
        <p style="color:${TEXT_MUTED};font-size:13px;margin:10px 0 0">Expires in 10 minutes · Single use</p>
      </div>
      ${warningBox(`<p style="margin:0;color:#9a3412;font-size:13px">If you did not request this, someone may be attempting to change your admin email. Do not share this code.</p>`)}`,
      companyName,
    ),
    text: `Admin Email Verification\n\nYour verification code: ${otp}\n\nThis code expires in 10 minutes. Do not share it.`,
  };
}

export function adminEmailChangeApprovedEmail(
  newEmail: string,
  oldEmail: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `${companyName} admin email updated`,
    html: wrap(
      'Email address updated',
      `${p(`Your admin account email address has been successfully updated.`)}
      ${infoBox(`<p style="margin:0;color:${BRAND_PRIMARY};font-size:14px">
        <strong>Previous email:</strong> ${escapeHtml(oldEmail)}<br>
        <strong>New email:</strong> ${escapeHtml(newEmail)}
      </p>`)}
      ${p(`You will now log in using <strong>${escapeHtml(newEmail)}</strong>. This email is your new contact address for all admin communications.`)}
      ${warningBox(`<p style="margin:0;color:#9a3412;font-size:13px">If you did not authorise this change, contact a Super Admin immediately.</p>`)}`,
      companyName,
    ),
    text: `Email Address Updated\n\nYour admin account email has been updated.\nPrevious: ${oldEmail}\nNew: ${newEmail}\n\nIf you did not authorise this, contact a Super Admin immediately.`,
  };
}

export function adminEmailChangeRejectedEmail(
  requestedEmail: string,
  reason: string,
  appName: string,
): EmailContent {
  const companyName = normalizeCompanyName(appName);
  return {
    subject: `${companyName} admin email change not approved`,
    html: wrap(
      'Email change request rejected',
      `${p(`Your request to update your admin account email to <strong>${escapeHtml(requestedEmail)}</strong> was reviewed and not approved.`)}
      ${reason ? errorBox(`<p style="margin:0;color:#991b1b;font-size:14px"><strong>Reason:</strong> ${escapeHtml(reason)}</p>`) : ''}
      ${p(`If you believe this is an error or need further assistance, please contact your Super Admin.`)}`,
      companyName,
    ),
    text: `Email Change Request Rejected\n\nYour request to change your admin email to ${requestedEmail} was not approved.${reason ? `\n\nReason: ${reason}` : ''}\n\nContact your Super Admin for assistance.`,
  };
}
