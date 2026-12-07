ALTER TABLE "Brand"
  ADD COLUMN "verificationLetterSignedAt" TIMESTAMP(3),
  ADD COLUMN "verificationLetterSignatureMethod" "VerificationSignatureMethod";
