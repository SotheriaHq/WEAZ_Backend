CREATE TABLE "ScopedSitPilotOperatorLease" (
    "id" UUID PRIMARY KEY,
    "operatorId" UUID NOT NULL UNIQUE REFERENCES "User"("_id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "issuerId" UUID NOT NULL REFERENCES "User"("_id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "shopperId" UUID NOT NULL,
    "sellerId" UUID NOT NULL,
    "sellerOwnerId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "destinationId" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "issuerAuthVersion" INTEGER NOT NULL,
    "issuerFactorDigest" TEXT NOT NULL,
    "operatorAuthVersion" INTEGER,
    "operatorFactorDigest" TEXT,
    "operatorSessionId" UUID,
    "issuedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "activatedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "boundPermitId" UUID UNIQUE REFERENCES "StandardDeliveryPilotPermit"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ScopedPilot_distinct_authority" CHECK ("operatorId" <> "issuerId" AND "operatorId" NOT IN ("shopperId", "sellerOwnerId") AND "issuerId" NOT IN ("shopperId", "sellerOwnerId")),
    CONSTRAINT "ScopedPilot_valid_window" CHECK ("expiresAt" > "issuedAt" AND "expiresAt" <= "issuedAt" + INTERVAL '2 hours'),
    CONSTRAINT "ScopedPilot_valid_scope" CHECK ("destinationId" = 'ng-la' AND length("merchantId") > 0 AND "issuerAuthVersion" >= 0 AND "issuerFactorDigest" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "ScopedPilot_valid_activation" CHECK (("activatedAt" IS NULL AND "operatorAuthVersion" IS NULL AND "operatorFactorDigest" IS NULL AND "operatorSessionId" IS NULL AND "boundPermitId" IS NULL) OR ("activatedAt" IS NOT NULL AND "activatedAt" >= "issuedAt" AND "activatedAt" < "expiresAt" AND "operatorAuthVersion" IS NOT NULL AND "operatorAuthVersion" >= 0 AND "operatorFactorDigest" IS NOT NULL AND "operatorFactorDigest" ~ '^[0-9a-f]{64}$' AND "operatorSessionId" IS NOT NULL)),
    CONSTRAINT "ScopedPilot_valid_revocation" CHECK ("revokedAt" IS NULL OR "revokedAt" >= "issuedAt")
);
CREATE INDEX "ScopedSitPilotOperatorLease_issuerId_expiresAt_idx" ON "ScopedSitPilotOperatorLease" ("issuerId", "expiresAt");

CREATE FUNCTION "prevent_scoped_pilot_lease_rewrite"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."activatedAt" IS NOT NULL OR NEW."operatorAuthVersion" IS NOT NULL OR NEW."operatorFactorDigest" IS NOT NULL OR NEW."operatorSessionId" IS NOT NULL OR NEW."boundPermitId" IS NOT NULL OR NEW."revokedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'New scoped operator marker must be pending';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Scoped operator marker must be retained';
  END IF;
  IF ROW(NEW."id", NEW."operatorId", NEW."issuerId", NEW."shopperId", NEW."sellerId", NEW."sellerOwnerId", NEW."variantId", NEW."destinationId", NEW."merchantId", NEW."issuerAuthVersion", NEW."issuerFactorDigest", NEW."issuedAt", NEW."expiresAt")
       IS DISTINCT FROM ROW(OLD."id", OLD."operatorId", OLD."issuerId", OLD."shopperId", OLD."sellerId", OLD."sellerOwnerId", OLD."variantId", OLD."destinationId", OLD."merchantId", OLD."issuerAuthVersion", OLD."issuerFactorDigest", OLD."issuedAt", OLD."expiresAt")
     OR (OLD."activatedAt" IS NOT NULL AND ROW(NEW."activatedAt", NEW."operatorAuthVersion", NEW."operatorFactorDigest", NEW."operatorSessionId") IS DISTINCT FROM ROW(OLD."activatedAt", OLD."operatorAuthVersion", OLD."operatorFactorDigest", OLD."operatorSessionId"))
     OR (OLD."boundPermitId" IS NOT NULL AND NEW."boundPermitId" IS DISTINCT FROM OLD."boundPermitId")
     OR (OLD."revokedAt" IS NOT NULL AND NEW IS DISTINCT FROM OLD)
     OR (OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS NULL)
     OR (NEW."revokedAt" IS NOT NULL AND ROW(NEW."activatedAt", NEW."operatorAuthVersion", NEW."operatorFactorDigest", NEW."operatorSessionId", NEW."boundPermitId") IS DISTINCT FROM ROW(OLD."activatedAt", OLD."operatorAuthVersion", OLD."operatorFactorDigest", OLD."operatorSessionId", OLD."boundPermitId"))
  THEN
    RAISE EXCEPTION 'Scoped operator lease evidence cannot be rewritten';
  END IF;
  IF OLD."activatedAt" IS NULL AND NEW."activatedAt" IS NOT NULL AND
     (NEW."expiresAt" <= clock_timestamp() OR NEW."activatedAt" > clock_timestamp()) THEN
    RAISE EXCEPTION 'Scoped operator lease expired or not yet active';
  END IF;
  IF OLD."boundPermitId" IS NULL AND NEW."boundPermitId" IS NOT NULL THEN
    IF NEW."expiresAt" <= clock_timestamp() OR NEW."activatedAt" IS NULL OR NOT EXISTS (
      SELECT 1 FROM "StandardDeliveryPilotPermit" p WHERE p."id" = NEW."boundPermitId"
      AND p."issuedById" = NEW."operatorId" AND p."issuedByAuthVersion" = NEW."operatorAuthVersion"
      AND p."shopperId" = NEW."shopperId" AND p."sellerId" = NEW."sellerId"
      AND p."sellerOwnerId" = NEW."sellerOwnerId" AND p."variantId" = NEW."variantId"
      AND p."merchant" = NEW."merchantId" AND p."expiresAt" <= NEW."expiresAt"
      AND p."revokedAt" IS NULL
    ) THEN
      RAISE EXCEPTION 'Permit does not match current scoped operator evidence';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ScopedPilot_immutable_evidence" BEFORE INSERT OR UPDATE OR DELETE ON "ScopedSitPilotOperatorLease"
  FOR EACH ROW EXECUTE FUNCTION "prevent_scoped_pilot_lease_rewrite"();
),
    CONSTRAINT "ScopedPilot_valid_activation" CHECK (("activatedAt" IS NULL AND "operatorAuthVersion" IS NULL AND "boundPermitId" IS NULL) OR ("activatedAt" IS NOT NULL AND "activatedAt" >= "issuedAt" AND "activatedAt" < "expiresAt" AND "operatorAuthVersion" IS NOT NULL AND "operatorAuthVersion" >= 0)),
    CONSTRAINT "ScopedPilot_valid_revocation" CHECK ("revokedAt" IS NULL OR "revokedAt" >= "issuedAt")
);
CREATE INDEX "ScopedSitPilotOperatorLease_issuerId_expiresAt_idx" ON "ScopedSitPilotOperatorLease" ("issuerId", "expiresAt");

