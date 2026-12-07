ALTER TABLE "PushDeviceToken" ADD COLUMN "registrationVersion" UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE "PushDeliveryReceipt" ADD COLUMN "tokenRegistrationVersion" UUID;

