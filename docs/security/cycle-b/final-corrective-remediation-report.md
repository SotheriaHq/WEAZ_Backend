# ARU — Cycle B Phase 2.2 Final Targeted Corrective Remediation Report

- **Date**: 2026-12-01
- **Branch (`uncommitted / unpushed`)**: `security/cycle-b-payment-financial-security`
- **Worktrees**:
  - **Backend (`SotheriaHq/WEAZ_Backend`)**: `bthreadly-security-cycle-b` (HEAD `5fbbcf0bbce67236b05418b51f0c1fe358e58c34`)
  - **Frontend (`SotheriaHq/WEAZ_Frontend`)**: `fthreadly-security-cycle-b` (HEAD `722db0baf3e94c2c404d4f8b64f9c3f3e5c4db77`; modified `src/pages/checkout/CheckoutPage.tsx`, added `tests/e2e/checkout-session-reset.spec.ts`)
  - **Mobile (`SotheriaHq/WEAZ_Mobile`)**: `threadly-mobile-security-cycle-b` (HEAD `3486b8ae4a4fac2b0702111347e859bf18e2f63f`, clean)
- **Preserved Historical Records**: `audit-report.md`, `audit-progress.md`, `independent-review-report.md`, `corrective-remediation-report.md`, `corrective-remediation-progress.md`, `final-independent-verification-report.md`, and `final-independent-verification-progress.md` were preserved unmodified.

---

## A. Executive Summary

Phase 2.2 resolves both remaining partially remediated findings from Final Independent Verification (`CYCLE-B-REV-04` and `CYCLE-B-REV-05`) and all four additional operational hardening items across durable persistence, general ledger accounting, scheduled jobs, Paystack dispute classification, alert taxonomies, and manual payout overrides:

1. **`CYCLE-B-REV-05` — Durable Late Customer Payment Recovery & Reconciliation (Remediated)**:
   - Replaced alert/metadata-only late-capture handling with a durable relational workflow backed by `LateCaptureRecovery`, `LateCaptureRecoveryStatus`, `LateCaptureResolutionType`, `ProviderRefundIdentity.lateCaptureRecoveryId` (trigger + updated SQL `CHECK (num_nonnulls("standardRefundId", "customRefundId", "lateCaptureRecoveryId") = 1)`), and indexed retry scheduling (`PaymentAttempt.lateCaptureCheckCount` / `lateCaptureNextCheckAt`).
   - Added balanced general-ledger accounting (`SYSTEM:UNAPPLIED_CUSTOMER_FUNDS` liability on capture, `REFUND_ISSUED` settlement on refund, `REVERSAL` reclassification on authorized fulfillment — never inflating revenue or brand balances).
   - Shared capture refund ceilings (`assertSharedCaptureRefundCeiling`) now include active/settled `LateCaptureRecovery` refunds (`REFUND_PENDING`, `REFUND_PROCESSING`, `REFUNDED`, `REFUND_AMBIGUOUS`).
   - Added RBAC/permission-guarded Admin Finance endpoints (`GET /admin/finance/late-captures`, `GET /admin/finance/late-captures/:id`, `POST /admin/finance/late-captures/:id/refund`, `POST /admin/finance/late-captures/:id/poll-refund`, `POST /admin/finance/late-captures/:id/reconcile`), `ReconciliationService.reconcilePayments` visibility, 6-step backoff in `reconcileTerminalLateCaptures` (no 24h cutoff, no 40-row starvation, no permanent single-check skip), custom-order intent/configuration/session safety checks (`canAttemptStillFulfillSafely`), and unified buyer notice rendering via `resolveLateCaptureCustomerNotice`.
2. **`CYCLE-B-REV-04` — Custom-Order Acceptance Release Ledger Parity (Remediated)**:
   - Wired idempotent `LedgerService.postCustomOrderImmediateRelease` (`CUSTOM_ORDER_ESCROW -> BRAND_WALLET + PLATFORM_COMMISSION_REVENUE`, idempotency key `ledger:custom-order:<id>:acceptance_release`) when `merchant-won` dispute resolution promotes `BRAND_ACCEPTANCE_PORTION` from `HELD -> PAYOUT_ELIGIBLE` in `PaymentService.processPaystackDisputeWebhook`, and in `CustomOrdersService.acceptBrandOrder`.
