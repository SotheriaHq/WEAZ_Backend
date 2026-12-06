import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { identityControls } from './paystack-identity';
import { identityPolicy } from './identity-policy';
import { paystackMerchant } from '../common/utils/paystack-secret';

export async function guardIdentityApproval(tx:Prisma.TransactionClient,brandId:string,attemptId:string) {
  if (process.env.KYC_ENFORCEMENT_ENABLED===undefined || process.env.KYC_ENFORCEMENT_ENABLED==='false') return;
  const deny=()=>new ConflictException('Mandatory identity review is incomplete');
  if(!identityControls().enforcement) throw deny();
  await tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id"=${brandId}::uuid FOR UPDATE`;
  const [result]=await tx.$queryRaw<{attributes:Record<string,unknown>;legalEntityType:string;authorityType:string;authorityProofKey:string|null;cacCertificateKey:string|null}[]>`
    SELECT a.attributes,v."legalEntityType",v."authorityType",v."authorityProofKey",v."cacCertificateKey"
    FROM "BrandIdentityCheck" a JOIN "IdentityCustomer" c ON c.id=a."customerId"
    JOIN "BrandIdentityApplicant" n ON n.subject=c.subject AND n."applicationId"=a."applicationId" AND n.capacity=a.capacity
    JOIN "BrandVerificationAttempt" v ON v."_id"=a."applicationId" AND v."authorityType"::text=n.capacity
    JOIN "Brand" b ON b."_id"=a."brandId" AND b."verificationAttemptNumber"=v."attemptNumber" AND n."nominatedBy"=b."ownerId"
    JOIN "User" u ON u."_id"=c.subject AND u.status='ACTIVE'
    WHERE a."brandId"=${brandId}::uuid AND a."applicationId"=${attemptId}::uuid AND a.state='VERIFIED'
    AND a."withdrawnAt" IS NULL AND a."expiresAt">now() AND a."verifiedAt" IS NOT NULL AND a."deleteAfter">now()
    AND a.policy=${process.env.KYC_POLICY_VERSION} AND a."consentVersion"=${process.env.KYC_CONSENT_VERSION}
    AND a.purpose='brand-kyc' AND a.revision=v."attemptNumber"::text AND c.provider='PAYSTACK'
    AND c.merchant=${paystackMerchant()} AND c.environment='test' FOR UPDATE OF a`;
  if(!result) throw deny();
  const policy=identityPolicy(result);
  if(!policy.reviewEvidenceComplete || !policy.mandatory.every(k=>result.attributes[k]==='VERIFIED')) throw deny();
}
