import {ForbiddenException} from '@nestjs/common';
import type {PrismaService} from '../prisma/prisma.service';
import {identityControls} from './paystack-identity';
import {identityDigest,policyNumber} from './identity-privacy';
import {paystackMerchant} from '../common/utils/paystack-secret';

export function collectionReady() {
  if(!identityControls().collection || !process.env.KYC_APPROVED_DISCLOSURE?.trim()) return false;
  try {
    paystackMerchant(); identityDigest('config',[]);
    for(const n of ['KYC_PENDING_MINUTES','KYC_RESULT_VALID_HOURS','KYC_SUBJECT_HOURLY_LIMIT','KYC_BRAND_HOURLY_LIMIT','KYC_MERCHANT_HOURLY_ATTEMPTS']) policyNumber(n);
    return policyNumber('KYC_RETENTION_HOURS')*60>policyNumber('KYC_PENDING_MINUTES');
  } catch {return false;}
}
export async function identityStatus(prisma:PrismaService,brandId:string,actor:string) {
  if(!collectionReady()) return {enabled:false};
  const [row]=await prisma.$queryRaw<Record<string,unknown>[]>`SELECT b."ownerId"=${actor}::uuid AS owner,
    n.subject=${actor}::uuid AS applicant, v."_id" AS "applicationId",v."authorityType" AS capacity,
    v."ownerLegalFirstName" AS "firstName",v."ownerLegalLastName" AS "lastName",a.state,a.reason,a.deadline
    FROM "Brand" b LEFT JOIN "BrandVerificationAttempt" v ON v."brandId"=b."_id" AND v."attemptNumber"=b."verificationAttemptNumber"
    LEFT JOIN "BrandIdentityApplicant" n ON n."applicationId"=v."_id" AND n."nominatedBy"=b."ownerId" AND n.capacity=v."authorityType"::text
    LEFT JOIN "IdentityCustomer" c ON c.subject=n.subject AND c.provider='PAYSTACK' AND c.environment='test' AND c.merchant=${paystackMerchant()}
    LEFT JOIN "BrandIdentityCheck" a ON a."applicationId"=v."_id" AND a."customerId"=c.id AND a.state<>'SUPERSEDED'
    WHERE b."_id"=${brandId}::uuid AND (b."ownerId"=${actor}::uuid OR n.subject=${actor}::uuid)`;
  if(!row) throw new ForbiddenException('Verification unavailable');
  return {...row,applicant:row.applicant===true,enabled:true,disclosure:process.env.KYC_APPROVED_DISCLOSURE,consentVersion:process.env.KYC_CONSENT_VERSION};
}
