#!/usr/bin/env node
/**
 * PAY-P03 historical payout-destination inventory. READ ONLY.
 *
 * Reports, in aggregate, what enforcing destination ownership would mean for
 * existing payout accounts and in-flight payouts, before anyone switches
 * PAYOUT_DESTINATION_OWNERSHIP_ENFORCED on. It changes nothing: the whole run
 * is one READ ONLY transaction with a statement timeout, and it prints counts,
 * sums and brand UUIDs only. No account numbers, names, emails or phone
 * numbers are selected.
 *
 * Usage: DATABASE_URL=... node scripts/inventory-payout-destinations.cjs [--out file.json]
 * Works before the PAY-P03 migration too (ownership figures are then reported as unavailable).
 */
const fs = require('fs');
const { Client } = require('pg');

const IN_FLIGHT = ['PENDING_APPROVAL', 'APPROVED', 'PROCESSING', 'ON_HOLD', 'RECONCILIATION_REVIEW'];

async function inventory(client) {
  await client.query('BEGIN TRANSACTION READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    const rows = async (sql, values = []) => (await client.query(sql, values)).rows;
    const ownershipTable = (await rows(`SELECT to_regclass('"PayoutDestinationOwnership"') IS NOT NULL AS present`))[0].present;
    const hasRevision = (await rows(
      `SELECT EXISTS (SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'StorePaymentAccount' AND column_name = 'destinationRevision') AS present`,
    ))[0].present;
    const revision = hasRevision ? 'a."destinationRevision"' : '1';

    const accounts = await rows(`
      SELECT a.status::text AS status,
        CASE WHEN v."legalEntityType" IS NULL THEN 'PERSON'
             WHEN v."legalEntityType"::text IN ('LIMITED_COMPANY', 'PARTNERSHIP') THEN 'LEGAL_ENTITY'
             WHEN v."legalEntityType"::text = 'SOLE_PROPRIETORSHIP' THEN 'PERSON'
             ELSE 'UNDETERMINED' END AS "subjectKind",
        COALESCE(a."bankCode" = '001', false) AS synthetic,
        (a."transferRecipientActive" AND a."transferRecipientCode" IS NOT NULL) AS "recipientActive",
        (a."paystackMerchantId" IS NOT NULL AND a."paystackEnvironment" = 'test') AS "originRecorded",
        COUNT(*)::int AS count
      FROM "StorePaymentAccount" a
      JOIN "Brand" b ON b."_id" = a."brandId"
      LEFT JOIN "BrandVerificationAttempt" v ON v."brandId" = b."_id" AND v."attemptNumber" = b."verificationAttemptNumber"
      GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3, 4, 5`);

    let ownership = null;
    let currentOwnership = null;
    if (ownershipTable) {
      ownership = await rows(`
        SELECT status::text AS status, "subjectKind"::text AS "subjectKind", "reasonCode", COUNT(*)::int AS count
        FROM "PayoutDestinationOwnership" GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`);
      currentOwnership = await rows(`
        SELECT COALESCE(CASE WHEN o.status = 'VERIFIED' AND o."expiresAt" <= now() THEN 'EXPIRED' ELSE o.status::text END, 'NO_ROW') AS status,
          COUNT(*)::int AS count
        FROM "StorePaymentAccount" a
        LEFT JOIN "PayoutDestinationOwnership" o ON o."brandId" = a."brandId" AND o."destinationRevision" = ${revision}
        GROUP BY 1 ORDER BY 1`);
    }

    const verifiedJoin = ownershipTable
      ? `LEFT JOIN "PayoutDestinationOwnership" o ON o."brandId" = a."brandId" AND o."destinationRevision" = ${revision}
           AND o.status = 'VERIFIED' AND (o."expiresAt" IS NULL OR o."expiresAt" > now())`
      : '';
    const eligible = ownershipTable ? 'o.id IS NOT NULL' : 'false';
    const inFlight = await rows(
      `SELECT p.status::text AS status, p.currency,
         (${eligible}) AS "wouldBeEligible",
         COUNT(*)::int AS count, COALESCE(SUM(p.amount), 0)::text AS amount,
         (array_agg(DISTINCT p."brandId"::text))[1:50] AS "brandIds"
       FROM "Payout" p
       LEFT JOIN "StorePaymentAccount" a ON a."brandId" = p."brandId"
       ${verifiedJoin}
       WHERE p.status::text = ANY($1)
       GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
      [IN_FLIGHT],
    );

    const total = (list) => list.reduce((sum, row) => sum + row.count, 0);
    return {
      checkedAt: new Date().toISOString(),
      readOnly: true,
      migrationApplied: ownershipTable && hasRevision,
      enforcementWouldBlock: {
        inFlightPayouts: total(inFlight.filter((row) => !row.wouldBeEligible)),
        accountsWithoutCurrentVerification: currentOwnership
          ? total(currentOwnership.filter((row) => row.status !== 'VERIFIED'))
          : total(accounts),
      },
      accounts,
      ownership,
      currentOwnership,
      inFlightPayouts: inFlight,
    };
  } finally {
    await client.query('ROLLBACK').catch(() => {});
  }
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const outIndex = process.argv.indexOf('--out');
  const out = outIndex > 0 ? process.argv[outIndex + 1] : null;
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const text = JSON.stringify(await inventory(client), null, 2);
    if (out) fs.writeFileSync(out, `${text}\n`);
    process.stdout.write(`${text}\n`);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Inventory failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { inventory };
