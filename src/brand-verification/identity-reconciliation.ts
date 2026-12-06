import { PrismaService } from '../prisma/prisma.service';
import { compareIdentityNames } from './identity-names';
import { PaystackIdentityProvider, identityControls } from './paystack-identity';
import { policyNumber } from './identity-privacy';

type Evidence={id:string;merchant:string;code:string;firstName:string;lastName:string;outcome:string;digest:string};

/** CORRELATED is reserved for independently established provider evidence. The current
 * Paystack callback has no such reference. No public or reviewer endpoint can set it. */
export async function reconcileIdentity(prisma:PrismaService,provider=new PaystackIdentityProvider()) {
  if(!identityControls().execution) return;
  const rows=await prisma.$queryRaw<Evidence[]>`SELECT a.id,c.merchant,c.code,v."ownerLegalFirstName" AS "firstName",
    v."ownerLegalLastName" AS "lastName",e.outcome,e.digest FROM "BrandIdentityCheck" a
    JOIN "IdentityCustomer" c ON a."customerId"=c.id JOIN "IdentityEventReceipt" e ON e."customerId"=c.id AND e."attemptId"=a.id
    AND e.merchant=c.merchant AND e.environment=c.environment JOIN "BrandVerificationAttempt" v ON v."_id"=a."applicationId"
    JOIN "Brand" b ON b."_id"=a."brandId" AND b."verificationAttemptNumber"=v."attemptNumber"
    JOIN "BrandIdentityApplicant" n ON n.subject=c.subject AND n."applicationId"=v."_id" AND n.capacity=a.capacity
    WHERE a.state IN ('PENDING','UNKNOWN') AND a."withdrawnAt" IS NULL AND e.disposition='CORRELATED'
    AND a."deleteAfter">now() AND a.policy=${process.env.KYC_POLICY_VERSION} AND c.environment='test' AND n."nominatedBy"=b."ownerId" AND a."consentVersion"=${process.env.KYC_CONSENT_VERSION}
    ORDER BY e."receivedAt" LIMIT 10`;
  for(const row of rows) {
    const success=row.outcome==='customeridentification.success';
    const profile=success?await provider.profile({merchant:row.merchant,environment:'test'},row.code):null;
    const names=profile?compareIdentityNames(row,profile):null;
    const attrs=profile?{personalBank:'VERIFIED',firstName:names!.firstName,lastName:names!.lastName,
      middleName:'UNAVAILABLE',profile,source:'PAYSTACK_VALIDATED_CUSTOMER',evidence:row.digest}:{personalBank:'FAILED'};
    const ttl=policyNumber('KYC_RESULT_VALID_HOURS');
    await prisma.$transaction(async tx=>{
      const [locked]=await tx.$queryRaw<{id:string}[]>`SELECT a.id FROM "BrandIdentityCheck" a JOIN "Brand" b ON b."_id"=a."brandId"
        JOIN "BrandVerificationAttempt" v ON v."_id"=a."applicationId" AND v."attemptNumber"=b."verificationAttemptNumber"
        JOIN "BrandIdentityApplicant" n ON n."applicationId"=v."_id" AND n.capacity=a.capacity
        JOIN "IdentityCustomer" c ON c.id=a."customerId" AND c.subject=n.subject
        WHERE a.id=${row.id}::uuid AND a.state IN ('PENDING','UNKNOWN') AND a."withdrawnAt" IS NULL
        AND n."nominatedBy"=b."ownerId" AND a."deleteAfter">now() AND v."ownerLegalFirstName"=${row.firstName} AND v."ownerLegalLastName"=${row.lastName}
        FOR UPDATE OF b,a`;
      if(!locked) return;
      const conflict=await tx.$queryRaw<{digest:string}[]>`SELECT digest FROM "IdentityEventReceipt"
        WHERE "attemptId"=${row.id}::uuid AND disposition='CORRELATED' AND outcome<>${row.outcome} LIMIT 1`;
      const state=conflict.length?'REVIEW':(names?.state??'FAILED');
      await tx.$executeRaw`UPDATE "BrandIdentityCheck" SET state=${state},attributes=${JSON.stringify(conflict.length?{}:attrs)}::jsonb,
        reason=${conflict.length?'CONTRADICTORY':state==='VERIFIED'?null:'IDENTITY_REVIEW'},
        "verifiedAt"=CASE WHEN ${state}='VERIFIED' THEN now() END,
        "expiresAt"=least("deleteAfter",now()+${ttl}*interval '1 hour') WHERE id=${row.id}::uuid`;
      await tx.$executeRaw`UPDATE "IdentityEventReceipt" SET disposition='PROCESSED' WHERE digest=${row.digest}`;
    });
  }
}