CREATE FUNCTION "prevent_scoped_pilot_lease_rewrite"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."activatedAt" IS NOT NULL OR NEW."operatorAuthVersion" IS NOT NULL OR NEW."boundPermitId" IS NOT NULL OR NEW."revokedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'New scoped operator marker must be pending';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Scoped operator marker must be retained';
  END IF;
  IF ROW(NEW."id", NEW."operatorId", NEW."issuerId", NEW."shopperId", NEW."sellerId", NEW."sellerOwnerId", NEW."variantId", NEW."destinationId", NEW."merchantId", NEW."issuerAuthVersion", NEW."issuerFactorDigest", NEW."issuedAt", NEW."expiresAt")
       IS DISTINCT FROM ROW(OLD."id", OLD."operatorId", OLD."issuerId", OLD."shopperId", OLD."sellerId", OLD."sellerOwnerId", OLD."variantId", OLD."destinationId", OLD."merchantId", OLD."issuerAuthVersion", OLD."issuerFactorDigest", OLD."issuedAt", OLD."expiresAt")
     OR (OLD."activatedAt" IS NOT NULL AND ROW(NEW."activatedAt", NEW."operatorAuthVersion", NEW."operatorFactorDigest", NEW."operatorSessionId") IS DISTINCT FROM ROW(OLD."activatedAt", OLD."operatorAuthVersion", OLD."operatorFactorDigest", OLD."operatorSessionId"))
     OR (OLD."boundPermitId" IS NOT NULL AND NEW."boundPermitId" IS DISTINCT FROM OLD."boundPermitId")
     OR (OLD."revokedAt" IS NOT NULL AND NEW IS DISTINCT FROM OLD)
     OR (OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS NULL)
     OR (NEW."revokedAt" IS NOT NULL AND ROW(NEW."activatedAt", NEW."operatorAuthVersion", NEW."operatorFactorDigest", NEW."operatorSessionId", NEW."boundPermitId") IS DISTINCT FROM ROW(OLD."activatedAt", OLD."operatorAuthVersion", OLD."operatorFactorDigest", OLD."operatorSessionId", OLD."boundPermitId"))
  THEN
    RAISE EXCEPTION 'Scoped operator lease evidence cannot be rewritten';
  END IF;
  IF OLD."activatedAt" IS NULL AND NEW."activatedAt" IS NOT NULL AND
     (NEW."expiresAt" <= clock_timestamp() OR NEW."activatedAt" > clock_timestamp()) THEN
    RAISE EXCEPTION 'Scoped operator lease expired or not yet active';
  END IF;
  IF OLD."boundPermitId" IS NULL AND NEW."boundPermitId" IS NOT NULL THEN
    IF NEW."expiresAt" <= clock_timestamp() OR NEW."activatedAt" IS NULL OR NOT EXISTS (
      SELECT 1 FROM "StandardDeliveryPilotPermit" p WHERE p."id" = NEW."boundPermitId"
      AND p."issuedById" = NEW."operatorId" AND p."issuedByAuthVersion" = NEW."operatorAuthVersion"
      AND p."shopperId" = NEW."shopperId" AND p."sellerId" = NEW."sellerId"
      AND p."sellerOwnerId" = NEW."sellerOwnerId" AND p."variantId" = NEW."variantId"
      AND p."merchant" = NEW."merchantId" AND p."expiresAt" <= NEW."expiresAt"
      AND p."revokedAt" IS NULL
    ) THEN
      RAISE EXCEPTION 'Permit does not match current scoped operator evidence';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ScopedPilot_immutable_evidence" BEFORE INSERT OR UPDATE OR DELETE ON "ScopedSitPilotOperatorLease"
  FOR EACH ROW EXECUTE FUNCTION "prevent_scoped_pilot_lease_rewrite"();
 AND "operatorSessionId" IS NOT NULL)),
    CONSTRAINT "ScopedPilot_valid_revocation" CHECK ("revokedAt" IS NULL OR "revokedAt" >= "issuedAt")
);
CREATE INDEX "ScopedSitPilotOperatorLease_issuerId_expiresAt_idx" ON "ScopedSitPilotOperatorLease" ("issuerId", "expiresAt");

