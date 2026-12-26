export const ADMIN_PERMISSIONS = {
  DASHBOARD_READ: 'dashboard.read',

  USERS_READ: 'users.read',
  USERS_UPDATE: 'users.update',
  USERS_DEACTIVATE: 'users.deactivate',
  USERS_ROLE_ASSIGN_ADMIN: 'users.role.assign_admin',
  USERS_ROLE_ASSIGN_USER: 'users.role.assign_user',
  USERS_DATA_EXPORT: 'users.data_export',
  USERS_DATA_WIPE: 'users.data_wipe',
  USERS_MFA_RECOVER: 'users.mfa_recover',

  BRANDS_READ: 'brands.read',
  BRANDS_VERIFY: 'brands.verify',
  BRANDS_SUSPEND: 'brands.suspend',

  VERIFICATION_PHYSICAL_READ: 'verification.physical.read',
  VERIFICATION_PHYSICAL_CLAIM: 'verification.physical.claim',
  VERIFICATION_PHYSICAL_ASSIGN: 'verification.physical.assign',
  VERIFICATION_PHYSICAL_SCHEDULE: 'verification.physical.schedule',
  VERIFICATION_PHYSICAL_DECIDE: 'verification.physical.decide',
  BRANDS_STORE_READ: 'brands.store_read',
  BRANDS_STORE_VERIFY: 'brands.store_verify',
  BRANDS_STORE_OVERRIDE: 'brands.store_override',

  PRODUCTS_READ: 'products.read',
  PRODUCTS_MODERATE: 'products.moderate',
  COLLECTIONS_READ: 'collections.read',
  COLLECTIONS_MODERATE: 'collections.moderate',
  CONTENT_REVIEW_READ: 'contentReview.read',
  CONTENT_REVIEW_MANAGE: 'contentReview.manage',
  CONTENT_AUTO_PUBLISH_MANAGE: 'contentReview.autoPublish.manage',

  FEATURED_MANAGE: 'featured.manage',
  SPONSORSHIP_READ: 'sponsorship.read',
  SPONSORSHIP_MANAGE: 'sponsorship.manage',
  SPONSORSHIP_APPROVE: 'sponsorship.approve',

  TAXONOMY_READ: 'taxonomy.read',
  TAXONOMY_WRITE: 'taxonomy.write',
  TAXONOMY_SUGGESTIONS_MODERATE: 'taxonomy.suggestions.moderate',
  TAGS_READ: 'tags.read',
  TAGS_MODERATE: 'tags.moderate',

  MEASUREMENTS_READ: 'measurements.read',
  MEASUREMENTS_REVIEW: 'measurements.review',

  PAYOUTS_READ: 'payouts.read',
  PAYOUTS_PROCESS: 'payouts.process',
  PAYMENTS_SIMULATE: 'payments.simulate',
  PAYMENTS_RUNTIME_READ: 'payments.runtime_read',
  /** Release a custom order's released money frozen by an open dispute. */
  FINANCE_DISPUTE_FUNDS_RELEASE: 'finance.dispute_funds.release',

  DISPUTES_READ: 'disputes.read',
  DISPUTES_CLAIM: 'disputes.claim',
  DISPUTES_RESOLVE: 'disputes.resolve',
  DISPUTES_REFUND: 'disputes.refund',
  DISPUTES_HANDOVER_REQUEST: 'disputes.handover.request',
  DISPUTES_HANDOVER_APPROVE: 'disputes.handover.approve',

  MODERATION_READ: 'moderation.read',
  MODERATION_WRITE: 'moderation.write',
  MESSAGING_READ: 'messaging.read',
  MESSAGING_MODERATE: 'messaging.moderate',

  AUDIT_READ: 'audit.read',
  ALERTS_READ: 'alerts.read',
  ALERTS_MANAGE: 'alerts.manage',
  NOTIFICATIONS_SEND: 'notifications.send',

  MARKET_GOVERNANCE_READ: 'market.governance.read',
  MARKET_GOVERNANCE_WRITE: 'market.governance.write',
  MARKET_GOVERNANCE_RELEASE: 'market.governance.release',
  MARKET_RANKING_FORMULA_WRITE: 'market.ranking.formula.write',
  MARKET_RANKING_ROLLBACK: 'market.ranking.rollback',
  MARKET_SUGGESTIONS_WRITE: 'market.suggestions.write',

  SYSTEM_SETTINGS_WRITE: 'system.settings.write',
  SYSTEM_SLA_READ: 'system.sla.read',
  SYSTEM_SLA_WRITE: 'system.sla.write',
  SYSTEM_DATA_RETENTION_WRITE: 'system.data_retention.write',
  SYSTEM_FEATURE_FLAGS_WRITE: 'system.feature_flags.write',
  ADMIN_EMAIL_CHANGE: 'admin.email_change',
  PERMISSIONS_MANAGE: 'permissions.manage',
} as const;

export type AdminPermissionCode =
  (typeof ADMIN_PERMISSIONS)[keyof typeof ADMIN_PERMISSIONS];

export const ALL_PERMISSION_CODES = Object.values(
  ADMIN_PERMISSIONS,
) as AdminPermissionCode[];

export const SUPERADMIN_ONLY_PERMISSIONS: AdminPermissionCode[] = [
  ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_ASSIGN,
  ADMIN_PERMISSIONS.USERS_ROLE_ASSIGN_ADMIN,
  ADMIN_PERMISSIONS.USERS_ROLE_ASSIGN_USER,
  ADMIN_PERMISSIONS.USERS_DATA_WIPE,
  ADMIN_PERMISSIONS.SYSTEM_SETTINGS_WRITE,
  ADMIN_PERMISSIONS.SYSTEM_SLA_WRITE,
  ADMIN_PERMISSIONS.SYSTEM_DATA_RETENTION_WRITE,
  ADMIN_PERMISSIONS.SYSTEM_FEATURE_FLAGS_WRITE,
  ADMIN_PERMISSIONS.PERMISSIONS_MANAGE,
  ADMIN_PERMISSIONS.DISPUTES_HANDOVER_APPROVE,
  ADMIN_PERMISSIONS.SPONSORSHIP_APPROVE,
];

export const DEFAULT_ADMIN_PERMISSIONS: AdminPermissionCode[] =
  ALL_PERMISSION_CODES.filter(
    (code) =>
      !SUPERADMIN_ONLY_PERMISSIONS.includes(code) &&
      code !== ADMIN_PERMISSIONS.USERS_MFA_RECOVER &&
      code !== ADMIN_PERMISSIONS.FINANCE_DISPUTE_FUNDS_RELEASE &&
      code !== ADMIN_PERMISSIONS.SPONSORSHIP_READ &&
      code !== ADMIN_PERMISSIONS.SPONSORSHIP_MANAGE,
  );

export const BASELINE_ADMIN_PERMISSIONS: AdminPermissionCode[] = [
  ADMIN_PERMISSIONS.DASHBOARD_READ,
];
