import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PrismaService } from '../prisma/prisma.service';

export async function identityHistory(db:PrismaService,brandId:string,reviewer:string) {
  return db.$queryRaw`SELECT a.id,c.subject AS "applicantId",a.state,a.reason,a.capacity,a.revision,a."createdAt",a."verifiedAt",a."expiresAt",
    (SELECT e.disposition FROM "IdentityEventReceipt" e WHERE e."attemptId"=a.id AND e.disposition NOT IN ('PROCESSED','CORRELATED') ORDER BY e."receivedAt" DESC LIMIT 1) AS "unattributedReceipt",
    v."ownerLegalFirstName" AS "submittedFirst",v."ownerLegalLastName" AS "submittedLast",
    a.attributes->>'firstName' AS "firstName",a.attributes->>'lastName' AS "lastName",a.attributes->>'personalBank' AS "personalBank",
    a.attributes#>>'{profile,firstName}' AS "verifiedFirst",a.attributes#>>'{profile,lastName}' AS "verifiedLast"
    FROM "BrandIdentityCheck" a JOIN "IdentityCustomer" c ON c.id=a."customerId" JOIN "BrandVerificationAttempt" v ON v."_id"=a."applicationId"
    JOIN "Brand" b ON b."_id"=a."brandId" AND b."verificationReviewedById"=${reviewer}::uuid
    WHERE b."_id"=${brandId}::uuid ORDER BY a."createdAt" DESC LIMIT 20`;
}

export async function requestIdentityReverification(db:PrismaService,brandId:string,reviewer:string,attemptId:string) {
  await db.$transaction(async tx=>{
    const changed=await tx.$executeRaw`UPDATE "BrandIdentityCheck" a SET state='SUPERSEDED',reason='REVERIFICATION_REQUESTED'
      WHERE a.id=${attemptId}::uuid AND a."brandId"=${brandId}::uuid AND a.state IN ('FAILED','VERIFIED','REVIEW')
      AND EXISTS(SELECT 1 FROM "Brand" b WHERE b."_id"=a."brandId" AND b."verificationReviewedById"=${reviewer}::uuid
        AND b."verificationStatus"='IN_REVIEW' FOR UPDATE)`;
    if(changed!==1) throw new ConflictException('Reverification unavailable');
    await tx.$executeRaw`INSERT INTO "AdminAuditLog"("_id","actorUserId",action,"targetId","targetType",metadata)
      VALUES(${randomUUID()}::uuid,${reviewer}::uuid,'ADMIN_VERIFICATION_REQUEST_INFO',${brandId},'BrandIdentityCheck',
      jsonb_build_object('attemptId',${attemptId}::text,'action','REQUEST_REVERIFICATION'))`;
  });
  return {requested:true};
}
