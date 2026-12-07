ALTER TABLE "User"
ADD COLUMN "themePreference" TEXT NOT NULL DEFAULT 'system';

ALTER TABLE "User"
ADD CONSTRAINT "User_themePreference_check"
CHECK ("themePreference" IN ('light', 'dark', 'system'));
