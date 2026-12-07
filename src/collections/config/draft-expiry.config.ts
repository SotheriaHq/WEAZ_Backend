
export const DRAFT_EXPIRY_CONFIG = {
  DRAFT_TTL_DAYS: parseInt(process.env.DRAFT_TTL_DAYS || '30', 10),

  FIRST_WARNING_DAYS_BEFORE_EXPIRY: parseInt(
    process.env.DRAFT_WARNING_DAYS_FIRST || '7',
    10,
  ),

  FINAL_WARNING_DAYS_BEFORE_EXPIRY: parseInt(
    process.env.DRAFT_WARNING_DAYS_FINAL || '1',
    10,
  ),

  PRESIGN_TTL_HOURS: parseInt(process.env.PRESIGN_TTL_HOURS || '24', 10),

  CLEANUP_BATCH_SIZE: parseInt(
    process.env.DRAFT_CLEANUP_BATCH_SIZE || '100',
    10,
  ),

  CLEANUP_ENABLED: process.env.DRAFT_CLEANUP_ENABLED !== 'false',

  WARNINGS_ENABLED: process.env.DRAFT_WARNINGS_ENABLED !== 'false',
};

export const getDraftExpiryDate = (lastActivityAt: Date): Date => {
  return new Date(
    lastActivityAt.getTime() +
      DRAFT_EXPIRY_CONFIG.DRAFT_TTL_DAYS * 24 * 60 * 60 * 1000,
  );
};

export const getFirstWarningDate = (lastActivityAt: Date): Date => {
  const daysUntilFirstWarning =
    DRAFT_EXPIRY_CONFIG.DRAFT_TTL_DAYS -
    DRAFT_EXPIRY_CONFIG.FIRST_WARNING_DAYS_BEFORE_EXPIRY;
  return new Date(
    lastActivityAt.getTime() + daysUntilFirstWarning * 24 * 60 * 60 * 1000,
  );
};

export const getFinalWarningDate = (lastActivityAt: Date): Date => {
  const daysUntilFinalWarning =
    DRAFT_EXPIRY_CONFIG.DRAFT_TTL_DAYS -
    DRAFT_EXPIRY_CONFIG.FINAL_WARNING_DAYS_BEFORE_EXPIRY;
  return new Date(
    lastActivityAt.getTime() + daysUntilFinalWarning * 24 * 60 * 60 * 1000,
  );
};

export const isExpired = (lastActivityAt: Date, now?: Date): boolean => {
  const effective = now ?? new Date();
  return effective >= getDraftExpiryDate(lastActivityAt);
};

export const getDaysUntilExpiry = (lastActivityAt: Date, now?: Date): number => {
  const effective = now ?? new Date();
  const expiry = getDraftExpiryDate(lastActivityAt);
  const diffMs = expiry.getTime() - effective.getTime();
  return Math.max(0, Math.ceil(diffMs / (24 * 60 * 60 * 1000)));
};

export default DRAFT_EXPIRY_CONFIG;