3. **Operational Hardening (Remediated)**:
   - **Cron lock budget & renewal (`AdminPayoutsCronService` / `AdminPayoutsService`)**: Bounded batch size to `20`, enforced `STALE_FAILED_PAYOUT_RECONCILE_BUDGET_MS` (`210s` = 70% of the `300s` Redis lock TTL), and added token-validated Redis Lua `PEXPIRE` lock renewal + `shouldContinue` early abort.
   - **Paystack dispute outcome parity (`PaymentService.processPaystackDisputeWebhook`)**: Added `'customer-won'` explicitly to `lostResolutions` alongside `'merchant-lost'`, `'declined'`, `'merchant-accepted'`, and `'merchant-won'`.
   - **Canonical alert severities (`PaymentService`, `SubscriptionsService`)**: Replaced off-taxonomy `'HIGH'` / `'FINANCE'` values with canonical `'CRITICAL'` / `'ERROR'` and `'PAYMENT'` so `AdminAlertsService` severity/category filters surface all financial alerts.
   - **Manual payout status guard (`AdminPayoutsService.updateStatus`)**: Blocks manual admin transitions to `FAILED` or `REJECTED` (`ConflictException`) whenever `providerTransferStatus === 'SUCCESS'` or an unresolved `LATE_SUCCESS_AFTER_REJECTION` `PayoutEvent` exists.

---

## B. Detailed Corrective Implementation Matrix

| Item | Primary Files Changed | Key Guarantees & Invariants Enforced |
| :--- | :--- | :--- |
| **`CYCLE-B-REV-05` Schema & Trigger** | `prisma/schema.prisma`, `prisma/migrations/20261201160000_late_capture_recovery/migration.sql` | `LateCaptureRecovery` unique per `paymentAttemptId`; `ProviderRefundIdentity_one_target` updated to `num_nonnulls(...) = 1`; trigger `wiez_register_late_capture_refund_identity()` registers refund identity on insert/update; `AdminAuditAction` expanded with `ADMIN_FINANCE_LATE_PAYMENT_REFUND` and `ADMIN_FINANCE_LATE_PAYMENT_RECONCILE`. |
| **`CYCLE-B-REV-05` Ledger & Ceiling** | `src/finance/ledger.service.ts`, `src/finance/capture-refund-ceiling.ts` | `postLateCaptureUnappliedReceived` (`PAYMENT_RECEIVED`), `postLateCaptureRefundSettled` (`REFUND_ISSUED`), `postLateCaptureReconciliationReversal` (`REVERSAL`); shared capture ceiling counts `REFUND_PENDING \| REFUND_PROCESSING \| REFUNDED \| REFUND_AMBIGUOUS` recoveries under `lockPaymentAttempt`. |
| **`CYCLE-B-REV-05` Recovery Workflow & Admin API** | `src/finance/late-capture-recovery.service.ts`, `src/finance/finance.module.ts`, `src/admin/finance/admin-finance.controller.ts`, `src/admin/finance/admin-finance.service.ts`, `src/admin/admin.module.ts` | `recordConfirmedLateCapture` preserves active/settled states idempotently; `initiateRefund` acquires `lockPaymentAttempt` + reloads recovery row to eliminate `READ COMMITTED` TOCTOU races, executes provider calls off-lock via `RefundProviderClient`, isolates DB settlement writes (`applyProviderRefundResult`) outside provider `try/catch`, reconciles `findByNote` on ambiguous errors, and writes `AdminAuditLog`; `pollRefund` & cron `processPendingRefunds` resolve `REFUND_PROCESSING` / stale leases without blind resubmission. |
| **`CYCLE-B-REV-05` Sweep, Fulfillment Safety, Reconciliation & Notices** | `src/payment/payment.service.ts`, `src/payment/payment-ops.cron.service.ts`, `src/payment/payment.types.ts`, `src/finance/reconciliation.service.ts`, `src/custom-orders/custom-orders-payments.service.ts` | `reconcileLateCaptureToPaid` reverses unapplied liability, sets `PAID`, and fulfills atomically via `finalizeUnifiedCheckoutInTx`; `canAttemptStillFulfillSafely` validates `CustomOrderCheckoutIntent` expiry/ownership/consumption, `CustomOrderConfiguration.isActive`, absence of duplicate orders, and `InventoryReservation` coverage; `reconcileTerminalLateCaptures` uses indexed `lateCaptureNextCheckAt` 6-step backoff ordered by `(lateCaptureNextCheckAt asc, updatedAt asc)`; `reconcilePayments` surfaces `LateCaptureRecovery` items as `UNMATCHED_INTERNAL` / `DISCREPANCY` / `MATCHED`. |
| **`CYCLE-B-REV-04` Acceptance Release Ledger** | `src/payment/payment.service.ts`, `src/custom-orders/custom-orders.service.ts` | Both dispute `merchant-won` restoration and `acceptBrandOrder` invoke `LedgerService.postCustomOrderImmediateRelease` whenever `BRAND_ACCEPTANCE_PORTION` promotes from `HELD -> PAYOUT_ELIGIBLE`. |
| **Cron Budget, Dispute Outcomes, Alerts & Payout Guard** | `src/admin/payouts/admin-payouts.cron.service.ts`, `src/admin/payouts/admin-payouts.service.ts`, `src/payment/payment.service.ts`, `src/subscriptions/subscriptions.service.ts` | Batch `20`, `210s` deadline + Lua `PEXPIRE` renewal; `'customer-won'` mapped to lost dispute; `'CRITICAL'`/`'ERROR'` + `'PAYMENT'` alert taxonomy; `updateStatus` blocks `FAILED`/`REJECTED` on late-success payouts (`ConflictException`). |

