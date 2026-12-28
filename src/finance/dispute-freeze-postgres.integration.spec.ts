import { PayoutService } from 'src/payout/payout.service';
import { randomUUID } from 'crypto';
import { LedgerService } from './ledger.service';
import { BrandBalanceService } from './brand-balance.service';
import { StandardOrderEscrowService } from './standard-order-escrow.service';
import { StandardOrderRefundsService } from './standard-order-refunds.service';
import { claimStandardRefundSubmission } from './standard-refund-lease-query';
import { ReconciliationService } from './reconciliation.service';
import { estimatePaystackLocalCustomerFee, PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from 'src/payment/paystack-customer-fee';
import { PrismaClient, Prisma, AdminAuditAction } from '@prisma/client';
import { CustomOrderAdminService } from 'src/custom-order-admin/custom-order-admin.service';
import { PrismaPg } from '@prisma/adapter-pg';
import { withUtcDatabaseUrl } from 'src/prisma/database-connection';
import {
  loadBrandPosition,
  loadDisputeFrozenByOrder,
  loadDisputeFrozenTotal,
} from './brand-position-query';

/**
 * Runs the frozen-for-dispute SQL against a local, fully migrated PostgreSQL
 * database. Existing fixtures roll back; the final contention test commits synthetic rows only to this disposable database for cross-transaction visibility.
 * Enable only with RUN_DISPUTE_FREEZE_PG_TESTS=1 and the dedicated loopback
 * database `wiez_dispute_freeze_validation_<run>_<attempt>` created by CI.
 */
const integration =
  process.env.RUN_DISPUTE_FREEZE_PG_TESTS === '1' ? describe : describe.skip;

class Rollback extends Error {}

integration('dispute freeze on local PostgreSQL', () => {
  jest.setTimeout(60_000);
  let prisma: PrismaClient;

  beforeAll(() => {
    const source = new URL(process.env.DATABASE_URL ?? '');
    const expectedDatabase = `/wiez_dispute_freeze_validation_${process.env.GITHUB_RUN_ID}_${process.env.GITHUB_RUN_ATTEMPT}`;
    if (process.env.GITHUB_ACTIONS !== 'true' || source.protocol !== 'postgresql:' ||
        !['localhost', '127.0.0.1', '[::1]'].includes(source.hostname) ||
        !/^\/wiez_dispute_freeze_validation_\d+_\d+$/.test(expectedDatabase) ||
        source.pathname !== expectedDatabase || source.search || source.hash) {
      throw new Error('Dispute freeze tests require the dedicated disposable loopback PostgreSQL database');
    }
    prisma = new PrismaClient({
      adapter: new PrismaPg({
        connectionString: withUtcDatabaseUrl(source.toString()),
      }),
    });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  async function inRolledBackTransaction(
    work: (tx: Prisma.TransactionClient) => Promise<void>,
    skipUnrelatedForeignKeys = true,
  ) {
    try {
      await prisma.$transaction(async (tx) => {
        // Seed only the columns this query reads; skip unrelated foreign keys.
        if (skipUnrelatedForeignKeys) {
          await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
        }
        await work(tx);
        throw new Rollback();
      }, { timeout: 30_000 });
      throw new Error('Disposable test transaction did not roll back');
    } catch (error) {
      // Only our intentional rollback is success; retain the original error
      // and assertion stack for unexpected schema or accounting failures.
      if (!(error instanceof Rollback)) throw error;
    }
  }

  async function seedOrder(
    tx: Prisma.TransactionClient,
    brandId: string,
    allocations: Array<{ type: string; net: number; status: string }>,
  ) {
    const orderId = randomUUID();
    await tx.$executeRawUnsafe(
      `INSERT INTO "CustomOrder" (id, "brandId", "buyerId", "sourceType", "sourceId", "sourceTitleSnapshot",
        "configurationId", "configurationVersionId", "baseProductionChargeSnapshot", "fabricCostPerYardSnapshot",
        "computedYards", "internalPriceBreakdownJson", "buyerPriceSummaryJson", "measurementSnapshotJson",
        "measurementConfirmedAt", "productionLeadDaysSnapshot", "deliveryMinDaysSnapshot", "deliveryMaxDaysSnapshot", "updatedAt")
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'PRODUCT', $4::uuid, 'Test', $5::uuid, $6::uuid, 0, 0, 0, '{}', '{}', '{}', now(), 1, 1, 1, now())`,
      orderId,
      brandId,
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    );
    for (const allocation of allocations) {
      await tx.$executeRawUnsafe(
        `INSERT INTO "CustomOrderLedgerAllocation" (id, "customOrderId", "allocationType", amount, "netBrandAmount", status, "updatedAt")
         VALUES ($1::uuid, $2::uuid, $3::"CustomOrderLedgerAllocationType", $4, $4, $5::"CustomOrderLedgerAllocationStatus", now())`,
        randomUUID(),
        orderId,
        allocation.type,
        allocation.net,
        allocation.status,
      );
    }
    return orderId;
  }

  async function openDispute(
    tx: Prisma.TransactionClient,
    orderId: string,
    status = 'ADMIN_REVIEW',
  ) {
    const id = randomUUID();
    await tx.$executeRawUnsafe(
      `INSERT INTO "CustomOrderDispute" (id, "customOrderId", "openedById", status, "reasonType", "updatedAt")
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::"CustomOrderDisputeStatus", 'MATERIAL_DEFECT', now())`,
      id,
      orderId,
      randomUUID(),
      status,
    );
    return id;
  }

  async function release(
    tx: Prisma.TransactionClient,
    orderId: string,
    disputeId: string,
  ) {
    await tx.$executeRawUnsafe(
      `INSERT INTO "CustomOrderDisputeFundsRelease" (id, "customOrderId", "disputeId", "releasedById", reason, amount)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'Reviewed evidence, brand is owed this', 0)`,
      randomUUID(),
      orderId,
      disputeId,
      randomUUID(),
    );
  }

  it('FIN-01/02: a settled prior payout, later refund and new earnings reconcile the negative brand position exactly once', async () => {
    await inRolledBackTransaction(async (tx) => {
      // No provider or live account: all records and outcomes are explicitly synthetic.
      const suffix = randomUUID();
      const owner = await tx.user.create({ data: { id: randomUUID(), username: `fin-brand-${suffix}`, email: `fin-brand-${suffix}@example.invalid`, type: 'BRAND' } });
      const buyer = await tx.user.create({ data: { id: randomUUID(), username: `fin-buyer-${suffix}`, email: `fin-buyer-${suffix}@example.invalid` } });
      const brand = await tx.brand.create({ data: { id: randomUUID(), name: 'Synthetic negative balance brand', ownerId: owner.id } });
      const ledger = new LedgerService(prisma as any);
      const debts = new BrandBalanceService(prisma as any);
      const payoutSources = new PayoutService(prisma as any, {} as any, {} as any, {} as any, {} as any, {} as any, debts);
      const escrow = new StandardOrderEscrowService(prisma as any, {} as any, ledger, {} as any, {} as any, debts);
      const reconciliation = new ReconciliationService(prisma as any);
      // Reuse the single outer rollback transaction; production service still
      // runs its real owned lease, identity linking, settlement and audit path.
      const transactionFacade = { $transaction: async (work: (client: Prisma.TransactionClient) => Promise<unknown>) => work(tx) };
      const forbiddenProvider = new Proxy({}, { get() { throw new Error('Provider calls forbidden in this fixture'); } });
      const refunds = new StandardOrderRefundsService(transactionFacade as any, escrow, {} as any, forbiddenProvider as any);
      const d = (n: number | string) => new Prisma.Decimal(n);
      const run = { id: randomUUID(), scope: 'LEDGER_INTEGRITY', cutoffAt: new Date(Date.now() + 60_000) };
      const references: string[] = [];
      const orders: string[] = [];
      const wallet = async () => (await tx.ledgerAccount.findFirstOrThrow({ where: { code: `BRAND_WALLET:${brand.id}`, currency: 'NGN' } })).currentBalance.toFixed(2);
      const assertPosition = async (expected: string) => {
        expect(await wallet()).toBe(expected);
        const position = await loadBrandPosition(tx, brand.id, 'NGN');
        expect(position.ledgerPosition.toFixed(2)).toBe(expected);
        expect(position.position.toFixed(2)).toBe(expected);
        const result = await (reconciliation as any).pageBrandPositions(tx, run, null);
        const item = result.items.find((row: any) => row.referenceId === brand.id && row.currency === 'NGN');
        expect(item).toMatchObject({ status: 'MATCHED', expectedAmount: d(expected), actualAmount: d(expected) });
      };
      async function releasedOrder(gross: number, buyerFee = false) {
        const id = randomUUID(), reference = `synthetic-payment-${id}`;
        const fee = buyerFee ? estimatePaystackLocalCustomerFee(gross * 100) : null;
        const order = await tx.order.create({ data: { id, brandId: brand.id, buyerId: buyer.id,
          customerName: 'Synthetic buyer', items: [], totalAmount: gross, status: 'DELIVERED',
          paymentStatus: 'PAID', paymentMethod: 'PAYSTACK', paymentReference: reference, paidAt: new Date() } });
        const attempt = await tx.paymentAttempt.create({ data: { buyerId: buyer.id, orderIds: [id],
          reference, provider: 'PAYSTACK', providerMode: 'test', paystackEnvironment: 'test', paystackMerchantId: `synthetic-merchant-${suffix}`, paymentMethod: 'PAYSTACK', status: 'PAID',
          amount: gross, settlementAmount: gross, currency: 'NGN', providerReference: reference,
          providerTransactionId: `synthetic-capture-${id}`,
          ...(fee ? { requestSnapshot: { customerFeePolicy: PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY },
            responseSnapshot: { providerVerificationFeesMinor: String(fee.feeMinor),
              providerVerificationAmount: fee.grossMinor / 100, providerVerificationCurrency: 'NGN',
              providerCustomerFeeBreakdown: { outcome: 'PROVEN', ...fee } } } : {}) } });
        const first = gross * .3, second = gross - first;
        const hold = await tx.escrowHold.create({ data: { orderId: id, brandId: brand.id, buyerId: buyer.id,
          totalAmount: gross, commissionRate: 10, commissionAmount: gross * .1, netBrandAmount: gross * .9,
          firstReleaseAmount: first, firstReleaseCommissionAmount: first * .1, firstReleaseNetAmount: first * .9,
          secondReleaseAmount: second, secondReleaseCommissionAmount: second * .1, secondReleaseNetAmount: second * .9,
          status: 'RELEASED', firstReleasedAt: new Date(), secondReleasedAt: new Date(), currency: 'NGN' } });
        // Persisted paid/released fixture; actual ledger posting and exact replay use the service.
        for (let i = 0; i < 2; i++) {
          await ledger.postStandardOrderPaymentReceived(tx, hold);
          await ledger.postStandardOrderShipmentRelease(tx, hold);
          await ledger.postStandardOrderFinalRelease(tx, hold);
          if (fee) await ledger.postBuyerFundedPaymentProviderFee(tx, { paymentAttemptId: attempt.id, paymentReference: reference, feeAmount: d(fee.feeMinor).div(100), currency: 'NGN' });
        }
        await debts.reconcileRecoveries(tx, brand.id, 'NGN', { orderId: id });
        references.push(attempt.id);
        orders.push(order.id);
        return { order, attempt, hold };
      }

      const original = await releasedOrder(1000);
      await assertPosition('900.00');
      const payout = await tx.payout.create({ data: { id: randomUUID(), brandId: brand.id, amount: 700,
        currency: 'NGN', status: 'PAID', provider: 'PAYSTACK', providerTransferId: `synthetic-transfer-${suffix}`,
        providerTransferReference: `synthetic-payout-${suffix}`, providerTransferStatus: 'success', paidAt: new Date() } });
      await (payoutSources as any).reserveLedgerSources(tx, brand.id, payout.id, 700, 'NGN');
      const priorSources = await tx.payoutLedgerSourceAllocation.findMany({ where: { payoutId: payout.id }, orderBy: { id: 'asc' } });
      expect(priorSources.reduce((sum, source) => sum.plus(source.amount), d(0)).toFixed(2)).toBe('700.00');
      await ledger.postPayoutDisbursed(tx, payout);
      await ledger.postPayoutDisbursed(tx, payout);
      await assertPosition('200.00');
      const refund = await tx.standardOrderRefund.create({ data: { requestKey: `synthetic-refund-${suffix}`,
        orderId: original.order.id, paymentAttemptId: original.attempt.id, escrowHoldId: original.hold.id,
        provider: 'PAYSTACK', trigger: 'RETURN', reason: 'Synthetic liability fixture',
        amount: 1000, currency: 'NGN', settlementAmount: 1000, settlementCurrency: 'NGN', breakdownJson: {},
        status: 'REQUESTED', nextAttemptAt: new Date(Date.now() - 1000) } });
      for (let i = 0; i < 2; i++) await escrow.reserveRefund(tx, { orderId: original.order.id, refundId: refund.id, reason: refund.reason });
      await assertPosition('-700.00');
      const adjustment = await tx.brandBalanceAdjustment.findUniqueOrThrow({ where: { sourceKey: `standard-order-refund:${refund.id}` } });
      expect(adjustment).toMatchObject({ brandId: brand.id, orderId: original.order.id, type: 'REFUND_CLAWBACK', status: 'PARTIALLY_RECOVERED' });
      expect(adjustment.amount.toFixed(2)).toBe('900.00');
      expect(adjustment.recoveredAmount.toFixed(2)).toBe('200.00');
      // Emulate a successful provider result without contacting a provider.
      // Claim via the actual authoritative lease and link the synthetic provider
      // identity using the service before invoking its real completion path.
      const lease = randomUUID();
      const providerRefundId = `simulated:${refund.id}`;
      expect(await claimStandardRefundSubmission(tx, refund.id, lease, 5)).toBe(1);
      expect(await (refunds as any).linkProviderResult(refund.id, lease, providerRefundId)).toBe(true);
      expect(await (refunds as any).complete(refund.id, 'SIMULATED_PROCESSED', true, randomUUID())).toBe(false);
      expect(await (refunds as any).complete(refund.id, 'SIMULATED_PROCESSED', true, lease)).toBe(true);
      expect(await (refunds as any).complete(refund.id, 'SIMULATED_PROCESSED', true, lease)).toBe(false);
      const ownerLinks = await tx.providerRefundIdentity.findMany({ where: { standardRefundId: refund.id } });
      expect(ownerLinks).toHaveLength(1);
      expect(ownerLinks[0]).toMatchObject({ paymentAttemptId: original.attempt.id, providerRefundId, provider: 'PAYSTACK' });
      const audit = await tx.paymentEvent.findMany({ where: { paymentAttemptId: original.attempt.id, type: 'STANDARD_ORDER_REFUND_SETTLED' } });
      expect(audit).toHaveLength(1);
      expect(audit[0].payload).toMatchObject({ refundId: refund.id, orderId: original.order.id,
        amount: '1000.00', currency: 'NGN', providerStatus: 'SIMULATED_PROCESSED', simulated: true });
      await assertPosition('-700.00');
      const next = await releasedOrder(500, true);
      await assertPosition('-250.00');
      const partial = await tx.brandBalanceAdjustment.findUniqueOrThrow({ where: { id: adjustment.id } });
      expect(partial.recoveredAmount.toFixed(2)).toBe('650.00');
      const final = await releasedOrder(400);
      await assertPosition('110.00');
      await debts.reconcileRecoveries(tx, brand.id, 'NGN', { orderId: final.order.id });
      const recovered = await tx.brandBalanceAdjustment.findUniqueOrThrow({ where: { id: adjustment.id } });
      expect(recovered.status).toBe('RECOVERED');
      expect(recovered.recoveredAmount.toFixed(2)).toBe('900.00');
      const recoveryRows = await tx.brandBalanceRecovery.findMany({ where: { adjustmentId: adjustment.id } });
      expect(recoveryRows.map(row => [row.orderId, row.amount.toFixed(2)]).sort()).toEqual(
        [[original.order.id, '200.00'], [next.order.id, '450.00'], [final.order.id, '250.00']].sort());
      // Register, provider-identified fixture and journal references reconcile.
      const register = await tx.order.findMany({ where: { id: { in: orders } } });
      expect(register.map(row => [row.id, row.totalAmount.toFixed(2), row.paymentStatus]).sort()).toEqual(
        [[original.order.id, '1000.00', 'REFUNDED'], [next.order.id, '500.00', 'PAID'], [final.order.id, '400.00', 'PAID']].sort());
      const settled = await tx.standardOrderRefund.findUniqueOrThrow({ where: { id: refund.id } });
      expect(settled).toMatchObject({ orderId: original.order.id, paymentAttemptId: original.attempt.id,
        status: 'SETTLED', providerRefundId });
      const ids = [...orders, ...references, payout.id, refund.id];
      const journals = await tx.ledgerTransaction.findMany({ where: { referenceId: { in: ids } }, include: { entries: true } });
      expect(journals).toHaveLength(14); // three orders × three, one payout, two refund, two buyer fee
      expect(new Set(journals.map(j => j.idempotencyKey)).size).toBe(journals.length);
      expect(journals.filter(j => j.referenceId === refund.id).map(j => j.type).sort()).toEqual(['REFUND_ISSUED', 'REVERSAL']);
      for (const j of journals) {
        const sum = (direction: string) => j.entries.filter(e => e.direction === direction).reduce((n, e) => n.plus(e.amount), d(0));
        expect(sum('DEBIT').equals(sum('CREDIT'))).toBe(true);
      }
      const payments = await (reconciliation as any).pagePaymentAttempts(tx, run, null);
      const exactPayments = payments.items.filter((row: any) => references.includes(row.referenceId));
      expect(exactPayments).toHaveLength(3);
      expect(exactPayments.every((row: any) => row.status === 'MATCHED')).toBe(true);
      expect(exactPayments.find((row: any) => row.referenceId === next.attempt.id).detailsJson.fee).toMatchObject({ status: 'POSTED', buyerFeeClearingStatus: 'MATCHED' });
      const payouts = await (reconciliation as any).pagePayouts(tx, run, null);
      expect(payouts.items.find((row: any) => row.referenceId === payout.id)).toMatchObject({ status: 'MATCHED', expectedAmount: d(700), actualAmount: d(700) });
      // Actual allocator under the same rollback-only database, without
      // provider, admission, OTP, or transfer execution. New reservations must
      // be attributed to the residual final earning, never the old refund.
      const pending = async (amount: number) => tx.payout.create({ data: {
        id: randomUUID(), brandId: brand.id, amount, currency: 'NGN', status: 'PENDING_APPROVAL',
      } });
      // Legacy display copy is not authoritative release-stage metadata.
      await tx.ledgerTransaction.update({ where: { idempotencyKey: `ledger:order:${final.order.id}:final_release` }, data: { description: 'Shipment wording in a final-release fixture' } });
      const first = await pending(60);
      await (payoutSources as any).reserveLedgerSources(tx, brand.id, first.id, 60, 'NGN');
      const second = await pending(50);
      await (payoutSources as any).reserveLedgerSources(tx, brand.id, second.id, 50, 'NGN');
      const allocations = await tx.payoutLedgerSourceAllocation.findMany({
        where: { payoutId: { in: [first.id, second.id] } },
        include: { ledgerEntry: { include: { transaction: true } } },
      });
      expect(allocations).toHaveLength(2);
      expect(allocations.map(row => row.amount.toFixed(2)).sort()).toEqual(['50.00', '60.00']);
      expect(allocations.every(row => row.escrowHoldId === final.hold.id &&
        row.releaseStage === 'FINAL_PORTION' &&
        row.ledgerEntry.transaction.referenceId === final.order.id)).toBe(true);
      expect(new Set(allocations.map(row => row.ledgerEntryId)).size).toBe(1);
      expect(await tx.payoutLedgerSourceAllocation.findMany({ where: { payoutId: payout.id }, orderBy: { id: 'asc' } })).toEqual(priorSources);
      expect((await loadBrandPosition(tx, brand.id, 'NGN')).position.toFixed(2)).toBe('0.00');
      const stale = await pending(1);
      await expect((payoutSources as any).reserveLedgerSources(tx, brand.id, stale.id, 1, 'NGN')).rejects.toThrow('Payout source attribution requires reconciliation');
      expect(await tx.payoutLedgerSourceAllocation.count({ where: { payoutId: stale.id } })).toBe(0);

    }, false);
  });

  it('freezes, unfreezes on release or resolution, and refreezes for a new dispute', async () => {
    await inRolledBackTransaction(async (tx) => {
      const brandId = randomUUID();
      const disputed = await seedOrder(tx, brandId, [
        {
          type: 'BRAND_ACCEPTANCE_PORTION',
          net: 55440,
          status: 'PAYOUT_ELIGIBLE',
        },
        { type: 'FINAL_COMPLETION_PORTION', net: 10000, status: 'HELD' },
      ]);
      await seedOrder(tx, brandId, [
        {
          type: 'BRAND_ACCEPTANCE_PORTION',
          net: 20000,
          status: 'PAYOUT_ELIGIBLE',
        },
        { type: 'FINAL_COMPLETION_PORTION', net: 5000, status: 'PAID_OUT' },
      ]);

      let position = await loadBrandPosition(tx, brandId, 'NGN');
      expect(position.frozenForDispute.toNumber()).toBe(0);
      expect(position.position.toNumber()).toBe(80440);

      const first = await openDispute(tx, disputed);
      position = await loadBrandPosition(tx, brandId, 'NGN');
      expect(position.frozenForDispute.toNumber()).toBe(55440);
      expect(position.released.toNumber()).toBe(80440);
      expect(position.withdrawable.toNumber()).toBe(25000);
      expect(position.position.toNumber()).toBe(25000);
      expect(position.ledgerPosition.toNumber()).toBe(80440);
      expect(
        (await loadDisputeFrozenByOrder(tx, [disputed]))
          .get(disputed)
          ?.toNumber(),
      ).toBe(55440);
      expect(
        (await loadDisputeFrozenTotal(tx, 'NGN')).toNumber(),
      ).toBeGreaterThanOrEqual(55440);

      await release(tx, disputed, first);
      position = await loadBrandPosition(tx, brandId, 'NGN');
      expect(position.frozenForDispute.toNumber()).toBe(0);
      expect(position.position.toNumber()).toBe(80440);

      await tx.$executeRawUnsafe(
        `UPDATE "CustomOrderDispute" SET status = 'RESOLVED' WHERE id = $1::uuid`,
        first,
      );
      const second = await openDispute(tx, disputed, 'AWAITING_PARTY_CONSENT');
      position = await loadBrandPosition(tx, brandId, 'NGN');
      expect(position.frozenForDispute.toNumber()).toBe(55440);

      await tx.$executeRawUnsafe(
        `UPDATE "CustomOrderDispute" SET status = 'CLOSED' WHERE id = $1::uuid`,
        second,
      );
      position = await loadBrandPosition(tx, brandId, 'NGN');
      expect(position.frozenForDispute.toNumber()).toBe(0);
    });
  });


  it('persists the actual service release and audit, with a reason, exactly once on real PostgreSQL', async () => {
    await inRolledBackTransaction(async (tx) => {
      const suffix = randomUUID();
      // Fully synthetic account/brand/configuration rows, with normal FK
      // enforcement. This is the actual service/database path, not a provider.
      const staff = await tx.user.create({
        data: { id: randomUUID(), username: `disp04-admin-${suffix}`, email: `disp04-admin-${suffix}@example.invalid`, role: 'Admin' },
      });
      const buyer = await tx.user.create({
        data: { id: randomUUID(), username: `disp04-buyer-${suffix}`, email: `disp04-buyer-${suffix}@example.invalid` },
      });
      const owner = await tx.user.create({
        data: { id: randomUUID(), username: `disp04-brand-${suffix}`, email: `disp04-brand-${suffix}@example.invalid`, type: 'BRAND' },
      });
      const brand = await tx.brand.create({
        data: { id: randomUUID(), name: 'Synthetic dispute release brand', ownerId: owner.id },
      });
      const basis = await tx.customFabricRuleBasis.create({
        data: { label: 'Synthetic basis', brandId: brand.id },
      });
      const sourceId = randomUUID();
      const configuration = await tx.customOrderConfiguration.create({
        data: {
          brandId: brand.id, sourceType: 'PRODUCT', sourceId, title: 'Synthetic configuration',
          fabricRuleBasisId: basis.id, baseProductionCharge: 55440, fabricCostPerYard: 0,
          productionLeadDays: 1, deliveryMinDays: 1, deliveryMaxDays: 1,
          deliveryScope: 'Synthetic', revisionPolicy: 'Synthetic', returnPolicy: 'Synthetic',
          defectPolicy: 'Synthetic', fabricSourcingMode: 'BRAND_SOURCED',
        },
      });
      const version = await tx.customOrderConfigurationVersion.create({
        data: { configurationId: configuration.id, version: 1, snapshotJson: {}, createdById: owner.id },
      });
      const order = await tx.customOrder.create({
        data: {
          brandId: brand.id, buyerId: buyer.id, sourceType: 'PRODUCT', sourceId,
          sourceTitleSnapshot: 'Synthetic frozen order', configurationId: configuration.id,
          configurationVersionId: version.id, status: 'DISPUTED', lane: 'ACTIVE',
          baseProductionChargeSnapshot: 55440, fabricCostPerYardSnapshot: 0, computedYards: 0,
          internalPriceBreakdownJson: {}, buyerPriceSummaryJson: {}, measurementSnapshotJson: {},
          measurementConfirmedAt: new Date(), productionLeadDaysSnapshot: 1,
          deliveryMinDaysSnapshot: 1, deliveryMaxDaysSnapshot: 1, currency: 'NGN',
        },
      });
      await tx.customOrderLedgerAllocation.create({
        data: { customOrderId: order.id, allocationType: 'BRAND_ACCEPTANCE_PORTION',
          amount: 55440, netBrandAmount: 55440, status: 'PAYOUT_ELIGIBLE', currency: 'NGN' },
      });
      const dispute = await tx.customOrderDispute.create({
        data: { customOrderId: order.id, openedById: buyer.id, status: 'ADMIN_REVIEW', reasonType: 'MATERIAL_DEFECT' },
      });
      const ledger = () => tx.customOrderLedgerAllocation.findMany({
        where: { customOrderId: order.id }, orderBy: { id: 'asc' },
        select: { id: true, amount: true, netBrandAmount: true, status: true, payoutId: true },
      });
      const beforeLedger = await ledger();
      const before = await loadBrandPosition(tx, brand.id, 'NGN');
      expect(before.frozenForDispute.toFixed(2)).toBe('55440.00');
      expect(before.withdrawable.toFixed(2)).toBe('0.00');
      const unusedDependency = new Proxy({}, {
        get() { throw new Error('No side effect, refund, payout, or provider dependency may be used in this test'); },
      }) as never;
      // The service starts its own security transaction. Adapt that one call
      // to the already-open real PostgreSQL transaction so every assertion,
      // release row, and audit row is rolled back together. The separate
      // mounted actual guard suite covers route permission/critical action.
      const service = new CustomOrderAdminService(
        { $transaction: (work: (client: Prisma.TransactionClient) => Promise<unknown>) => work(tx) } as never,
        unusedDependency, unusedDependency, unusedDependency, unusedDependency,
      );
      const releases = () => tx.customOrderDisputeFundsRelease.findMany({ where: { customOrderId: order.id } });
      const audits = () => tx.adminAuditLog.findMany({ where: { targetType: 'CustomOrder', targetId: order.id, action: AdminAuditAction.ADMIN_DISPUTE_FUNDS_RELEASE } });
      await expect(service.releaseDisputeFrozenFunds(order.id, { reason: '   ' }, staff.id))
        .rejects.toMatchObject({ response: expect.objectContaining({ code: 'DISPUTE_FUNDS_RELEASE_REASON_REQUIRED' }) });
      expect(await releases()).toHaveLength(0);
      expect(await audits()).toHaveLength(0);
      expect((await loadBrandPosition(tx, brand.id, 'NGN')).frozenForDispute.toFixed(2)).toBe('55440.00');

      const reason = 'Synthetic reviewed evidence supports release';
      const result = await service.releaseDisputeFrozenFunds(order.id, { reason: `  ${reason}  ` }, staff.id);
      expect(result.statusCode).toBe(201);
      expect(result.data.created).toBe(true);
      const [record] = await releases();
      expect(record).toMatchObject({
        id: result.data.release.id, customOrderId: order.id, disputeId: dispute.id,
        releasedById: staff.id, reason, currency: 'NGN', revokedAt: null,
      });
      expect(record.amount.toFixed(2)).toBe('55440.00');
      expect(result.data.release).toMatchObject({ amount: 55440, reason, releasedById: staff.id });
      const [audit] = await audits();
      expect(audit).toMatchObject({
        actorUserId: staff.id, action: AdminAuditAction.ADMIN_DISPUTE_FUNDS_RELEASE,
        targetType: 'CustomOrder', targetId: order.id,
        metadata: { brandId: brand.id, disputeIds: [dispute.id], releaseIds: [record.id], amount: '55440.00', currency: 'NGN', reason },
        previousState: { frozenForDispute: '55440.00' },
        newState: { frozenForDispute: '0.00', released: true },
      });
      const after = await loadBrandPosition(tx, brand.id, 'NGN');
      expect(after.frozenForDispute.toFixed(2)).toBe('0.00');
      expect(after.withdrawable.toFixed(2)).toBe('55440.00');
      expect(after.ledgerPosition.toFixed(2)).toBe(before.ledgerPosition.toFixed(2));

      const retried = await service.releaseDisputeFrozenFunds(order.id, { reason: 'Synthetic retry must not change original reason' }, staff.id);
      expect(retried.statusCode).toBe(200);
      expect(retried.data).toMatchObject({ created: false, release: { id: record.id, reason } });
      expect(await releases()).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
      expect(await ledger()).toEqual(beforeLedger);
      expect(await tx.payout.count({ where: { brandId: brand.id } })).toBe(0);
      expect(await tx.customOrderQueueRefund.count({ where: { customOrderId: order.id } })).toBe(0);
      expect((await tx.customOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('DISPUTED');
      expect((await tx.customOrderDispute.findUniqueOrThrow({ where: { id: dispute.id } })).status).toBe('ADMIN_REVIEW');
    }, false);
  });

  it('never freezes money that was already paid out', async () => {
    await inRolledBackTransaction(async (tx) => {
      const brandId = randomUUID();
      const order = await seedOrder(tx, brandId, [
        { type: 'BRAND_ACCEPTANCE_PORTION', net: 30000, status: 'PAID_OUT' },
      ]);
      await openDispute(tx, order, 'OPEN');
      const position = await loadBrandPosition(tx, brandId, 'NGN');
      expect(position.frozenForDispute.toNumber()).toBe(0);
      expect(position.released.toNumber()).toBe(30000);
    });
  });

  it('allows only one active release per dispute', async () => {
    await inRolledBackTransaction(async (tx) => {
      const brandId = randomUUID();
      const order = await seedOrder(tx, brandId, [
        {
          type: 'BRAND_ACCEPTANCE_PORTION',
          net: 1000,
          status: 'PAYOUT_ELIGIBLE',
        },
      ]);
      const dispute = await openDispute(tx, order);
      await release(tx, order, dispute);
      await tx.$executeRawUnsafe('SAVEPOINT duplicate_release');
      await expect(release(tx, order, dispute)).rejects.toThrow();
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT duplicate_release');
    });
  });
  // The dedicated CI database is dropped by the mandatory workflow trap.
  // This one fixture deliberately commits synthetic seed rows: independent
  // PostgreSQL transactions cannot observe an outer uncommitted fixture.
  it('serializes competing payout sources and a subsequent refund under the actual brand row lock', async () => {
    const ledger = new LedgerService(prisma as any);
    const debts = new BrandBalanceService(prisma as any);
    const escrow = new StandardOrderEscrowService(prisma as any, {} as any, ledger, {} as any, {} as any, debts);
    const payoutSources = new PayoutService(prisma as any, {} as any, {} as any, {} as any, {} as any, {} as any, debts);
    const seed = await prisma.$transaction(async tx => {
      const suffix = randomUUID();
      const owner = await tx.user.create({ data: { id: randomUUID(), username: 'source-race-owner-'+suffix, email: suffix+'-owner@example.invalid', type:'BRAND' } });
      const buyer = await tx.user.create({ data: { id: randomUUID(), username: 'source-race-buyer-'+suffix, email: suffix+'-buyer@example.invalid' } });
      const brand = await tx.brand.create({data:{id:randomUUID(),name:'Synthetic source serialization',ownerId:owner.id}});
      const released = async (gross: number) => {
        const id=randomUUID(), reference='synthetic-source-'+id;
        const order=await tx.order.create({data:{id,brandId:brand.id,buyerId:buyer.id,customerName:'Synthetic buyer',
          items:[],totalAmount:gross,status:'DELIVERED',paymentStatus:'PAID',paymentMethod:'PAYSTACK',paymentReference:reference,paidAt:new Date()}});
        const attempt=await tx.paymentAttempt.create({data:{buyerId:buyer.id,orderIds:[id],reference,provider:'PAYSTACK',
          providerMode:'test',paystackEnvironment:'test',paystackMerchantId:'synthetic-fixture',paymentMethod:'PAYSTACK',status:'PAID',
          amount:gross,settlementAmount:gross,currency:'NGN',providerReference:reference,providerTransactionId:'synthetic-capture-'+id}});
        const hold=await tx.escrowHold.create({data:{orderId:id,brandId:brand.id,buyerId:buyer.id,totalAmount:gross,commissionRate:10,
          commissionAmount:gross*.1,netBrandAmount:gross*.9,firstReleaseAmount:0,firstReleaseCommissionAmount:0,firstReleaseNetAmount:0,
          secondReleaseAmount:gross,secondReleaseCommissionAmount:gross*.1,secondReleaseNetAmount:gross*.9,
          status:'RELEASED',secondReleasedAt:new Date(),currency:'NGN'}});
        await ledger.postStandardOrderPaymentReceived(tx,hold);
        await ledger.postStandardOrderFinalRelease(tx,hold);
        await debts.reconcileRecoveries(tx,brand.id,'NGN',{orderId:id});
        return {order,attempt,hold};
      };
      const original=await released(1000);
      const paid=await tx.payout.create({data:{id:randomUUID(),brandId:brand.id,amount:700,currency:'NGN',status:'PAID',
        provider:'PAYSTACK',providerTransferId:'synthetic-paid-'+suffix,providerTransferReference:'synthetic-paid-'+suffix,paidAt:new Date()}});
      await (payoutSources as any).reserveLedgerSources(tx,brand.id,paid.id,700,'NGN');
      await ledger.postPayoutDisbursed(tx,paid);
      const refundFor=async (row: typeof original)=>tx.standardOrderRefund.create({data:{requestKey:'synthetic-refund-'+row.order.id,
        orderId:row.order.id,paymentAttemptId:row.attempt.id,escrowHoldId:row.hold.id,provider:'PAYSTACK',trigger:'RETURN',
        reason:'Synthetic lock fixture',amount:row.hold.totalAmount,currency:'NGN',settlementAmount:row.hold.totalAmount,
        settlementCurrency:'NGN',breakdownJson:{},status:'REQUESTED',nextAttemptAt:new Date()}});
      const oldRefund=await refundFor(original);
      await escrow.reserveRefund(tx,{orderId:original.order.id,refundId:oldRefund.id,reason:oldRefund.reason});
      const newOrder=await released(900);
      const newRefund=await refundFor(newOrder);
      expect((await loadBrandPosition(tx,brand.id,'NGN')).position.toFixed(2)).toBe('110.00');
      return {brandId:brand.id,paidId:paid.id,newOrder,newRefund};
    },{timeout:30000});

    // Same locking SQL as writePayoutRow; use the real allocator and real
    // PostgreSQL locks, without the bank destination/OTP/provider paths.
    const lock = (tx:Prisma.TransactionClient)=>tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id" = ${seed.brandId}::uuid FOR UPDATE`;
    const pid = async (tx:Prisma.TransactionClient)=>(await tx.$queryRaw<Array<{pid:number}>>`SELECT pg_backend_pid() AS pid`)[0].pid;
    const pending = async (tx:Prisma.TransactionClient,id:string,amount:number)=>{
      await tx.payout.create({data:{id,brandId:seed.brandId,amount,currency:'NGN',status:'PENDING_APPROVAL'}});
      await (payoutSources as any).reserveLedgerSources(tx,seed.brandId,id,amount,'NGN');
    };
    async function compete(firstWork:(tx:Prisma.TransactionClient)=>Promise<unknown>, secondWork:(tx:Prisma.TransactionClient)=>Promise<unknown>) {
      let firstPid!: (pid:number)=>void, secondPid!: (pid:number)=>void, releaseFirst!:()=>void;
      const firstLocked=new Promise<number>(resolve=>{firstPid=resolve;});
      const secondStarted=new Promise<number>(resolve=>{secondPid=resolve;});
      const gate=new Promise<void>(resolve=>{releaseFirst=resolve;});
      const first=prisma.$transaction(async tx=>{
        const firstBackend=await pid(tx);
        await lock(tx);
        firstPid(firstBackend);
        await gate;
        return firstWork(tx);
      },{timeout:20000});
      const settledFirst=Promise.allSettled([first]);
      const firstBackend=await firstLocked;
      const second=prisma.$transaction(async tx=>{
        secondPid(await pid(tx));
        await lock(tx);
        return secondWork(tx);
      },{timeout:20000});
      const settledSecond=Promise.allSettled([second]);
      const secondBackend=await secondStarted;
      let observedBlocked=false;
      try {
        for(let attempt=0;attempt<100;attempt++){
          const [row]=await prisma.$queryRaw<Array<{blocked:boolean}>>`SELECT ${firstBackend}::integer = ANY(pg_blocking_pids(${secondBackend}::integer)) AS blocked`;
          if(row.blocked){observedBlocked=true;break;}
          await new Promise(resolve=>setTimeout(resolve,25));
        }
      } finally { releaseFirst(); }
      const [one]=await settledFirst, [two]=await settledSecond;
      expect(observedBlocked).toBe(true);
      expect(one.status).toBe('fulfilled');
      expect(two.status).toBe('rejected');
      if(two.status==='rejected')expect(String(two.reason)).toContain('Payout source attribution requires reconciliation');
    }
    const firstId=randomUUID(), staleId=randomUUID();
    await compete(tx=>pending(tx,firstId,80),tx=>pending(tx,staleId,80));
    expect(await prisma.payout.findUnique({where:{id:staleId}})).toBeNull();
    const winner=await prisma.payoutLedgerSourceAllocation.findMany({where:{payoutId:firstId},include:{ledgerEntry:{include:{transaction:true}}}});
    expect(winner).toHaveLength(1);
    expect(winner[0].amount.toFixed(2)).toBe('80.00');
    expect(winner[0].ledgerEntry.transaction.referenceId).toBe(seed.newOrder.order.id);
    const refundRaceId=randomUUID();
    await compete(
      tx=>escrow.reserveRefund(tx,{orderId:seed.newOrder.order.id,refundId:seed.newRefund.id,reason:seed.newRefund.reason}),
      tx=>pending(tx,refundRaceId,1),
    );
    expect(await prisma.payout.findUnique({where:{id:refundRaceId}})).toBeNull();
    expect((await prisma.escrowHold.findUniqueOrThrow({where:{id:seed.newOrder.hold.id}})).status).toBe('REFUND_PENDING');
    expect(await prisma.payoutLedgerSourceAllocation.count({where:{payoutId:firstId}})).toBe(1);
    expect((await loadBrandPosition(prisma,seed.brandId,'NGN')).position.toFixed(2)).toBe('-780.00');
  },60000);

});
