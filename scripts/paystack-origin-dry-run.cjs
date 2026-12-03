// Compare a restricted dashboard-derived manifest with ARU's existing records. No writes.
const fs = require('node:fs');
const { Client } = require('pg');

const resources = new Map(Object.entries({
  PaymentAttempt: ['id','reference'], BrandSubscriptionInvoice: ['id','reference'],
  BrandSubscriptionPaymentCapture: ['id','reference'], StorePaymentAccount: ['_id','transferRecipientCode'],
  Payout: ['_id','providerTransferReference'], StorePayoutRecipientRetirement: ['id','recipientCode'],
}));
async function assess(client, rows, approved) {
  const counts = { eligible:0, alreadyMatched:0, unknown:0, conflict:0 };
  const exceptions = [];
  const seen = new Set();
  for (let index = 0; index < rows.length; index++) {
    const { resource, id, reference, merchantId, environment, evidence } = rows[index];
    const columns = resources.get(resource);
    if (!columns || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) throw new Error('Invalid resource on manifest line '+(index+1));
    let result = 'unknown';
    const identity = resource+'/'+id;
    if (seen.has(identity)) throw new Error('Duplicate resource on manifest line '+(index+1));
    seen.add(identity);
    if (environment === 'test' && approved.has(merchantId) && typeof evidence==='string' && evidence.trim() &&
      typeof reference==='string' && reference.length>0) {
      const [primary, external] = columns;
      const row = (await client.query(
        `SELECT "${external}" AS ref,"paystackMerchantId" AS merchant,"paystackEnvironment" AS env
         FROM "${resource}" WHERE "${primary}"=$1`, [id])).rows[0];
      if (row) {
        if (row.ref !== reference || (row.merchant && (row.merchant!==merchantId || row.env!==environment))) result='conflict';
        else result = row.merchant ? 'alreadyMatched' : 'eligible';
      }
    }
    counts[result]++;
    if (result==='unknown' || result==='conflict') exceptions.push({line:index+1,resource,result});
  }
  return {counts,exceptions};
}
async function main() {
  const rows=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
  if (!Array.isArray(rows) || rows.length>1000) throw new Error('Supply at most 1000 records per manifest.');
  const merchants=[process.env.P01_PREVIOUS_MERCHANT_ID,process.env.P01_TARGET_MERCHANT_ID];
  if (merchants.some(id=>!id || !/^[A-Za-z0-9-]{1,80}$/.test(id)) || merchants[0]===merchants[1]) throw new Error('Distinct confirmed merchant IDs required.');
  if (!process.env.P01_READ_ONLY_DATABASE_URL) throw new Error('Explicit read-only connection is required.');
  const client = new Client({connectionString:process.env.P01_READ_ONLY_DATABASE_URL,connectionTimeoutMillis:3000});
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout='3s'");
    console.log(JSON.stringify(await assess(client,rows,new Set(merchants))));
  } finally { await client.query('ROLLBACK'); await client.end(); }
}
module.exports={assess};
if (require.main===module) main().catch(error=>{ console.error('Dry run failed:',error.code || error.name); process.exitCode=1; });