---

## C. Section 14 — Cycle A Coordination & Sequential Integration Procedure

Inspected `bthreadly-security-cycle-a` (`security/cycle-a-input-validation`, uncommitted edits atop `6ada9196e71ada7ea31d92846dcf8a38ca5ed968`).

### 1. Migration Ordering (Non-Overlapping)
- **Cycle A migrations**: `20261201130000_positive_checkout_line_quantities`, `20261201130100_validate_positive_checkout_line_quantities`
- **Cycle B migration**: `20261201160000_late_capture_recovery`
- Both sets are strictly ordered by timestamp with zero colliding table/index/trigger names; apply Cycle A first, then Cycle B (`prisma migrate deploy`).

### 2. Overlapping Files & Manual Merge Guidance

| Overlapping File | Cycle A Changes (`bthreadly-security-cycle-a`) | Cycle B Changes (`bthreadly-security-cycle-b`) | Required Merge Action |
| :--- | :--- | :--- | :--- |
| **`src/admin/finance/admin-finance.controller.ts`** | Replaces inline DTO types with imported DTO classes (`SettlementPolicyDto`, `CreateCommissionRuleDto`, `SettlementRepairDto`, etc.), adds `queryLimit` and `OptionalEnumPipe`. | Adds 5 `/admin/finance/late-captures*` routes at the bottom of the controller (currently inline `@Body() body` / `@Query()` types and `@Param('id')`). | **Merge Cycle A imports/earlier routes + Cycle B bottom routes**, AND wrap Cycle B's new `/late-captures*` query/body params in explicit `class-validator` DTOs + `ParseUUIDPipe` on `:id` so Cycle A's `StrictValidationPipe` (`forbidNonWhitelisted`) accepts `reason`, `note`, `allowOverride`, `status`, `limit`. |
| **`src/admin/finance/admin-finance.service.spec.ts`** | Adds queue overview fields and policy DTO validation tests. | Adds `queryRaw`/service mocks, bounded commission rule tests, custom release lock tests, and late-capture delegation specs. | Retain union of mock providers and all `describe` blocks. |
| **`src/payment/payment.service.ts`** | Disjoint lines (`~624-645`, `5667`, `6827`, `7552`: `commerceAmount`, `5M` cap, payload sanitizers). | Session locking/digest (`~554-864`), `verifyPayment`/cron/fulfillment (`~1907-2520`, `~9865-11895`), dispute webhook & late-capture recovery. | Auto/3-way merge lines cleanly; verify `initializeUnifiedCheckout` retains both Cycle A cap/sanitizers and Cycle B `finalizeUnifiedCheckoutInTx` + digest/lock guards. |
| **`src/payment/payment.types.ts`** | Adds `@RequestBoolean()`, `@IsDefined()`, `@IsObject()` on `CheckoutContactInfoDto` / `InitializeUnifiedCheckoutDto`. | Adds `lateCaptureRecoveryState` / `lateCaptureMessage` / `RefundProvider` / verify response fields on result types. | Disjoint sections; merge both intact. |
| **`src/payout/payout.controller.ts`** | DTOs (`RequestPayoutDto`, `ConfirmPayoutRequestDto`) & `queryLimit` on `findAll`/`requestPayout`/`confirmPayoutRequest`. | Forwards `@Req() req` in `cancelFailedPayout`. | Preserve both DTOs on earlier endpoints and `req` forwarding in `cancelFailedPayout`. |
| **`src/store/store.service.ts`** | Cart/order creation input validation (`lines ~90-6975`). | `confirmOrderDelivery` `PaymentStatus.PAID` CAS guard (`lines ~8322-8338`). | Disjoint lines; retain both and re-run `store.service.spec.ts`. |

