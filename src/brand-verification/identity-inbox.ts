import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { identityControls } from './paystack-identity';
import { identityDigest, policyNumber } from './identity-privacy';

export function identityEvent(name:unknown) {
  return typeof name==='string' && name.toLowerCase().startsWith('customeridentification.');
}

/** Called only after authenticated merchant resolution and before financial dispatch. */
export async function recordIdentityEvent(tx: Prisma.TransactionClient, merchant:string, payload: Record<string,any>) {
  if (!identityControls().execution) return;
  const outcome=payload.event;
  if (!['customeridentification.success','customeridentification.failed'].includes(outcome)) return;
  const data=payload.data;
  if (!data || typeof data.customer_code!=='string' || !/^CUS_[A-Za-z0-9]{1,100}$/.test(data.customer_code))
    throw new ForbiddenException('Invalid identity event');
  const id=String(data.customer_id ?? '');
  const parts=[merchant,'test',outcome,data.customer_code,id,...['country','type','bank_code','account_number','bvn'].map(k=>String(data.identification?.[k] ?? ''))];
  const digest=identityDigest('event',parts);
  const priorKeys=(process.env.KYC_PREVIOUS_KEY_IDS??'').split(',').filter(Boolean);
  const keys=[digest,...priorKeys.map(k=>identityDigest('event',parts,k))];
  const rows=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "IdentityCustomer" WHERE provider='PAYSTACK'
    AND merchant=${merchant} AND environment='test' AND code=${data.customer_code} AND "providerId"=${id}`;
  // The published event has no reliable attempt ID. Even a single currently open application
  // cannot prove causation. Leave attemptId NULL and never advance any application from this receipt.
  if (rows.length) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'kyc:event:'+rows[0].id},0))`;
  }
  const opposite=rows.length ? await tx.$queryRaw<{digest:string}[]>`SELECT digest FROM "IdentityEventReceipt"
    WHERE "customerId"=${rows[0].id}::uuid AND merchant=${merchant} AND outcome<>${outcome} LIMIT 1` : [];
  const disposition=opposite.length?'CONFLICTING_EVENTS':rows.length===1?'CORRELATION_REQUIRED':'UNKNOWN_CUSTOMER';
  await tx.$executeRaw`INSERT INTO "IdentityEventReceipt"(digest,merchant,environment,"customerId",outcome,disposition,"deleteAfter")
    SELECT ${digest},${merchant},'test',${rows[0]?.id??null}::uuid,${outcome},${disposition},
    now()+${policyNumber('KYC_RETENTION_HOURS')}*interval '1 hour'
    WHERE NOT EXISTS(SELECT 1 FROM "IdentityEventReceipt" WHERE digest=ANY(${keys}::text[]))
    ON CONFLICT(digest) DO NOTHING`;
}
