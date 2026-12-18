ALTER TABLE "PresignedUpload" ADD COLUMN "verificationVisitId" UUID;
ALTER TABLE "FileUpload" ADD COLUMN "verificationVisitId" UUID;
