import { ConflictException, ForbiddenException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { paystackMerchant } from '../common/utils/paystack-secret';
import { assertNominatedApplicant, lockIdentityApplication } from './identity-application';
import { identityDigest, parseIdentityRequest, policyNumber, reserveIdentityBudget } from './identity-privacy';
import { collectionReady } from './identity-status';
import { IdentityProviderError, PaystackIdentityProvider } from './paystack-identity';

export async function startIdentityCheck(prisma:PrismaService,brandId:string,actor:string,body:unknown,
  provider=new PaystackIdentityProvider()) {
  if (!collectionReady()) throw new ForbiddenException('Verification unavailable');
  const input=parseIdentityRequest(body);
  const merchant=paystackMerchant();
  const scope={merchant,environment:'test' as const};
  const id=randomUUID();
  const admission=await prisma.$transaction(async tx=>{
    const {brand,application}=await lockIdentityApplication(tx,brandId);
    if(application.id!==input.applicationId || !['PENDING','IN_REVIEW','ADDITIONAL_INFO_REQUESTED','PHYSICAL_PENDING'].includes(brand.verificationStatus) ||
      !application.authorityType || !application.ownerLegalFirstName || !application.ownerLegalLastName)
      throw new ConflictException('Verification unavailable');
    await assertNominatedApplicant(tx,application.id,actor,application.authorityType);

    const person=await tx.user.findFirst({where:{id:actor,status:'ACTIVE'},select:{email:true}});
    if (!person?.email) throw new ForbiddenException('Verification unavailable');
    const candidate=randomUUID();
    await tx.$executeRaw`INSERT INTO "IdentityCustomer"(id,subject,provider,merchant,environment)
      VALUES(${candidate}::uuid,${actor}::uuid,'PAYSTACK',${merchant},'test') ON CONFLICT DO NOTHING`;
    const [mapping]=await tx.$queryRaw<{id:string;code:string|null}[]>`SELECT id,code FROM "IdentityCustomer"
      WHERE subject=${actor}::uuid AND provider='PAYSTACK' AND merchant=${merchant} AND environment='test' FOR UPDATE`;
    const existing=await tx.$queryRaw<{id:string;state:string;inputKey:string}[]>`SELECT id,state,"inputKey" FROM "BrandIdentityCheck"
      WHERE "customerId"=${mapping.id}::uuid AND "applicationId"=${application.id}::uuid AND state<>'SUPERSEDED'`;
    const bound=[actor,brandId,application.id,application.ownerLegalFirstName,application.ownerLegalLastName,
      application.authorityType,input.bankCode,input.accountNumber,input.bvn];
    if(existing.length) {
      const previous=existing[0];
      if(previous.inputKey!==identityDigest('binding',bound,previous.inputKey.split('.')[0]))
        throw new ConflictException('Correct or withdraw the current identity check first');
      return {repeat:{id:previous.id,state:previous.state}} as const;
    }
    const inFlight=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "BrandIdentityCheck"
      WHERE "customerId"=${mapping.id}::uuid AND state IN ('CREATED','PENDING','UNKNOWN') LIMIT 1`;
    if(inFlight.length) throw new ConflictException('Identity reconciliation required');
    await reserveIdentityBudget(tx,actor,brandId,merchant);
    if (!mapping.code && mapping.id!==candidate) throw new ConflictException('Customer reconciliation required');
    const inputKey=identityDigest('binding',bound);
    const deadline=policyNumber('KYC_PENDING_MINUTES');
    const retention=policyNumber('KYC_RETENTION_HOURS');
    if(retention*60<=deadline || retention<1) throw new ForbiddenException('Verification unavailable');
    await tx.$executeRaw`INSERT INTO "BrandIdentityCheck"(id,"brandId","applicationId","customerId",capacity,revision,policy,purpose,
      "consentVersion",deadline,"deleteAfter",state,"inputKey")
      VALUES(${id}::uuid,${brandId}::uuid,${application.id}::uuid,${mapping.id}::uuid,${application.authorityType},
      ${String(application.attemptNumber)},${process.env.KYC_POLICY_VERSION},'brand-kyc',${input.consentVersion},
      now()+${deadline}*interval '1 minute',now()+${retention}*interval '1 hour','CREATED',${inputKey})`;
    return {mapping,email:person.email,firstName:application.ownerLegalFirstName,lastName:application.ownerLegalLastName} as const;
  });
  if(admission.repeat) return admission.repeat;
  try {
    let code=admission.mapping.code;
    if (!code) {
      const created=await provider.create(scope,admission.email);
      code=created.code;
      await prisma.$executeRaw`UPDATE "IdentityCustomer" SET code=${code},"providerId"=${created.providerId}
        WHERE id=${admission.mapping.id}::uuid AND code IS NULL`;
    }
    const ready=await prisma.$executeRaw`UPDATE "BrandIdentityCheck" a SET state='PENDING'
      WHERE a.id=${id}::uuid AND a.state='CREATED' AND a."withdrawnAt" IS NULL AND a.deadline>now()
      AND EXISTS(SELECT 1 FROM "Brand" b JOIN "BrandVerificationAttempt" v ON v."brandId"=b."_id"
        WHERE v."_id"=a."applicationId" AND v."attemptNumber"=b."verificationAttemptNumber")`;
    if(ready!==1) throw new ConflictException('Verification no longer current');
    await provider.identify(scope,code,{...input,firstName:admission.firstName,lastName:admission.lastName});
    return {id,state:'PENDING'};
  } catch(error) {
    const state=error instanceof IdentityProviderError && error.reason==='INVALID'?'FAILED':'UNKNOWN';
    const reason=error instanceof IdentityProviderError?error.reason:'RECONCILE';
    await prisma.$executeRaw`UPDATE "BrandIdentityCheck" SET state=${state},reason=${reason}
      WHERE id=${id}::uuid AND state IN ('CREATED','PENDING')`;
    return {id,state};
  }
}