CREATE FUNCTION "prevent_scoped_pilot_lease_rewrite"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."activatedAt" IS NOT NULL OR NEW."operatorAuthVersion" IS NOT NULL OR NEW."boundPermitId" IS NOT NULL OR NEW."revokedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'New scoped operator marker must be pending';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Scoped operator marker must be retained';
  END IF;
  IF ROW(NEW."id", NEW."operatorId", NEW."issuerId", NEW."shopperId", NEW."sellerId", NEW."sellerOwnerId", NEW."variantId", NEW."destinationId", NEW."merchantId", NEW."issuerAuthVersion", NEW."issuerFactorDigest", NEW."issuedAt", NEW."expiresAt")
       IS DISTINCT FROM ROW(OLD."id", OLD."operatorId", OLD."issuerId", OLD."shopperId", OLD."sellerId", OLD."sellerOwnerId", OLD."variantId", OLD."destinationId", OLD."merchantId", OLD."issuerAuthVersion", OLD."issuerFactorDigest", OLD."issuedAt", OLD."expiresAt")
     OR (OLD."activatedAt" IS NOT NULL AND ROW(NEW."activatedAt", NEW."operatorAuthVersion", NEW."operatorFactorDigest", NEW."operatorSessionId") IS DISTINCT FROM ROW(OLD."activatedAt", OLD."operatorAuthVersion", OLD."operatorFactorDigest", OLD."operatorSessionId"))
     OR (OLD."boundPermitId" IS NOT NULL AND NEW."boundPermitId" IS DISTINCT FROM OLD."boundPermitId")
     OR (OLD."revokedAt" IS NOT NULL AND NEW IS DISTINCT FROM OLD)
     OR (OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS NULL)
     OR (NEW."revokedAt" IS NOT NULL AND ROW(NEW."activatedAt", NEW."operatorAuthVersion", NEW."operatorFactorDigest", NEW."operatorSessionId", NEW."boundPermitId") IS DISTINCT FROM ROW(OLD."activatedAt", OLD."operatorAuthVersion", OLD."operatorFactorDigest", OLD."operatorSessionId", OLD."boundPermitId"))
  THEN
    RAISE EXCEPTION 'Scoped operator lease evidence cannot be rewritten';
  END IF;
  IF OLD."activatedAt" IS NULL AND NEW."activatedAt" IS NOT NULL AND
     (NEW."expiresAt" <= clock_timestamp() OR NEW."activatedAt" > clock_timestamp()) THEN
    RAISE EXCEPTION 'Scoped operator lease expired or not yet active';
  END IF;
  IF OLD."boundPermitId" IS NULL AND NEW."boundPermitId" IS NOT NULL THEN
    IF NEW."expiresAt" <= clock_timestamp() OR NEW."activatedAt" IS NULL OR NOT EXISTS (
      SELECT 1 FROM "StandardDeliveryPilotPermit" p WHERE p."id" = NEW."boundPermitId"
      AND p."issuedById" = NEW."operatorId" AND p."issuedByAuthVersion" = NEW."operatorAuthVersion"
      AND p."shopperId" = NEW."shopperId" AND p."sellerId" = NEW."sellerId"
      AND p."sellerOwnerId" = NEW."sellerOwnerId" AND p."variantId" = NEW."variantId"
      AND p."merchant" = NEW."merchantId" AND p."expiresAt" <= NEW."expiresAt"
      AND p."revokedAt" IS NULL
    ) THEN
      RAISE EXCEPTION 'Permit does not match current scoped operator evidence';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ScopedPilot_immutable_evidence" BEFORE INSERT OR UPDATE OR DELETE ON "ScopedSitPilotOperatorLease"
  FOR EACH ROW EXECUTE FUNCTION "prevent_scoped_pilot_lease_rewrite"();
),
    CONSTRAINT "ScopedPilot_valid_activation" CHECK (("activatedAt" IS NULL AND "operatorAuthVersion" IS NULL AND "boundPermitId" IS NULL) OR ("activatedAt" IS NOT NULL AND "activatedAt" >= "issuedAt" AND "activatedAt" < "expiresAt" AND "operatorAuthVersion" IS NOT NULL AND "operatorAuthVersion" >= 0)),
    CONSTRAINT "ScopedPilot_valid_revocation" CHECK ("revokedAt" IS NULL OR "revokedAt" >= "issuedAt")
);
CREATE INDEX "ScopedSitPilotOperatorLease_issuerId_expiresAt_idx" ON "ScopedSitPilotOperatorLease" ("issuerId", "expiresAt");

