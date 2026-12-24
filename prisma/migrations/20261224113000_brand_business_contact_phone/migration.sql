ALTER TABLE "Brand" ADD COLUMN "businessContactPhone" TEXT,
ADD COLUMN "businessContactPhonePublic" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Brand" ADD CONSTRAINT "Brand_business_contact_phone_valid" CHECK ("businessContactPhone" IS NULL OR "businessContactPhone" ~ '^\+[1-9][0-9]{6,14}$');
ALTER TABLE "Brand" ADD CONSTRAINT "Brand_business_contact_phone_public_requires_phone" CHECK (NOT "businessContactPhonePublic" OR "businessContactPhone" IS NOT NULL);