### 3. Coordinated Integration Checklist
1. Merge/apply **Cycle A** onto staging integration branch (`SIT`), validate Cycle A migrations and DTO pipe tests.
2. Rebase/merge **Cycle B** (`bthreadly`, `fthreadly`, `threadly-mobile`), add explicit DTO classes + `ParseUUIDPipe` to the 5 new `/admin/finance/late-captures*` controller handlers in `admin-finance.controller.ts`, and regenerate Prisma client (`npx prisma generate`).
3. Run `npx prisma migrate deploy`, combined backend `npx tsc --noEmit`, combined backend Jest (`--maxWorkers=3`), PostgreSQL integration & concurrency checks, and clean-checkout CI Frontend `npm ci` + full Vitest + Playwright.

---

## D. Section 15 — Historical Data Reconciliation & Operator Runbook

All SQL statements below are **strictly read-only diagnostic queries** for operator inspection prior to production cutover. **Do not run automated data-mutating backfills during schema migrations**; review each returned row with Finance Engineering before invoking admin endpoints or controlled SQL updates.

### 1. Terminal `PaymentAttempt`s with Late Captures Lacking `LateCaptureRecovery`
Finds historical terminal attempts carrying `responseSnapshot.lateCaptureRecoveryState = 'PENDING_RECOVERY_REVIEW'` or `LATE_PAYMENT_ON_TERMINAL_ATTEMPT` alerts that predate `LateCaptureRecovery`:
```sql
SELECT
  pa."id" AS payment_attempt_id,
  pa."reference",
  pa."subjectType",
  pa."status" AS attempt_status,
  pa."amount",
  pa."currency",
  pa."updatedAt",
  pa."responseSnapshot"->>'lateCaptureRecoveryState' AS snapshot_recovery_state,
  oa."_id" AS alert_id,
  oa."status" AS alert_status
FROM "PaymentAttempt" pa
LEFT JOIN "LateCaptureRecovery" lcr ON lcr."paymentAttemptId" = pa."id"
LEFT JOIN "OperationalAlert" oa
  ON oa."entityType" = 'PaymentAttempt'
 AND oa."entityId" = pa."id"::text
 AND oa."event" = 'LATE_PAYMENT_ON_TERMINAL_ATTEMPT'
WHERE lcr."id" IS NULL
  AND (
    pa."responseSnapshot"->>'lateCaptureRecoveryState' IS NOT NULL
    OR oa."_id" IS NOT NULL
  )
ORDER BY pa."updatedAt" DESC;
```
**Controlled Operator Action**: Verify live Paystack status (`GET /transaction/verify/:reference`); if captured, insert/record `LateCaptureRecovery` via `LateCaptureRecoveryService.recordConfirmedLateCapture` and resolve via `POST /admin/finance/late-captures/:id/refund` or `POST /admin/finance/late-captures/:id/reconcile`.

### 2. Custom-Order `BRAND_ACCEPTANCE_PORTION` Promotions Missing Ledger Release
Finds promoted `BRAND_ACCEPTANCE_PORTION` allocations (`PAYOUT_ELIGIBLE` or `PAID_OUT`) lacking the canonical `ledger:custom-order:<customOrderId>:acceptance_release` transaction:
```sql
SELECT
  cla."id" AS allocation_id,
  cla."customOrderId",
  co."brandId",
  cla."status" AS allocation_status,
  cla."amount",
  cla."commissionAmount",
  cla."netBrandAmount",
  cla."currency",
  cla."eligibleAt"
FROM "CustomOrderLedgerAllocation" cla
JOIN "CustomOrder" co ON co."id" = cla."customOrderId"
LEFT JOIN "LedgerTransaction" lt
  ON lt."idempotencyKey" = ('ledger:custom-order:' || cla."customOrderId"::text || ':acceptance_release')
WHERE cla."allocationType" = 'BRAND_ACCEPTANCE_PORTION'
  AND cla."status" IN ('PAYOUT_ELIGIBLE', 'PAID_OUT')
  AND lt."id" IS NULL
ORDER BY cla."eligibleAt" DESC NULLS LAST;
```
**Controlled Operator Action**: Confirm the custom order was paid and not chargeback-reversed; execute idempotent `LedgerService.postCustomOrderImmediateRelease` under transaction for verified rows.

