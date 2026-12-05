import { BadRequestException, ForbiddenException, HttpException } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import type { Prisma } from '@prisma/client';

const strings = new Set('ownerLegalFirstName ownerLegalLastName ownerDateOfBirth ownerGender ownerPhoneNumber ownerNin cacNumber idDocumentType idDocumentNumber idDocumentExpiryDate legalEntityType authorityType authorityProofDescription ownerPhotoKey idDocumentFrontKey idDocumentBackKey cacCertificateKey authorityProofKey letterKey'.split(' '));

export function projectDraft(draft: Record<string, unknown>) {
  const clean: Record<string,unknown> = {};
  for (const [key,value] of Object.entries(draft)) {
    if (strings.has(key) && (typeof value === 'string' || value === null)) clean[key] = value;
    if (key === 'businessAddress' && value && typeof value === 'object') {
      clean[key] = Object.fromEntries(Object.entries(value).filter(([k,v]) =>
        ['street','city','state','country'].includes(k) && typeof v === 'string'));
    }
  }
  return clean;
}

export function parseIdentityRequest(raw: unknown) {
  if (!raw || typeof raw !== 'object') throw new BadRequestException('Invalid identity request');
  const v = raw as Record<string,unknown>;
  if (Object.keys(v).some(k=>!['applicationId','bvn','bankCode','accountNumber','consentVersion','consent'].includes(k)) ||
      typeof v.applicationId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(v.applicationId) ||
      typeof v.bvn !== 'string' || !/^\d{11}$/.test(v.bvn) ||
      typeof v.accountNumber !== 'string' || !/^\d{10}$/.test(v.accountNumber) ||
      typeof v.bankCode !== 'string' || !/^\d{3,6}$/.test(v.bankCode) ||
      v.consent !== true || typeof v.consentVersion !== 'string' || !v.consentVersion ||
      v.consentVersion !== process.env.KYC_CONSENT_VERSION) throw new BadRequestException('Invalid identity request');
  return { applicationId:v.applicationId, bvn:v.bvn, bankCode:v.bankCode, accountNumber:v.accountNumber, consentVersion:v.consentVersion };
}

export function identityDigest(domain:string, parts:string[], keyId=process.env.KYC_ACTIVE_KEY_ID) {
  if (!keyId || !/^[a-zA-Z0-9_]{1,24}$/.test(keyId)) throw new ForbiddenException('Verification unavailable');
  const secret=process.env['KYC_HMAC_KEY_'+keyId];
  if (!secret || !/^[a-f0-9]{64}$/i.test(secret)) throw new ForbiddenException('Verification unavailable');
  return keyId+'.'+createHmac('sha256',Buffer.from(secret,'hex')).update(JSON.stringify([domain,...parts])).digest('hex');
}

export function policyNumber(key:string) {
  const raw=process.env[key];
  if (!raw || !/^[1-9][0-9]{0,6}$/.test(raw)) throw new ForbiddenException('Verification unavailable');
  return Number(raw);
}

export async function reserveIdentityBudget(tx:Prisma.TransactionClient,subject:string,brand:string,merchant:string) {
  // Lock in a stable order before counting committed admissions. Every writer must reserve inside its insert transaction.
  for(const lock of ['kyc:merchant:'+merchant,'kyc:brand:'+brand,'kyc:subject:'+subject]) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock},0))`;
  }
  const [count]=await tx.$queryRaw<{person:number;brand:number;merchant:number}[]>`
    SELECT count(*) FILTER(WHERE c.subject=${subject}::uuid)::int person,count(*) FILTER(WHERE a."brandId"=${brand}::uuid)::int brand,
    count(*) FILTER(WHERE c.merchant=${merchant})::int merchant FROM "BrandIdentityCheck" a JOIN "IdentityCustomer" c ON c.id=a."customerId"
    WHERE a."createdAt" > now()-interval '1 hour'`;
  if(count.person>=policyNumber('KYC_SUBJECT_HOURLY_LIMIT') || count.brand>=policyNumber('KYC_BRAND_HOURLY_LIMIT') ||
    count.merchant>=policyNumber('KYC_MERCHANT_HOURLY_ATTEMPTS')) throw new HttpException('Verification unavailable; retry later',429);
}
