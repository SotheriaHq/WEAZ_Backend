import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

export async function lockIdentityApplication(tx: Tx, brandId: string) {
  await tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id"=${brandId}::uuid FOR UPDATE`;
  const brand = await tx.brand.findUnique({ where: {id:brandId}, select: {
    ownerId:true, verificationAttemptNumber:true, verificationStatus:true,
  } });
  if (!brand) throw new ForbiddenException('Verification unavailable');
  const application = await tx.brandVerificationAttempt.findFirst({
    where:{brandId,attemptNumber:brand.verificationAttemptNumber},select:{
      id:true,brandId:true,attemptNumber:true,ownerLegalFirstName:true,ownerLegalLastName:true,
      authorityType:true, legalEntityType:true, submittedAt:true,
    },
  });
  if (!application) throw new ConflictException('Submit the verification application first');
  return {brand,application};
}

export async function nominateIdentityApplicant(tx:Tx,brandId:string,actor:string,subject:string,applicationId:string) {
  const {brand,application}=await lockIdentityApplication(tx,brandId);
  if (brand.ownerId!==actor || application.id!==applicationId || !application.authorityType)
    throw new ForbiddenException('Verification unavailable');
  const person=await tx.user.findFirst({where:{id:subject,status:'ACTIVE'},select:{id:true}});
  // Return the same acknowledgement for an unknown subject to avoid disclosing account existence.
  if (!person) return;
  await tx.$executeRaw`UPDATE "BrandIdentityCheck" SET state='SUPERSEDED',reason='APPLICANT_CHANGED'
    WHERE "applicationId"=${applicationId}::uuid AND state<>'SUPERSEDED'
    AND "customerId" IN (SELECT id FROM "IdentityCustomer" WHERE subject<>${subject}::uuid)`;
  await tx.$executeRaw`INSERT INTO "BrandIdentityApplicant"("applicationId",subject,"nominatedBy",capacity)
    VALUES(${applicationId}::uuid,${subject}::uuid,${actor}::uuid,${application.authorityType})
    ON CONFLICT ("applicationId") DO UPDATE SET subject=excluded.subject,"nominatedBy"=excluded."nominatedBy",
    capacity=excluded.capacity,"updatedAt"=now()`;
}

export async function assertNominatedApplicant(tx:Tx,applicationId:string,actor:string,capacity:string) {
  const found=await tx.$queryRaw<{subject:string}[]>`SELECT subject FROM "BrandIdentityApplicant"
    WHERE "applicationId"=${applicationId}::uuid AND subject=${actor}::uuid AND capacity=${capacity}
    AND "nominatedBy"=(SELECT b."ownerId" FROM "Brand" b JOIN "BrandVerificationAttempt" v ON v."brandId"=b."_id"
      WHERE v."_id"=${applicationId}::uuid AND v."attemptNumber"=b."verificationAttemptNumber")`;
  if (found.length!==1) throw new ForbiddenException('Verification unavailable');
}
