ALTER TABLE "User"
ADD COLUMN "emailVerificationFallbackCode" TEXT,
ADD COLUMN "emailVerificationProofAuthVersion" INTEGER;

CREATE UNIQUE INDEX "User_emailVerificationFallbackCode_key"
ON "User"("emailVerificationFallbackCode");
