CREATE TYPE "PasswordResetPurpose" AS ENUM ('REGULAR', 'ADMIN');

ALTER TABLE "PasswordResetToken"
ADD COLUMN "purpose" "PasswordResetPurpose",
ADD COLUMN "issuedEmailDigest" TEXT,
ADD COLUMN "issuedRole" "Role",
ADD COLUMN "issuedAuthVersion" INTEGER;
