CREATE TYPE "ProfileGender" AS ENUM ('MALE', 'FEMALE', 'NON_BINARY', 'UNSPECIFIED');

ALTER TABLE "UserProfile" ADD COLUMN "gender" "ProfileGender";
