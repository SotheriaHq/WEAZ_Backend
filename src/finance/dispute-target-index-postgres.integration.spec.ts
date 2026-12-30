import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

const databaseUrl = process.env.QUEUE_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

integration('exact settlement dispute target lookup index (disposable PostgreSQL)', () => {
  let pool: Pool;
  let prisma: PrismaClient;
  const reporter = randomUUID(), target = randomUUID();
  const query = `SELECT "targetType" FROM "Dispute" WHERE "targetId"=$1::uuid
    AND status IN ('OPEN','ASSIGNED','IN_PROGRESS','REOPENED')`;
  function names(plan: any): string[] {
    return [plan['Index Name'], ...(plan.Plans ?? []).flatMap(names)].filter(Boolean);
  }
  function blocks(plan: any) {
    return Number(plan['Shared Hit Blocks'] ?? 0) + Number(plan['Shared Read Blocks'] ?? 0);
  }

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !/^\/wiez_queue_validation_[a-zA-Z0-9_]+$/.test(url.pathname))
      throw new Error('Only isolated local queue validation database allowed');
    pool = new Pool({ connectionString: databaseUrl, max: 5 });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    await prisma.user.create({ data: { id: reporter, username: 'dispute-index-' + reporter, email: reporter + '@example.invalid' } });
    await pool.query(`INSERT INTO "Dispute" ("_id","type","reporterId","targetType","targetId","description","status","updatedAt")
      SELECT gen_random_uuid(),'ORDER'::"DisputeType",$1::uuid,'ORDER',gen_random_uuid(),'Synthetic index proof',
        CASE WHEN n%3=0 THEN 'RESOLVED'::"AdminDisputeStatus" ELSE 'OPEN'::"AdminDisputeStatus" END,now()
      FROM generate_series(1,12000) AS n`, [reporter]);
    await prisma.dispute.createMany({ data: [
      {id:randomUUID(),type:'ORDER',reporterId:reporter,targetType:' order ',targetId:target,description:'Active historical alias',status:'OPEN'},
      {id:randomUUID(),type:'PRODUCT',reporterId:reporter,targetType:'PRODUCT',targetId:target,description:'Unrelated active target type',status:'ASSIGNED'},
      {id:randomUUID(),type:'ORDER',reporterId:reporter,targetType:'ORDER',targetId:target,description:'Terminal order',status:'RESOLVED'},
    ] });
    await pool.query('ANALYZE "Dispute"');
  },30000);

  afterAll(async () => {
    await prisma?.dispute.deleteMany({where:{reporterId:reporter}});
    await prisma?.user.deleteMany({where:{id:reporter}});
    await prisma?.$disconnect();
    await pool?.end();
  },30000);

  it('uses target/status index, retains normalized and unrelated target types, and reads fewer blocks than old schema', async () => {
    const client=await pool.connect();
    try {
      const indexed=(await client.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+query,[target])).rows[0]['QUERY PLAN'][0].Plan;
      const indexedRows=(await client.query(query,[target])).rows.map(row=>row.targetType).sort();
      expect(indexedRows).toEqual([' order ','PRODUCT']);
      expect(indexedRows.filter(type=>type.trim().toUpperCase()==='ORDER')).toEqual([' order ']);
      expect(names(indexed)).toContain('Dispute_targetId_status_idx');
      // Temporarily compare old schema in the ONLY permitted disposable DB.
      // Roll back the index removal even if an assertion fails.
      await client.query('BEGIN');
      let unindexed: any;
      try {
        await client.query('DROP INDEX "Dispute_targetId_status_idx"');
        unindexed=(await client.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+query,[target])).rows[0]['QUERY PLAN'][0].Plan;
        expect((await client.query(query,[target])).rows.map(row=>row.targetType).sort()).toEqual(indexedRows);
      } finally { await client.query('ROLLBACK'); }
      expect(names(unindexed)).not.toContain('Dispute_targetId_status_idx');
      expect(blocks(indexed)).toBeLessThan(blocks(unindexed));
      expect(Number(indexed['Total Cost'])).toBeLessThan(Number(unindexed['Total Cost']));
      expect((await client.query("SELECT to_regclass('\"Dispute_targetId_status_idx\"') AS restored")).rows[0].restored).toBeTruthy();
      console.info('Dispute target/status actual EXPLAIN comparison', JSON.stringify({
        indexed: { names:names(indexed),blocks:blocks(indexed),cost:indexed['Total Cost'] },
        prior: { names:names(unindexed),blocks:blocks(unindexed),cost:unindexed['Total Cost'] },
        rows:indexedRows.length,
      }));
    } finally { client.release(); }
  },30000);
});
