BEGIN;
CREATE TABLE "IdentityCustomer" (
 id uuid PRIMARY KEY, subject uuid NOT NULL REFERENCES "User"("_id") ON DELETE CASCADE,
 provider text NOT NULL CHECK(provider='PAYSTACK'), merchant text NOT NULL,
 environment text NOT NULL CHECK(environment='test'), code text, "providerId" text,
 UNIQUE(subject, provider, merchant, environment), UNIQUE(provider, merchant, environment, code), UNIQUE(provider, merchant, environment, "providerId")
);
CREATE UNIQUE INDEX "BrandVerificationAttempt_id_brandId_key" ON "BrandVerificationAttempt"("_id","brandId");
CREATE TABLE "BrandIdentityApplicant" (
 "applicationId" uuid PRIMARY KEY REFERENCES "BrandVerificationAttempt"("_id") ON DELETE CASCADE,
 subject uuid NOT NULL REFERENCES "User"("_id") ON DELETE CASCADE,
 "nominatedBy" uuid NOT NULL REFERENCES "User"("_id") ON DELETE CASCADE,
 capacity text NOT NULL CHECK(capacity IN ('LEGAL_OWNER','DIRECTOR','AUTHORIZED_REPRESENTATIVE')),
 "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE "BrandIdentityCheck" (
 id uuid PRIMARY KEY, "brandId" uuid NOT NULL REFERENCES "Brand"("_id") ON DELETE CASCADE,
 "applicationId" uuid NOT NULL,
 "customerId" uuid NOT NULL REFERENCES "IdentityCustomer"(id) ON DELETE CASCADE,
 capacity text NOT NULL, revision text NOT NULL, policy text NOT NULL,
 purpose text NOT NULL, "consentVersion" text NOT NULL, "consentedAt" timestamptz NOT NULL DEFAULT now(),
 "withdrawnAt" timestamptz, "createdAt" timestamptz NOT NULL DEFAULT now(), deadline timestamptz NOT NULL,
 "expiresAt" timestamptz, "deleteAfter" timestamptz NOT NULL, "verifiedAt" timestamptz,
 state text NOT NULL CHECK(state IN ('CREATED','PENDING','VERIFIED','FAILED','UNKNOWN','REVIEW','SUPERSEDED')),
 reason text, attributes jsonb NOT NULL DEFAULT '{}', "inputKey" text NOT NULL,
 FOREIGN KEY ("applicationId","brandId") REFERENCES "BrandVerificationAttempt"("_id","brandId") ON DELETE CASCADE
);
CREATE UNIQUE INDEX "BrandIdentityCheck_current" ON "BrandIdentityCheck"("applicationId","customerId") WHERE state <> 'SUPERSEDED';
CREATE UNIQUE INDEX "BrandIdentityCheck_submitting" ON "BrandIdentityCheck"("customerId") WHERE state IN ('CREATED','PENDING','UNKNOWN');
CREATE INDEX "BrandIdentityCheck_expiry" ON "BrandIdentityCheck"("deleteAfter");
CREATE TABLE "IdentityEventReceipt" (
 digest text PRIMARY KEY, merchant text NOT NULL, environment text NOT NULL CHECK(environment='test'),
 "customerId" uuid REFERENCES "IdentityCustomer"(id) ON DELETE SET NULL,
 "attemptId" uuid REFERENCES "BrandIdentityCheck"(id) ON DELETE SET NULL,
 outcome text NOT NULL, disposition text NOT NULL, "receivedAt" timestamptz NOT NULL DEFAULT now(), "deleteAfter" timestamptz NOT NULL
);
COMMIT;
