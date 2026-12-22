import { NotificationType } from '@prisma/client';

export const PUSH_CHANNEL_IDS = {
  default: 'default',
  messages: 'messages',
  orders: 'orders',
  social: 'social',
  commerce: 'commerce',
  system: 'system',
} as const;

export type PushChannelId = (typeof PUSH_CHANNEL_IDS)[keyof typeof PUSH_CHANNEL_IDS];

export type PushPresentation = {
  channelId: PushChannelId;
  title: string;
  hiddenBody: string;
  isFallback?: boolean;
};

const SECURITY_TYPES = new Set<string>([
  'LOGIN',
  'LOGOUT',
  'LOGOUT_ALL',
]);

const SIGNUP_PRESENTATION: Record<string, { title: string; hiddenBody: string }> = {
  SIGNUP: {
    title: 'Welcome to ARU 👋',
    hiddenBody: 'Aru 👋 Your account is ready.',
  },
  VERIFY_EMAIL: {
    title: 'Verify your email ✉️',
    hiddenBody: 'Aru 👋 Verify your email to finish setting up.',
  },
  EMAIL_VERIFIED: {
    title: 'Email verified ✅',
    hiddenBody: 'Aru 🎉 Your email is verified.',
  },
};

const CONTENT_REVIEW_PRESENTATION: Record<
  string,
  { title: string; hiddenBody: string }
> = {
  CONTENT_SUBMITTED_FOR_REVIEW: {
    title: 'Sent for review 📝',
    hiddenBody: 'Aru 👋 Your upload is in review. We’ll tell you when it’s live.',
  },
  CONTENT_RESUBMITTED: {
    title: 'Back in review 📝',
    hiddenBody: 'Aru 👋 Your update is back in review.',
  },
  CONTENT_CHANGES_REQUESTED: {
    title: 'Changes requested ✏️',
    hiddenBody: 'Aru 👋 A few changes were requested on one of your uploads.',
  },
  CONTENT_REVIEW_APPROVED: {
    title: 'Approved 🎉',
    hiddenBody: 'Aru 👋 One of your uploads was approved.',
  },
  CONTENT_PUBLISHED: {
    title: 'Live now 🎉',
    hiddenBody: 'Aru 👋 One of your uploads is live.',
  },
  CONTENT_REVIEW_REJECTED: {
    title: 'Not approved this time',
    hiddenBody: 'Aru 👋 One of your uploads needs another look.',
  },
  CONTENT_REVIEW_FAILED: {
    title: 'Needs a retry',
    hiddenBody: 'Aru 👋 We couldn’t finish checking one of your uploads.',
  },
  CONTENT_PUBLISH_FAILED: {
    title: 'Needs a retry',
    hiddenBody: 'Aru 👋 We couldn’t finish publishing one of your uploads.',
  },
};

const VERIFICATION_PRESENTATION: Record<
  string,
  { title: string; hiddenBody: string }