CREATE FUNCTION "prevent_scoped_pilot_lease_rewrite"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."activatedAt" IS NOT NULL OR NEW."operatorAuthVersion" IS NOT NULL OR NEW."boundPermitId" IS NOT NULL OR NEW."revokedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'New scoped operator marker must be pending';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Scoped operator marker must be retained';
  END IF;
  IF ROW(NEW."id", NEW."operatorId", NEW."issuerId", NEW."shopperId", NEW."sellerId", NEW."sellerOwnerId", NEW."variantId", NEW."destinationId", NEW."merchantId", NEW."issuerAuthVersion", NEW."issuerFactorDigest", NEW."issuedAt", NEW."expiresAt")
       IS DISTINCT FROM ROW(OLD."id", OLD."operatorId", OLD."issuerId", OLD."shopperId", OLD."sellerId", OLD."sellerOwnerId", OLD."variantId", OLD."destinationId", OLD."merchantId", OLD."issuerAuthVersion", OLD."issuerFactorDigest", OLD."issuedAt", OLD."expiresAt")
     OR (OLD."activatedAt" IS NOT NULL AND ROW(NEW."activatedAt", NEW."operatorAuthVersion", NEW."operatorFactorDigest", NEW."operatorSessionId") IS DISTINCT FROM ROW(OLD."activatedAt", OLD."operatorAuthVersion", OLD."operatorFactorDigest", OLD."operatorSessionId"))
     OR (OLD."boundPermitId" IS NOT NULL AND NEW."boundPermitId" IS DISTINCT FROM OLD."boundPermitId")
     OR (OLD."revokedAt" IS NOT NULL AND NEW IS DISTINCT FROM OLD)
     OR (OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS NULL)
     OR (NEW."revokedAt" IS NOT NULL AND ROW(NEW."activatedAt", NEW."operatorAuthVersion", NEW."operatorFactorDigest", NEW."operatorSessionId", NEW."boundPermitId") IS DISTINCT FROM ROW(OLD."activatedAt", OLD."operatorAuthVersion", OLD."operatorFactorDigest", OLD."operatorSessionId", OLD."boundPermitId"))
  THEN
    RAISE EXCEPTION 'Scoped operator lease evidence cannot be rewritten';
  END IF;
  IF OLD."activatedAt" IS NULL AND NEW."activatedAt" IS NOT NULL AND
     (NEW."expiresAt" <= clock_timestamp() OR NEW."activatedAt" > clock_timestamp()) THEN
    RAISE EXCEPTION 'Scoped operator lease expired or not yet active';
  END IF;
  IF OLD."boundPermitId" IS NULL AND NEW."boundPermitId" IS NOT NULL THEN
    IF NEW."expiresAt" <= clock_timestamp() OR NEW."activatedAt" IS NULL OR NOT EXISTS (
      SELECT 1 FROM "StandardDeliveryPilotPermit" p WHERE p."id" = NEW."boundPermitId"
      AND p."issuedById" = NEW."operatorId" AND p."issuedByAuthVersion" = NEW."operatorAuthVersion"
      AND p."shopperId" = NEW."shopperId" AND p."sellerId" = NEW."sellerId"
      AND p."sellerOwnerId" = NEW."sellerOwnerId" AND p."variantId" = NEW."variantId"
      AND p."merchant" = NEW."merchantId" AND p."expiresAt" <= NEW."expiresAt"
      AND p."revokedAt" IS NULL
    ) THEN
      RAISE EXCEPTION 'Permit does not match current scoped operator evidence';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ScopedPilot_immutable_evidence" BEFORE INSERT OR UPDATE OR DELETE ON "ScopedSitPilotOperatorLease"
  FOR EACH ROW EXECUTE FUNCTION "prevent_scoped_pilot_lease_rewrite"();
