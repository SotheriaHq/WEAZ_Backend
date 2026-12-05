import type { Prisma } from '@prisma/client';
import { identityControls } from './paystack-identity';
import { paystackMerchant } from '../common/utils/paystack-secret';

export type PersonalIdentityBinding = {
  subject:string; brandId:string; applicationId:string; attemptId:string; revision:string;
  merchant:string; environment:'test'; policy:string; purpose:'brand-kyc';
};

/** Internal read contract. The caller supplies the authenticated subject separately from the saved binding.
 * A changed bank destination always needs its own ownership proof. */
export async function readPersonalIdentityResult(tx:Prisma.TransactionClient,actor:string,b:PersonalIdentityBinding) {
  if(!identityControls().execution || actor!==b.subject || b.environment!=='test' || b.purpose!=='brand-kyc' ||
    b.policy!==process.env.KYC_POLICY_VERSION || b.merchant!==paystackMerchant()) return null;
  const [row]=await tx.$queryRaw<{id:string;verifiedAt:Date;expiresAt:Date}[]>`SELECT a.id,a."verifiedAt",a."expiresAt"
    FROM "BrandIdentityCheck" a JOIN "IdentityCustomer" c ON c.id=a."customerId"
    JOIN "User" u ON u."_id"=c.subject AND u.status='ACTIVE'
    JOIN "BrandVerificationAttempt" v ON v."_id"=a."applicationId" AND v."brandId"=a."brandId"
    JOIN "Brand" brand ON brand."_id"=a."brandId" AND brand."verificationAttemptNumber"=v."attemptNumber"
    JOIN "BrandIdentityApplicant" n ON n."applicationId"=v."_id" AND n.subject=c.subject AND n.capacity=a.capacity AND n."nominatedBy"=brand."ownerId"
    WHERE a.id=${b.attemptId}::uuid AND a."brandId"=${b.brandId}::uuid AND v."_id"=${b.applicationId}::uuid
      AND c.subject=${actor}::uuid AND c.provider='PAYSTACK' AND c.environment='test' AND c.merchant=${b.merchant}
      AND a.purpose=${b.purpose} AND a.policy=${b.policy} AND a.revision=${b.revision} AND a."consentVersion"=${process.env.KYC_CONSENT_VERSION}
      AND a.state='VERIFIED' AND a."verifiedAt" IS NOT NULL AND a."withdrawnAt" IS NULL AND a."expiresAt">now() AND a."deleteAfter">now()
      AND a.attributes @> '{"firstName":"VERIFIED","lastName":"VERIFIED","personalBank":"VERIFIED"}'::jsonb`;
  return row?{version:1 as const,id:row.id,subject:b.subject,verifiedAt:row.verifiedAt,expiresAt:row.expiresAt,
    personalIdentity:'VERIFIED' as const,payoutDestinationOwnership:'UNAVAILABLE' as const}:null;
}