> = {
  VERIFICATION_SUBMITTED: {
    title: 'Verification submitted 📝',
    hiddenBody:
      'Aru 👋 Your verification request is in. We’ll tell you when review starts.',
  },
  VERIFICATION_IN_REVIEW: {
    title: 'Verification in review 🔎',
    hiddenBody:
      'Aru 👋 Your brand documents are being reviewed. We’ll tell you the outcome.',
  },
  VERIFICATION_INFO_REQUESTED: {
    title: 'More information needed 📎',
    hiddenBody:
      'Aru 👋 Your verification needs a little more information. Open ARU to see what to add.',
  },
  VERIFICATION_INFO_RESUBMITTED: {
    title: 'Verification updated 📎',
    hiddenBody: 'Aru 👋 A brand sent the verification updates you asked for.',
  },
  VERIFICATION_PHYSICAL_REQUIRED: {
    title: 'Documents approved 🎉',
    hiddenBody:
      'Aru 🎉 Your brand documents are approved. Last step: a short verification visit — we’ll send you times to choose from.',
  },
  VERIFICATION_APPROVED: {
    title: 'Verification approved 🎉',
    hiddenBody: 'Aru 🎉 Your brand verification is approved.',
  },
  VERIFICATION_VISIT_PROPOSED: {
    title: 'Pick a time 📅',
    hiddenBody:
      'Aru 👋 Times for your verification are ready. Open ARU to choose one.',
  },
  VERIFICATION_VISIT_CONFIRMED: {
    title: 'Verification booked 📅',
    hiddenBody:
      'Aru 👋 A verification appointment is booked. Open ARU for the time.',
  },
  VERIFICATION_VISIT_RESCHEDULE_REQUESTED: {
    title: 'New time requested 📅',
    hiddenBody:
      'Aru 👋 A brand could not make the offered verification times.',
  },
  VERIFICATION_VISIT_RESCHEDULE_ACCEPTED: {
    title: 'Visit time confirmed 📅',
    hiddenBody: 'Aru 👋 Your new verification visit time is confirmed.',
  },
  VERIFICATION_VISIT_RESCHEDULE_DECLINED: {
    title: 'Visit postponed',
    hiddenBody:
      'Aru 👋 Your verification visit is postponed. New times will be offered.',
  },
  VERIFICATION_VISIT_DECLINED: {
    title: 'Verification declined',
    hiddenBody:
      'Aru 👋 A verification was declined, so this attempt has ended.',
  },
  VERIFICATION_VISIT_REMINDER: {
    title: 'Verification coming up 📅',
    hiddenBody:
      'Aru 👋 A verification appointment is coming up. Open ARU for the time.',
  },
  VERIFICATION_VISIT_RESPONSE_DUE: {
    title: 'Visit needs your answer 📅',
    hiddenBody: 'Aru 👋 A verification visit is waiting on your answer.',
  },
  VERIFICATION_VISIT_OVERDUE: {
    title: 'Visit outcome missing',
    hiddenBody:
      'Aru 👋 A verification visit has passed with no outcome recorded.',
  },
  VERIFICATION_VISIT_ASSIGNED: {
    title: 'Visit assigned 🧭',
    hiddenBody: 'Aru 👋 A verification visit was assigned to you.',
  },
  VERIFICATION_VISIT_UNASSIGNED: {
    title: 'Visit reassigned 🧭',
    hiddenBody: 'Aru 👋 A verification visit is no longer assigned to you.',
  },
  VERIFICATION_VISIT_WITHDRAWN: {
    title: 'Verification time withdrawn 📅',
    hiddenBody:
      'Aru 👋 Your verification time was withdrawn. New times will be offered in ARU.',
  },
  VERIFICATION_VIDEO_CALL_REQUESTED: {
    title: 'Video call requested 🎥',
    hiddenBody:
      'Aru 👋 A brand asked for a video call instead of a visit. Send call times with a link.',
  },
  VERIFICATION_PHYSICAL_PASSED: {
    title: 'You’re verified 🎉',
    hiddenBody: 'Aru 🎉 Your brand is verified.',
  },
  VERIFICATION_PHYSICAL_FAILED: {
    title: 'Visit didn’t pass',
    hiddenBody:
      'Aru 👋 Your verification visit didn’t pass. Open ARU to see why.',
  },
  VERIFICATION_REJECTED: {
    title: 'Verification not approved',
    hiddenBody:
      'Aru 👋 Your brand verification wasn’t approved this time. Open ARU to see why.',
  },
  VERIFICATION_CANCELLED: {
    title: 'Verification cancelled',
    hiddenBody: 'Aru 👋 Your verification request was cancelled.',
  },
  VERIFICATION_CANCELLED_ADMIN: {
    title: 'Verification withdrawn',
    hiddenBody: 'Aru 👋 A brand cancelled its verification request.',
  },
  VERIFICATION_COOLDOWN_EXPIRED: {
    title: 'Ready to apply again ✅',
    hiddenBody: 'Aru 👋 You can submit your brand verification again.',
  },
  VERIFICATION_NUDGE: {
    title: 'Get verified ✅',
    hiddenBody:
      'Aru 👋 Verifying your brand adds a stronger trust signal to your store.',
  },
  VERIFICATION_SLA_WARNING: {
    title: 'Review deadline close ⏳',
    hiddenBody: 'Aru 👋 A verification review is close to its deadline.',
  },
  VERIFICATION_SLA_BREACH: {
    title: 'Review deadline passed ⏳',
    hiddenBody: 'Aru 👋 A verification review has passed its deadline.',
  },
  VERIFICATION_REVIEW_DELAYED: {
    title: 'Review taking longer ⏳',
    hiddenBody:
      'Aru 👋 Your verification review is taking longer than expected. We’ll tell you the outcome.',
  },
};

