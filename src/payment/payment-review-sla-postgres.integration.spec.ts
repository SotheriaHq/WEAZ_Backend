import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { NotificationType, PrismaClient, Role, UserStatus } from '@prisma/client';
import { ADMIN_PERMISSIONS } from 'src/admin/constants/permissions';
import { NotificationsService } from 'src/notifications/notifications.service';
import { PrismaPg } from '@prisma/adapter-pg';
import { withUtcDatabaseUrl } from 'src/prisma/database-connection';
import { paymentReviewSlaCandidatesQuery, type PaymentReviewSlaCandidate } from './payment-review-sla-query';

const { Client } = require('pg');
const integration = process.env.RUN_PAYMENT_REVIEW_SLA_PG_TESTS === '1' ? describe : describe.skip;

integration('payment review SLA on isolated local PostgreSQL', () => {
  jest.setTimeout(120_000);
  const now = new Date('2026-12-22T15:00:00Z');
  const hour = 60 * 60 * 1000;
  let admin: any;
  let database: string;
  let prisma: PrismaClient;
  let created = false;
  beforeAll(async () => {
    const source = new URL(process.env.DATABASE_URL ?? '');
    if (!['localhost','127.0.0.1','[::1]'].includes(source.hostname)) throw new Error('Payment SLA integration requires local PostgreSQL');
    database = `wiez_review_sla_${Date.now()}`;
    const adminUrl = new URL(source); adminUrl.pathname = '/postgres';
    const dbUrl = new URL(source); dbUrl.pathname = '/' + database;
    admin = new Client({ connectionString: adminUrl.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    const setup = new Client({ connectionString: dbUrl.toString() });
    await setup.connect();
    await setup.query(`
      CREATE TYPE "Role" AS ENUM ('SuperAdmin','Admin','User');
      CREATE TYPE "UserStatus" AS ENUM ('ACTIVE','SUSPENDED','DEACTIVATED');
      CREATE TABLE "User" ("_id" UUID PRIMARY KEY,"role" "Role" NOT NULL,"status" "UserStatus" NOT NULL);
      CREATE TABLE "AdminPermissionGrant" ("_id" UUID PRIMARY KEY,"userId" UUID NOT NULL REFERENCES "User"("_id"),"permissionCode" TEXT NOT NULL,UNIQUE("userId","permissionCode"));
      CREATE TABLE "PaymentAttempt" ("id" UUID PRIMARY KEY,"reference" TEXT NOT NULL,"buyerId" UUID,"provider" TEXT,"providerMode" TEXT,"status" TEXT,"confirmedAt" TIMESTAMP(3),"subjectType" TEXT,"customOrderId" UUID,"checkoutSessionId" UUID,"checkoutIntentId" UUID,"orderIds" TEXT[] NOT NULL DEFAULT '{}',"responseSnapshot" JSONB,"currency" TEXT);
      CREATE TABLE "CheckoutSession" ("id" UUID PRIMARY KEY,"status" TEXT);
      CREATE TABLE "Order" ("paymentReference" TEXT,"buyerId" UUID,"paymentStatus" TEXT);
      CREATE TABLE "CustomOrder" ("paymentReference" TEXT,"buyerId" UUID,"paymentStatus" TEXT,"checkoutIntentId" UUID);
      CREATE TABLE "CheckoutSessionLine" ("checkoutSessionId" UUID,"status" TEXT,"orderId" UUID,"customOrderId" UUID);
      CREATE TABLE "LateCaptureRecovery" ("paymentAttemptId" UUID,"detectedAt" TIMESTAMP(3),"captureAmount" DECIMAL,"status" TEXT);
      CREATE TABLE "PaymentCaptureEvidence" ("id" UUID PRIMARY KEY,"paymentAttemptId" UUID,"createdAt" TIMESTAMP(3),"amountMinor" BIGINT,"disposition" TEXT,"providerTransactionId" TEXT);
      CREATE TABLE "PaymentCaptureRefund" ("captureEvidenceId" UUID,"status" TEXT);
      CREATE TABLE "PaymentEvent" ("paymentAttemptId" UUID,"type" TEXT,"createdAt" TIMESTAMP(3),"payload" JSONB);
    `);
    await setup.query(readFileSync(join(process.cwd(),'prisma/migrations/20261229121500_payment_review_sla_markers/migration.sql'),'utf8'));
    await setup.end();
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: withUtcDatabaseUrl(dbUrl.toString()) }) } as any);
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin?.end();
  });

  async function attempt(reference: string, status: string, confirmedAt: Date | null, snapshot: object = {}, sessionId: string | null = null) {
    const id = randomUUID(), buyer = randomUUID();
    await prisma.$executeRaw`INSERT INTO "PaymentAttempt" ("id","reference","buyerId","provider","providerMode","status","confirmedAt","subjectType","checkoutSessionId","responseSnapshot","currency")
      VALUES (${id}::uuid,${reference},${buyer}::uuid,'PAYSTACK','live',${status},${confirmedAt},'UNIFIED_CHECKOUT',${sessionId}::uuid,${JSON.stringify(snapshot)}::jsonb,'NGN')`;
    return id;
  }
  async function discrepancy(id: string, reasons: string[], rawStatus: string, recordedAt: Date, transactionId: string) {
    await prisma.$executeRaw`INSERT INTO "PaymentEvent" ("paymentAttemptId","type","createdAt","payload")
      VALUES (${id}::uuid,'PROVIDER_EVIDENCE_DISCREPANCY',${recordedAt},${JSON.stringify({reasons,rawStatus,transactionId,currency:'NGN',amountMinor:9908630,expectedMinor:9750000})}::jsonb)`;
  }

  it('selects capture evidence, not ordinary pending or completed/refunded/identity-mismatched payments; dedupes stages and revalidates', async () => {
    const cutoff = new Date(now.getTime()-2*hour);
    const older = new Date(now.getTime()-50*hour);
    const exact = await attempt('TH-UC-review','PROCESSING',null,{providerEvidenceReview:{outcome:'DISCREPANCY',transactionId:'tx'}}); 
    await discrepancy(exact,['OVERPAID'],'success',cutoff,'tx');
    const missing = await attempt('TH-UC-unconfirmed','PROCESSING',null,{providerEvidenceReview:{outcome:'DISCREPANCY',transactionId:'bad'}});
    await discrepancy(missing,['REFERENCE_MISMATCH','OVERPAID'],'success',older,'bad');
    const pending = await attempt('TH-UC-pending','PROCESSING',null,{providerEvidenceReview:{outcome:'INCOMPLETE',transactionId:'pending'}});
    await discrepancy(pending,['OVERPAID'],'pending',older,'pending');
    const paidSession = randomUUID();
    await prisma.$executeRaw`INSERT INTO "CheckoutSession" VALUES (${paidSession}::uuid,'PAID')`;
    const captured = await attempt('TH-UC-paid-awaiting-order','PAID',older,{},paidSession);
    const completedSession = randomUUID();
    await prisma.$executeRaw`INSERT INTO "CheckoutSession" VALUES (${completedSession}::uuid,'COMPLETED')`;
    await prisma.$executeRaw`INSERT INTO "CheckoutSessionLine" VALUES (${completedSession}::uuid,'COMMITTED',${randomUUID()}::uuid,NULL)`;
    await attempt('TH-UC-success','PAID',older,{},completedSession);
    const direct = await attempt('TH-CO-direct','PAID',older);
    await prisma.$executeRaw`UPDATE "PaymentAttempt" SET "subjectType"='CUSTOM_ORDER' WHERE "id"=${direct}::uuid`;
    await prisma.$executeRaw`INSERT INTO "CustomOrder" ("paymentReference","buyerId","paymentStatus") SELECT "reference","buyerId",'PAID' FROM "PaymentAttempt" WHERE "id"=${direct}::uuid`;
    const late = await attempt('TH-UC-late','EXPIRED',null);
    await prisma.$executeRaw`INSERT INTO "LateCaptureRecovery" VALUES (${late}::uuid,${older},1000,'REFUND_PENDING')`;
    const refunded = await attempt('TH-UC-refunded','EXPIRED',null);
    await prisma.$executeRaw`INSERT INTO "LateCaptureRecovery" VALUES (${refunded}::uuid,${older},1000,'REFUNDED')`;
    const extra = await attempt('TH-UC-extra','PAID',older,{},completedSession);
    const evidenceId = randomUUID();
    await prisma.$executeRaw`INSERT INTO "PaymentCaptureEvidence" VALUES (${evidenceId}::uuid,${extra}::uuid,${older},1000,'EXCESS_REVIEW','extra-tx')`;
    expect((await prisma.$queryRaw<PaymentReviewSlaCandidate[]>(paymentReviewSlaCandidatesQuery(now, 60))).map(row=>row.id).sort()).toEqual([exact,captured,late,extra].sort());
    await prisma.paymentReviewSlaMarker.create({data:{paymentAttemptId:exact,stage:'BUYER_2H',captureObservedAt:cutoff}});
    expect(await prisma.$queryRaw(paymentReviewSlaCandidatesQuery(now,60,exact))).toEqual([]);
    expect(await prisma.$queryRaw(paymentReviewSlaCandidatesQuery(new Date(now.getTime()+22*hour),60,exact))).toHaveLength(1);
    await prisma.$executeRaw`UPDATE "PaymentAttempt" SET "responseSnapshot"='{}'::jsonb WHERE "id"=${exact}::uuid`;
    expect(await prisma.$queryRaw(paymentReviewSlaCandidatesQuery(new Date(now.getTime()+24*hour),60,exact))).toEqual([]);
    await prisma.$executeRaw`INSERT INTO "PaymentCaptureRefund" VALUES (${evidenceId}::uuid,'SETTLED')`;
    expect(await prisma.$queryRaw(paymentReviewSlaCandidatesQuery(now,60,extra))).toEqual([]);
    await prisma.$executeRaw`UPDATE "LateCaptureRecovery" SET "status"='REFUNDED' WHERE "paymentAttemptId"=${late}::uuid`;
    expect(await prisma.$queryRaw(paymentReviewSlaCandidatesQuery(now,60,late))).toEqual([]);
  });

  it('stages Finance escalation only for active authorized administrators, excluding inactive accounts before the recipient limit', async () => {
    const makeRecipient = async (role: Role, status: UserStatus, financePermission: boolean) => {
      const id = randomUUID();
      await prisma.$executeRaw`INSERT INTO "User" ("_id","role","status") VALUES (${id}::uuid,${role}::"Role",${status}::"UserStatus")`;
      if (financePermission) {
        await prisma.$executeRaw`INSERT INTO "AdminPermissionGrant" ("_id","userId","permissionCode")
          VALUES (${randomUUID()}::uuid,${id}::uuid,${ADMIN_PERMISSIONS.PAYOUTS_READ})`;
      }
      return id;
    };

    // An excess of inactive but otherwise eligible recipients must not use up
    // the batch cap or count as a successful notification to a live operator.
    for (let i = 0; i < 26; i++) {
      await makeRecipient(Role.Admin, i % 2 === 0 ? UserStatus.SUSPENDED : UserStatus.DEACTIVATED, true);
    }
    await makeRecipient(Role.SuperAdmin, UserStatus.DEACTIVATED, false);
    await makeRecipient(Role.Admin, UserStatus.ACTIVE, false);
    await makeRecipient(Role.User, UserStatus.ACTIVE, true);
    const activeAdmin = await makeRecipient(Role.Admin, UserStatus.ACTIVE, true);
    const activeSuperAdmin = await makeRecipient(Role.SuperAdmin, UserStatus.ACTIVE, false);

    // Execute the actual Prisma recipient query. Stub only outbox staging: this
    // fixture must not dispatch email, push or notification to any real service.
    const service = Object.create(NotificationsService.prototype) as NotificationsService;
    const stage = jest.fn(async (_tx: unknown, events: Array<{ recipientId: string }>) => events.length);
    (service as any).stageSystemDecisionEvents = stage;
    const alert = { id: randomUUID(), title: 'Fixture', message: 'Synthetic escalation', severity: 'CRITICAL', event: 'fixture' };
    const result = await prisma.$transaction(tx => service.stageFinancePaymentReviewEscalation(tx, alert));
    expect(result).toBe(2);
    expect(stage).toHaveBeenCalledTimes(1);
    const events = stage.mock.calls[0][1];
    expect(events.map(event => event.recipientId).sort()).toEqual([activeAdmin, activeSuperAdmin].sort());
    for (const event of events) {
      expect(event).toMatchObject({ type: NotificationType.ADMIN_ACTION, opts: { suppressEmail: true, suppressPush: true } });
    }
    await prisma.$executeRaw`UPDATE "User" SET "status"='DEACTIVATED'::"UserStatus"`;
    const none = await prisma.$transaction(tx => service.stageFinancePaymentReviewEscalation(tx, alert));
    expect(none).toBe(0);
    expect(stage.mock.calls[1][1]).toEqual([]);
  });
});