### 3. Legacy Off-Taxonomy `OperationalAlert`s & Late-Success `Payout` Review
```sql
SELECT "_id", "category", "severity", "event", "status", "entityType", "entityId", "lastSeenAt"
FROM "OperationalAlert"
WHERE "severity" NOT IN ('INFO', 'WARNING', 'ERROR', 'CRITICAL')
   OR "category" = 'FINANCE'
ORDER BY "lastSeenAt" DESC;

SELECT p."id" AS payout_id, p."brandId", p."status", p."providerTransferStatus", p."amount", p."currency", p."updatedAt"
FROM "Payout" p
WHERE p."status" IN ('RECONCILIATION_REVIEW', 'FAILED')
ORDER BY p."updatedAt" DESC;
```
**Controlled Operator Action**: After Finance review, normalize legacy `'HIGH'` alerts (`severity = 'CRITICAL'` for payment/late-capture events, `'ERROR'` for disputes) and inspect any `FAILED` / `RECONCILIATION_REVIEW` payouts against Paystack Transfer verification before manual resolution.

---

## E. Verification Evidence & Live vs Mocked Demarcation

| Check Scope | Workspace | Command / Target | Result | Observed Evidence |
| :--- | :--- | :--- | :--- | :--- |
| **Full Backend Jest Suite** | `bthreadly-security-cycle-b` | `npx jest --maxWorkers=3` | **359/363 PASSED** | `359 passed, 3 skipped, 1 failed` (`2384.832 s`; `3873 passed, 17 skipped, 1 failed` of `3891` tests). The `3` skipped files are env-gated `describe.skip` Postgres integration suites (`custom-order-queue.integration.spec.ts`, `messaging-postgres.integration.spec.ts`, `reaction-postgres.integration.spec.ts`). All Cycle B finance, payment, payout, refund, reconciliation, admin, alert, custom-order, store, and subscription suites passed (`0` failures). |
| **Isolated Timeout Re-check (`media-processing`)** | `bthreadly-security-cycle-b` | `npx jest src/media-processing/media-processing.service.spec.ts --runInBand` | **PASS** | **`1 passed, 1 total` suite; `21 passed, 21 total` tests (`127.137 s`)**. Confirmed the lone failure in the 363-suite run (`refuses an upload it cannot fit instead of resizing it`, `10.544 s` isolated vs `60s` timeout under 3-worker CPU load) was CPU contention rather than a functional regression. |
| **Real PostgreSQL Schema & Integration** | `bthreadly-security-cycle-b` | Ephemeral loopback PostgreSQL (`189` migrations deployed via `npx prisma migrate deploy`) + `src/custom-orders/queue/custom-order-queue.integration.spec.ts` | **PASS** | `189` migrations (including `20261201160000_late_capture_recovery`) applied cleanly; queue integration **`1/1` suite, `6/6` tests PASS**; `0` leftover ephemeral databases verified. |
| **Real PostgreSQL Concurrency Proofs (`8/8`)** | `bthreadly-security-cycle-b` | `verify-cycle-b-concurrency.ts` against migrated ephemeral PostgreSQL | **PASS (`8/8`)** | (1) `sharedCaptureCeilingRace` PASS; (2) `payoutCancelVsLateSuccess` PASS (`RECONCILIATION_REVIEW`, `0` leaked allocations); (3) `escrowFreezeAndDuplicateRelease` PASS (`FROZEN` respected, `1` ledger txn); (4) `concurrentBrandWithdrawal` PASS (`finalPosition=2200.00`); (5) `mixedStandardCustomRefundRace` PASS (`1` admitted across Std+Custom under `FOR UPDATE`); (6) `refundVsLostChargebackRace` PASS (`combined <= 9000`); (7) `lateCaptureDurableRecoveryAndRefund` PASS (single recovery, single refund call, `0.00` unapplied balance); (8) `customOrderMerchantWonAcceptanceVsPayout` PASS (`1` ledger release, `position=4500.00`). |
| **Post-Edit TypeScript Builds (`tsc`)** | All 3 repos | Backend `npx tsc --noEmit` · Frontend `npx tsc -b` · Mobile `npm exec tsc -- --noEmit` | **PASS** | **`0` errors** across all 3 repositories after all final code edits. |
| **Backend Architecture & CORS Contracts** | `bthreadly-security-cycle-b` | `node scripts/check-module-cycles.js` & `node scripts/test-client-headers-allowed.js` | **PASS** | `58 modules, 4 cycle(s)` deferred (`forwardRef`), `1 PrismaService`; `8 client headers` permitted by CORS. |
| **Frontend Playwright Headless E2E & API Contract** | `fthreadly-security-cycle-b` | `npx tsc -b` + `node scripts/test-api-contract.cjs` + Playwright `tests/e2e/checkout-session-reset.spec.ts --workers=1` | **PASS** | API contract parity PASS; headless Chromium `checkout-session-reset.spec.ts` **`1 passed` (`40.4 s` test / `1.0 m` total)** with mocked routes, confirming fresh `idempotencyKey` rotation on `409 Conflict` and shipping address mutation. |
| **Frontend Vitest Unit Suite** | `fthreadly-security-cycle-b` | Worktree `node_modules` NTFS junction | **BLOCKED LOCALLY** | Known local NTFS directory junction blocker (`setupTests.ts:5:1`); must run in clean CI `npm ci` checkout before merge. |
| **Mobile Design Audit & Contracts** | `threadly-mobile-security-cycle-b` | `npm run audit:design-system`, `test-mobile-checkout-contract.js`, `test-display-currency.cjs`, `test-subscription-quotes.cjs` | **PASS** | Design audit **`0/0`**; checkout, currency, and subscription quote contracts (`6/6`) **PASS**. Two untouched pre-existing baseline scripts (`test-refund-presentation-contract.js`, `test-custom-order-queue-contract.js`) exit `1` strictly on `'ARU'` vs `'WIEZ'` wording expectations. |
| **Live Paystack Sandbox (`sk_test_*`) API/Webhook E2E** | External Gateway | Provider `charge.success`, `charge.dispute.*`, `/refund`, `/transfer` | **NOT EXECUTED** | Covered locally via mocked `fetch` (`RefundProviderClient`, `Paystack` transfer/verify) and HMAC-SHA512 fixtures; live `sk_test_*` sandbox round-trips remain required in staging/SIT. |
| **Hygiene Check (Rule 27)** | `bthreadly-security-cycle-b` | `Select-String` scan across Phase 2.2 deliverables & source files | **PASS** | `0` forbidden agent/workspace meta references in Phase 2.2 source or documentation. |