export function getPushPresentation(
  type: NotificationType,
  payload?: Record<string, unknown> | null,
): PushPresentation {
  const value = String(type).toUpperCase();

  if (value === 'SIGNUP') {
    const action = typeof payload?.action === 'string' ? payload.action : 'SIGNUP';
    return {
      channelId: PUSH_CHANNEL_IDS.system,
      ...(SIGNUP_PRESENTATION[action] ?? SIGNUP_PRESENTATION.SIGNUP),
    };
  }

  const contentReview = CONTENT_REVIEW_PRESENTATION[value];
  if (contentReview) {
    return { channelId: PUSH_CHANNEL_IDS.system, ...contentReview };
  }

  if (value.includes('MESSAGE')) {
    return {
      channelId: PUSH_CHANNEL_IDS.messages,
      title: 'New message 💬',
      hiddenBody: 'Aru 👋 You have a new message.',
    };
  }

  if (value === 'PAYMENT_STATUS_UPDATED') {
    return { channelId: PUSH_CHANNEL_IDS.orders, title: 'Payment update', hiddenBody: 'Open ARU to check your payment status.' };
  }

  if (value.startsWith('ORDER_') || value.startsWith('CUSTOM_ORDER_')) {
    return {
      channelId: PUSH_CHANNEL_IDS.orders,
      title: 'Order update 📦',
      hiddenBody: 'Aru 👋 There’s an update on one of your orders.',
    };
  }

  const verification = VERIFICATION_PRESENTATION[value];
  if (verification) {
    return { channelId: PUSH_CHANNEL_IDS.system, ...verification };
  }
  if (value.startsWith('VERIFICATION_')) {
    return {
      channelId: PUSH_CHANNEL_IDS.system,
      title: 'Verification update ✅',
      hiddenBody: 'Aru 👋 There’s news on your brand verification.',
    };
  }
  if (value.startsWith('SIZE_FIT_')) {
    return {
      channelId: PUSH_CHANNEL_IDS.system,
      title: 'Fit update 📐',
      hiddenBody: 'Aru 👋 There’s an update on your fit profile.',
    };
  }
  if (SECURITY_TYPES.has(value)) {
    return {
      channelId: PUSH_CHANNEL_IDS.system,
      title: 'Security alert 🔐',
      hiddenBody: 'Aru 👋 There was sign-in activity on your account.',
    };
  }
  if (value === 'ADMIN_ACTION') {
    return {
      channelId: PUSH_CHANNEL_IDS.system,
      title: 'Account update',
      hiddenBody: 'Aru 👋 There’s an update on your account.',
    };
  }
  if (value.startsWith('ADMIN_EMAIL_CHANGE_')) {
    return {
      channelId: PUSH_CHANNEL_IDS.system,
      title: 'Email change ✉️',
      hiddenBody: 'Aru 👋 There’s an update on your email change request.',
    };
  }
  if (value.startsWith('BRAND_BALANCE_')) {
    return {
      channelId: PUSH_CHANNEL_IDS.system,
      title: 'Balance update 💳',
      hiddenBody: 'Aru 👋 Your brand balance changed.',
    };
  }

  if (value === 'WISHLIST_PRODUCT_AVAILABLE') {
    return {
      channelId: PUSH_CHANNEL_IDS.commerce,
      title: 'Back in stock 🎉',
      hiddenBody: 'Aru 👋 Something on your wishlist is back.',
    };
  }
  if (value === 'WISHLIST_PRODUCT_UNAVAILABLE') {
    return {
      channelId: PUSH_CHANNEL_IDS.commerce,
      title: 'Wishlist update',
      hiddenBody: 'Aru 👋 Something on your wishlist changed.',
    };
  }
  if (value === 'BAG_ITEM_ADDED') {
    return {
      channelId: PUSH_CHANNEL_IDS.commerce,
      title: 'In your bag 🛍️',
      hiddenBody: 'Aru 👋 Your bag was updated.',
    };
  }
  if (value === 'BAG_CHECKOUT_REMINDER') {
    return {
      channelId: PUSH_CHANNEL_IDS.commerce,
      title: 'Your bag misses you 🛍️',
      hiddenBody: 'Aru 👋 Your bag is still waiting for you.',
    };
  }
  if (value === 'PRODUCT_UPLOAD') {
    return {
      channelId: PUSH_CHANNEL_IDS.commerce,
      title: 'New drop 🔥',
      hiddenBody: 'Aru 👋 A brand you follow just dropped a new piece.',
    };
  }
  if (value === 'ITEM_FEATURED' || value === 'FEATURED_AUTO_REMOVED') {
    return {
      channelId: PUSH_CHANNEL_IDS.commerce,
      title: 'Featured ⭐',
      hiddenBody: 'Aru 👋 There’s news about a featured spot.',
    };
  }

  if (value === 'THREAD') {
    return {
      channelId: PUSH_CHANNEL_IDS.social,
      title: 'New thread 🧵',
      hiddenBody: 'Aru 👋 Someone threaded your work.',
    };
  }
  if (value === 'COMMENT' || value.includes('REPLY')) {
    return {
      channelId: PUSH_CHANNEL_IDS.social,
      title: 'New comment 💬',
      hiddenBody: 'Aru 👋 You have a new comment.',
    };
  }
  if (value === 'FOLLOW') {
    return {
      channelId: PUSH_CHANNEL_IDS.social,
      title: 'New follower 🎉',
      hiddenBody: 'Aru 👋 You have a new follower.',
    };
  }
  if (value === 'TAG_MENTION') {
    return {
      channelId: PUSH_CHANNEL_IDS.social,
      title: 'You got a mention 👋',
      hiddenBody: 'Aru 👋 Someone mentioned you.',
    };
  }
  if (value === 'PATCH' || value.startsWith('BRAND_PATCH_')) {
    return {
      channelId: PUSH_CHANNEL_IDS.social,
      title: 'Patch update 🧵',
      hiddenBody: 'Aru 👋 There’s a new patch update.',
    };
  }
  if (value.startsWith('REVIEW_')) {
    return {
      channelId: PUSH_CHANNEL_IDS.social,
      title: 'Review update ⭐',
      hiddenBody: 'Aru 👋 There’s an update on a review.',
    };
  }
  if (
    value.startsWith('COLLECTION') ||
    value.startsWith('PRIVATE_ACCESS_') ||
    value.startsWith('CONTRIBUTION')
  ) {
    return {
      channelId: PUSH_CHANNEL_IDS.social,
      title: 'Collection update 🧵',
      hiddenBody: 'Aru 👋 There’s an update on a collection.',
    };
  }

  return {
    channelId: PUSH_CHANNEL_IDS.default,
    title: 'ARU',
    hiddenBody: 'Aru 👋 You have an update waiting in ARU.',
    isFallback: true,
  };
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

export function getPushCollapseId(
  type: NotificationType,
  payload: Record<string, any> | null,
  target: { id?: string | null } | null,
): string | undefined {
  const value = String(type).toUpperCase();

  if (value.includes('MESSAGE')) {
    const threadId =
      readString(payload?.threadId) ?? readString(payload?.conversationId);
    if (threadId) return `message:${threadId}`;
  }

  if (value.startsWith('ORDER_') || value.startsWith('CUSTOM_ORDER_')) {
    const orderId =
      readString(payload?.orderId) ?? readString(payload?.customOrderId);
    if (orderId) return `order:${orderId}`;
  }

  const targetId = readString(target?.id ?? null);
  if (targetId) return `target:${value}:${targetId}`;

  return undefined;
}