---

## F. Final Readiness Verdict

- **Remediation Status**: **`CYCLE-B-REV-04` and `CYCLE-B-REV-05` — REMEDIATED & VERIFIED**, along with all four operational hardening improvements (`AdminPayoutsCronService` lock renewal/budget, Paystack `'customer-won'` lost dispute mapping, canonical alert taxonomy, and manual `updateStatus` late-success transition guard).
- **SIT Integration Readiness**: **READY FOR CONTROLLED SEQUENTIAL INTEGRATION INTO SIT** (integrate Cycle A first, then rebase/merge Cycle B resolving the `6` shared backend files in Section C, wrap `/late-captures*` controller params in DTOs + `ParseUUIDPipe`, apply `prisma migrate deploy` across `189+` migrations, and run clean non-junction CI `npm ci` Frontend Vitest + `phase8-quality-gate.yml`).
- **Production Cutover Prerequisites**: Execute live Paystack `sk_test_*` staging webhook/transfer/dispute/refund E2E checks, run the read-only Section D historical SQL diagnostics against staging/production snapshots before cutover, and enforce `PAYMENTS_MODE=live`, valid `PAYSTACK_SECRET_KEY`, `ALLOW_PAYMENT_SIMULATION` unset/`false`, and Redis availability for `AdminPayoutsCronService`.

