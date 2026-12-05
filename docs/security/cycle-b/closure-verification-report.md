# ARU — Cycle B Phase 3.2 Final Targeted Closure Verification Report

- **Verification Date**: 2026-12-01
- **Branch (`uncommitted / unpushed`)**: `security/cycle-b-payment-financial-security`
- **Worktrees Verified**:
  - **Backend (`SotheriaHq/WEAZ_Backend`)**: `bthreadly-security-cycle-b` (HEAD `5fbbcf0bbce67236b05418b51f0c1fe358e58c34`)
  - **Frontend (`SotheriaHq/WEAZ_Frontend`)**: `fthreadly-security-cycle-b` (HEAD `722db0baf3e94c2c404d4f8b64f9c3f3e5c4db77`; modified `src/pages/checkout/CheckoutPage.tsx`, added `tests/e2e/checkout-session-reset.spec.ts`)
  - **Mobile (`SotheriaHq/WEAZ_Mobile`)**: `threadly-mobile-security-cycle-b` (HEAD `3486b8ae4a4fac2b0702111347e859bf18e2f63f`, clean)
- **Baseline & Prior Reports Preserved**: [audit-report.md](./audit-report.md), [independent-review-report.md](./independent-review-report.md), [corrective-remediation-report.md](./corrective-remediation-report.md), [final-independent-verification-report.md](./final-independent-verification-report.md), and [final-corrective-remediation-report.md](./final-corrective-remediation-report.md) were preserved unmodified. Zero application source files or existing tests were edited during this verification.

---

## A. Executive Summary

- **`CYCLE-B-REV-04` Final Independent Status**: **VERIFIED REMEDIATED** — `PaymentService.processPaystackDisputeWebhook` (`merchant-won` / `declined`) and `CustomOrdersService.acceptBrandOrder` both invoke idempotent `LedgerService.postCustomOrderImmediateRelease` (`CUSTOM_ORDER_ESCROW -> BRAND_WALLET + PLATFORM_COMMISSION_REVENUE`, key `ledger:custom-order:<customOrderId>:acceptance_release`) atomically within the allocation promotion transaction.
- **`CYCLE-B-REV-05` Final Independent Status**: **VERIFIED REMEDIATED** — Late confirmed captures are governed by a durable relational `LateCaptureRecovery` model, balanced `SYSTEM:UNAPPLIED_CUSTOMER_FUNDS` liability accounting, shared capture refund ceiling enforcement (`assertSharedCaptureRefundCeiling`), guarded `/admin/finance/late-captures*` operational endpoints, off-lock Paystack refund submission/polling with ambiguity protection, atomic `reconcileLateCaptureToPaid` fulfillment reconciliation, indexed 6-step cron retry scheduling (`reconcileTerminalLateCaptures`), custom-order intent/configuration/session safety checks (`canAttemptStillFulfillSafely`), `ReconciliationService.reconcilePayments` visibility, and customer-safe notice rendering (`resolveLateCaptureCustomerNotice`).
- **Operational Hardening Results (`4/4` Verified)**:
  1. `AdminPayoutsCronService` bounded to `20` candidates with a `210s` deadline (`70%` of `300s` Redis lock TTL), owner-checked Lua `PEXPIRE` renewal, and `shouldContinue` early exit.
  2. Paystack `'customer-won'` explicitly mapped to `lostResolutions` alongside `'merchant-lost'`, `'merchant-accepted'`, `'lost'`, `'accepted'`, and `'chargeback'`, matching authoritative Paystack dispute documentation while keeping unknown outcomes fail-closed.
  3. Alert taxonomies normalized across `PaymentService` (`'CRITICAL'` / `'ERROR'`, `'PAYMENT'`) and `SubscriptionsService` (`'FINANCE'` -> `'PAYMENT'`, `'HIGH'` -> `'CRITICAL'`), matching `AdminAlertsService` filter sets.
  4. Manual `AdminPayoutsService.updateStatus` blocks transitions to `FAILED` or `REJECTED` whenever `providerTransferStatus === 'SUCCESS'` or an unresolved `LATE_SUCCESS_AFTER_REJECTION` `PayoutEvent` exists (`ConflictException`).
- **Previously Verified Findings (`REV-01`, `REV-02`, `REV-03`, `REV-06`)**: Re-verified intact with zero regressions introduced by Phase 2.2 edits.
- **Remaining Material Implementation Defects**: **None** blocking financial security approval (`0` material implementation defects; one non-blocking Cycle A merge DTO/UUID hardening note for the 5 new `/admin/finance/late-captures*` routes documented in Section E).

---

## B. `CYCLE-B-REV-05` Recovery Lifecycle Evidence

### 1. Recovery Data Integrity & Database Constraints (`Section 5.1`)
- Inspected `prisma/schema.prisma:3871-3930` and `prisma/migrations/20261201160000_late_capture_recovery/migration.sql:1-133`:
  - `LateCaptureRecovery` enforces `@unique` / unique indexes on `paymentAttemptId` (FK `ON DELETE RESTRICT`), `paymentReference`, and `(provider, providerRefundId)`.
  - Preserves authoritative `captureAmount` (`DECIMAL(12,2)`), `captureCurrency`, `buyerId`, `provider`, `providerMode`, `providerTransactionId`, `providerEventKey`, `status` (`LateCaptureRecoveryStatus`), `resolutionType` (`LateCaptureResolutionType`), `unappliedLedgerTxId`, `settlementLedgerTxId`, `refundLeaseToken`, and `resolvedById`.
  - Three-way target exclusivity on `ProviderRefundIdentity` is enforced at PostgreSQL DDL level (`ProviderRefundIdentity_one_target` `CHECK (num_nonnulls("standardRefundId", "customRefundId", "lateCaptureRecoveryId") = 1)`) and reinforced by trigger `wiez_register_late_capture_refund_identity()` (`AFTER INSERT OR UPDATE`), which validates `upper(NEW.provider) = upper(PaymentAttempt.provider)` (`SQLSTATE 23514`), inserts the composite key `(gateway, providerRefundId)`, and raises `SQLSTATE 23505` (`REFUND_PROVIDER_ID_ALREADY_LINKED`) if linked to another standard refund, custom refund, or recovery record.

### 2. Financial Liability Accounting Lifecycle (`Section 5.2`)
- Inspected `src/finance/ledger.service.ts:740-895`:
  - **Capture Recognition (`postLateCaptureUnappliedReceived`)**: `LedgerTransactionType.PAYMENT_RECEIVED` (`idempotencyKey`: `ledger:late-capture:${paymentAttemptId}:unapplied_received`), **`DEBIT SYSTEM:GATEWAY_RECEIVABLES` / `CREDIT SYSTEM:UNAPPLIED_CUSTOMER_FUNDS`** (`LIABILITY`). Never touches brand wallets or `SYSTEM:PLATFORM_COMMISSION_REVENUE`, preventing payout eligibility while unapplied.
  - **Refund Settlement (`postLateCaptureRefundSettled`)**: `LedgerTransactionType.REFUND_ISSUED` (`ledger:late-capture:${paymentAttemptId}:refund_issued`), **`DEBIT SYSTEM:UNAPPLIED_CUSTOMER_FUNDS` / `CREDIT SYSTEM:GATEWAY_RECEIVABLES`**. Balances unapplied liability to `0.00` only after provider `PROCESSED` state confirmation.
  - **Authorized Fulfillment Reclassification (`postLateCaptureReconciliationReversal`)**: `LedgerTransactionType.REVERSAL` (`ledger:late-capture:${paymentAttemptId}:reconcile_reversal`), **`DEBIT SYSTEM:UNAPPLIED_CUSTOMER_FUNDS` / `CREDIT SYSTEM:GATEWAY_RECEIVABLES`** prior to posting/syncing standard or custom escrow holds (`STANDARD_ORDER_ESCROW` / `CUSTOM_ORDER_ESCROW`).
  - Both closure paths store `settlementLedgerTxId` on `LateCaptureRecovery` inside the same database transaction as status closure (`REFUNDED` / `RECONCILED_PAID`).

### 3. Shared Capture Refund Ceiling (`Section 5.3`)
- Inspected `src/finance/capture-refund-ceiling.ts:83-186` and `src/finance/late-capture-recovery.service.ts:364-417`:
  - Executed under `lockPaymentAttempt` (`FOR UPDATE`).
  - `assertSharedCaptureRefundCeiling` converts currency/amounts in exact integer minor units (`toExactMinorUnits`) and aggregates `standardOrderRefund` (`status NOT IN ('FAILED','CANCELLED','REJECTED')`), `customOrderQueueRefund` (`status NOT IN ('FAILED','CANCELLED','REJECTED')`), `lateCaptureRecovery` (`status IN ('REFUND_PENDING','REFUND_PROCESSING','REFUNDED','REFUND_AMBIGUOUS')`), and `extractLostChargebackMinor` (`hasActivePaystackDispute` throws immediately).
  - `REFUND_PENDING`, `REFUND_PROCESSING`, `REFUNDED`, and `REFUND_AMBIGUOUS` preserve reserved capacity; only `REFUND_FAILED` releases capacity for retry (`initiateRefund` permits `DETECTED` and `REFUND_FAILED` only).

### 4. Authorized Admin Recovery, Ambiguity Handling & Retry/Reconciliation (`Sections 5.4–5.10`)
- **Admin Endpoints (`src/admin/finance/admin-finance.controller.ts:64-67,428-487` & `admin-finance.service.ts:2411-2479`)**:
  - Controller protected by `@UseGuards(JwtAuthGuard, RolesGuard, AdminPermissionGuard)`, `@Roles(Role.SuperAdmin, Role.Admin)`, `@RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ | ADMIN_PERMISSIONS.PAYOUTS_PROCESS)`, and `@Throttle`. Exposes list, detail, `refund`, `poll-refund`, and `reconcile` (`expectedReference` mismatch protection + `AdminAuditAction.ADMIN_FINANCE_LATE_PAYMENT_REFUND` / `ADMIN_FINANCE_LATE_PAYMENT_RECONCILE`).
- **Scenario A Trace (Confirmed Late Capture -> Refund Resolution)**:
  1. Webhook / `verifyPayment` / cron invokes `recordConfirmedLateCapture` inside `lockPaymentAttempt` txn -> inserts single `LateCaptureRecovery` (`DETECTED`), posts `postLateCaptureUnappliedReceived` (`UNAPPLIED_CUSTOMER_FUNDS` credit), stamps `PaymentAttempt.responseSnapshot` + creates `CRITICAL` `OperationalAlert` (`LATE_PAYMENT_ON_TERMINAL_ATTEMPT`).
  2. Admin triggers `POST /admin/finance/late-captures/:id/refund` -> `LateCaptureRecoveryService.initiateRefund` locks `PaymentAttempt`, reloads `LateCaptureRecovery` (`READ COMMITTED` TOCTOU prevention), verifies state `DETECTED|REFUND_FAILED`, checks active/lost dispute flags, enforces `assertSharedCaptureRefundCeiling`, claims `REFUND_PENDING` + UUID `refundLeaseToken`.
  3. Off-lock: `RefundProviderClient.verifyCapture` + `submit(..., marker)` -> `applyProviderRefundResult` outside provider `try/catch` re-locks recovery checking `refundLeaseToken`, claims `ProviderRefundIdentity`, posts `postLateCaptureRefundSettled`, sets `REFUNDED` (`resolutionType: REFUNDED`), clears lease, resolves alerts, writes `PaymentEvent` (`LATE_CAPTURE_REFUND_SETTLED`) and `AdminAuditLog`.
  4. On uncertain timeout (`definitelyNotSubmitted === false`), `resolveAmbiguousRefundClaim` invokes `provider.findByNote(capture, "ARU late-capture refund <id>")` (Paystack-only with numeric `providerTransactionId`, 10-page complete pagination check, exact `marker` and `provider.matches` amount/currency/transaction check; fails closed to `REFUND_AMBIGUOUS` + `CRITICAL` alert `LATE_CAPTURE_REFUND_AMBIGUOUS`, blocking blind resubmit while allowing `pollRefund` / cron `processPendingRefunds`).
- **Scenario B Trace (Confirmed Late Capture -> Authorized Original Reconciliation)**:
  1. `POST /admin/finance/late-captures/:id/reconcile` -> `PaymentService.reconcileLateCaptureToPaid` locks recovery + `PaymentAttempt` (`FOR UPDATE`), blocks `PAID`, `REFUND_PENDING|REFUND_PROCESSING|REFUNDED|REFUND_AMBIGUOUS` states, and any active/settled `standardOrderRefund` / `customOrderQueueRefund`.
  2. Re-validates `canAttemptStillFulfillSafely(attempt, now, { tx, requireUnexpiredTarget: true })` inside the transaction: rejects superseded/disputed attempts, expired/consumed/unowned/already-ordered `CustomOrderCheckoutIntent`s, inactive `CustomOrderConfiguration`, `PAID_CONFIRMED`/`ABANDONED` `CustomOrderCheckoutSession`, missing/insufficient/expired `InventoryReservation`s, or cancelled/paid orders (`LATE_CAPTURE_TARGET_NO_LONGER_FULFILLABLE`).
  3. Ensures unapplied ledger entry exists, posts `postLateCaptureReconciliationReversal`, updates `PaymentAttempt` to `PAID`, atomically fulfills (`finalizeUnifiedCheckoutInTx` for unified checkouts / paid standard order holds / accepted custom order), updates `LateCaptureRecovery` to `RECONCILED_PAID` (`resolutionType: RECONCILED_TO_PAID`), resolves `OperationalAlert`s, creates `PaymentEvent` (`LATE_CAPTURE_RECONCILED_TO_PAID`) + `AdminAuditLog` (`ADMIN_FINANCE_LATE_PAYMENT_RECONCILE`), and triggers post-commit settlement/hold sync (`ReconciliationService` flags any post-commit receipt gap).
- **Retry Scheduling & Reconciliation (`payment.service.ts:2378-2518`, `reconciliation.service.ts:232-397`, `payment-ops.cron.service.ts:28-51`)**:
  - `reconcileTerminalLateCaptures` removes the 24h cutoff and single-stamp skip; schedules up to 6 indexed checks (`[15, 60, 240, 720, 1440, 2880]` min) ordered `(lateCaptureNextCheckAt asc, updatedAt asc)`.
  - `reconcilePayments` inspects up to `500` non-`RECONCILED_PAID` `LateCaptureRecovery` records (`REFUNDED` balanced -> `MATCHED`; `REFUND_FAILED`/`REFUND_AMBIGUOUS`/missing liability -> `DISCREPANCY`; balanced pending unapplied funds -> `UNMATCHED_INTERNAL`).
  - `PaymentOpsCronService.reconcileStalePaymentAttempts` executes `lateCaptureRecovery.processPendingRefunds()` (`MAX_BATCH = 20`, stale lease `> 3m` and `REFUND_PROCESSING`).
- **Buyer Messaging Compatibility (`payment.service.ts:5158-5240`, `custom-orders-payments.service.ts:1199-1287`, `PaymentReturnPage.tsx:135-241`)**:
  - `resolveLateCaptureCustomerNotice` differentiates `PENDING_RECOVERY_REVIEW`, `REFUND_PENDING`/`REFUND_PROCESSING`, `REFUNDED`, and `RECONCILED_PAID`; un-reconciled late captures never return `success: true`, and frontend return flow stays off `/bag/confirmation` while surfacing `failureMessage`/`gatewayResponse`.

---

## C. `CYCLE-B-REV-04` Custom-Order Ledger Parity & Hardening Evidence

1. **Acceptance Release Parity (`payment.service.ts:11860-11890`, `custom-orders.service.ts:3678-3725`)**:
   - On `charge.dispute.resolve` (`merchant-won` / `declined` with zero remaining open disputes, no lost chargeback, `PAID`, `!cancelledAt`, zero open custom disputes), promoting `BRAND_ACCEPTANCE_PORTION` from `HELD -> PAYOUT_ELIGIBLE` checks `ledgerTransaction` (`ledger:custom-order:${customOrderId}:acceptance_release`) and invokes `ledgerService.postCustomOrderImmediateRelease` inside the same Prisma transaction. `CustomOrdersService.acceptBrandOrder` applies the identical idempotent ledger release guard. If ledger posting throws, the entire transaction rolls back so no unbacked `PAYOUT_ELIGIBLE` allocation persists.
2. **Scheduler Lock Safety (`admin-payouts.cron.service.ts:7-160`, `admin-payouts.service.ts:2094-2289`)**:
   - Batch capped at `20`; execution deadline `210s` (`70%` of `300s` Redis TTL); `renewDistributedLock` uses owner-checked Lua `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`; `finally` uses owner-checked Lua `DEL`; `shouldContinue` aborts cleanly if TTL approaches or ownership is lost; Redis down fails closed (`LOCK_UNAVAILABLE`).
3. **Paystack Dispute Outcomes (`payment.service.ts:11456-11473`)**:
   - Confirmed against Paystack Disputes documentation: `merchant-won` (merchant prevailed) and `declined` (merchant contested) sit in `wonResolutions`; `customer-won` (customer prevailed), `merchant-lost`, and `merchant-accepted` sit in `lostResolutions`. Any unsupported/unrecognized value triggers `isUnrecognizedDisputeOutcome` (`PAYSTACK_DISPUTE_UNRECOGNIZED_OUTCOME`, `processedAt: null`, holds kept frozen, `ConflictException`).
4. **Alert Taxonomy & Manual Payout Override Guard**:
   - `PaymentService` (`CRITICAL`/`ERROR`, `PAYMENT`) and `SubscriptionsService` (`256-258`: `'PAYMENT'` / `'CRITICAL'`) align with `AdminAlertsService` allowed enums (`INFO|WARNING|ERROR|CRITICAL`).
   - `AdminPayoutsService.updateStatus` (`416-447`) blocks manual transitions to `FAILED` or `REJECTED` whenever `providerTransferStatus === 'SUCCESS'` or an unresolved `LATE_SUCCESS_AFTER_REJECTION` `PayoutEvent` exists (`ConflictException`).

---

## D. Independent Verification Evidence & Limitations

### 1. Independently Executed During Phase 3.2 Closure Review
- **Targeted Phase 2.2 Backend Jest Suites (`--maxWorkers=3`)**:
  `npx jest src/finance/late-capture-recovery.service.spec.ts src/admin/finance/admin-finance.controller.spec.ts src/admin/finance/admin-finance.service.spec.ts src/admin/alerts/admin-alerts.service.spec.ts src/admin/payouts/admin-payouts.cron.service.spec.ts src/admin/payouts/admin-payouts.service.spec.ts src/finance/capture-refund-ceiling.spec.ts src/finance/reconciliation.service.spec.ts src/finance/ledger.service.spec.ts src/payment/payment.service.spec.ts src/custom-orders/custom-orders.service.spec.ts src/custom-orders/custom-orders-payments.service.spec.ts --maxWorkers=3`
  - **Result**: **PASS — `12 passed, 12 total` suites; `151 passed, 151 total` tests (`0` failed, `0` skipped, `61.028 s`)**.
- **Worktree Status & Cycle A Diff Inspection**: Verified uncommitted/unpushed clean snapshots across all 3 Cycle B repos and diffed all 6 overlapping files in `bthreadly-security-cycle-a`.
- **Live Paystack Dispute Documentation Lookup**: Confirmed `merchant-won`, `customer-won`, `merchant-accepted`, and `declined` against Paystack documentation.

### 2. Inspected Existing Phase 2.2 Verification Evidence (Zero Source Edits Since Runs)
- **Full Backend Jest (`npx jest --maxWorkers=3`)**: `359 passed, 3 skipped, 1 failed` of `363` suites (`2384.832 s`; `3873 passed, 17 skipped, 1 failed` tests). The `3` skipped suites are env-gated Postgres integration specs (`custom-order-queue.integration.spec.ts`, `messaging-postgres.integration.spec.ts`, `reaction-postgres.integration.spec.ts`). The sole failure (`media-processing.service.spec.ts`, `60000 ms` Sharp test timeout under 3-worker CPU load) passed **`21/21` (`127.137 s`)** when re-run isolated (`--runInBand`); note that isolated rerun supports a resource-contention explanation rather than erasing the original full-run failure.
- **PostgreSQL Schema, Integration & Concurrency (`189` migrations)**:
  - `custom-order-queue.integration.spec.ts`: **`6/6` PASS** on migrated ephemeral PostgreSQL (`0` leftover DBs).
  - `verify-cycle-b-concurrency.ts`: Inspected all **`8/8`** passing scenarios (`sharedCaptureCeilingRace`, `payoutCancelVsLateSuccess`, `escrowFreezeAndDuplicateRelease`, `concurrentBrandWithdrawal`, `mixedStandardCustomRefundRace`, `refundVsLostChargebackRace`, `lateCaptureDurableRecoveryAndRefund` executing production `LateCaptureRecoveryService` + `RefundProviderClient` + `LedgerService` + `ReconciliationService` over local HTTP stub, and `customOrderMerchantWonAcceptanceVsPayout`). *Coverage note*: concurrent `initiateRefund` vs `reconcileLateCaptureToPaid` and concurrent recovery refund vs `StandardOrderRefund` are covered by shared `lockPaymentAttempt(FOR UPDATE)` + `assertSharedCaptureRefundCeiling` code inspection and unit specs rather than dedicated 2-connection SQL races inside the 8-scenario script.
- **TypeScript (`tsc`)**: Backend `npx tsc --noEmit` (`0`), Frontend `npx tsc -b` (`0`), Mobile `npm exec tsc -- --noEmit` (`0`).
- **Frontend**: `node scripts/test-api-contract.cjs` PASS; headless Chromium Playwright `tests/e2e/checkout-session-reset.spec.ts --workers=1` **`1 passed` (`40.4 s` / `1.0 m`)** (mocked API routes). Local Vitest remains **BLOCKED** by worktree NTFS directory junction (`setupTests.ts:5:1`).
- **Mobile (`3486b8ae4`)**: `npm run audit:design-system` (`0/0`), `test-mobile-checkout-contract.js`, `test-display-currency.cjs`, `test-subscription-quotes.cjs` (`6/6`) **PASS**; 2 untouched baseline scripts (`test-refund-presentation-contract.js`, `test-custom-order-queue-contract.js`) exit `1` strictly on `'ARU'` vs `'WIEZ'` wording drift.

---

## E. Integration Handover & Historical Reconciliation Assessment

### 1. Exact Cycle A Integration Overlap (`bthreadly-security-cycle-a`)
Confirmed identical to Section 14 of `final-corrective-remediation-report.md` across `6` tracked backend files plus ordered non-colliding migrations (`20261201130000_*`, `20261201130100_*` -> `20261201160000_late_capture_recovery`):
1. `src/admin/finance/admin-finance.controller.ts` (Cycle A imports/DTO classes/pipes vs Cycle B 5 bottom `/late-captures*` endpoints). **Required integration action**: wrap Cycle B's new `@Query` / `@Body` params (`status`, `gateway`, `q`, `take`, `reason`, `note`, `expectedReference`) in `class-validator` DTOs and add `ParseUUIDPipe` / validated ID pipe on `:id` where UUID is used (note `getLateCapture`/`refund`/`reconcile` intentionally accept UUID or `paymentReference`, so use a dedicated `@IsString()` DTO or reference-or-UUID validation rather than rejecting non-UUID references!) so Cycle A's `StrictValidationPipe` (`forbidNonWhitelisted`) does not reject legitimate requests.
2. `src/admin/finance/admin-finance.service.spec.ts` (union of mock providers and specs).
3. `src/payment/payment.service.ts` (disjoint Cycle A `commerceAmount`/`5M` cap/sanitizers vs Cycle B session locks/disputes/late-capture/ledger).
4. `src/payment/payment.types.ts` (disjoint `@RequestBoolean`/`@IsDefined` vs late-recovery verify result fields).
5. `src/payout/payout.controller.ts` (preserve Cycle A `RequestPayoutDto`/`ConfirmPayoutRequestDto`/`queryPage`/`queryLimit` alongside Cycle B `req` forwarding in `cancelFailedPayout`).
6. `src/store/store.service.ts` (disjoint commercial/cart validation vs `confirmOrderDelivery` `PAID` guard).

Recommended sequence: integrate **Cycle A** first (once Cycle A passes its own independent security gate), then rebase/merge **Cycle B** (`bthreadly`, `fthreadly`, `threadly-mobile`), apply DTO validation wrappers on the new `/admin/finance/late-captures*` handlers, regenerate Prisma Client, deploy ordered migrations, and execute combined backend Jest (`--maxWorkers=3`), PostgreSQL concurrency checks, and clean non-junction CI `npm ci` Frontend quality gate.

### 2. Historical SQL Diagnostics & Migration Assessment (`Sections 12 & 17`)
- `20261201160000_late_capture_recovery` is safe for existing zero-row `LateCaptureRecovery` and additive nullable `ProviderRefundIdentity.lateCaptureRecoveryId` columns; existing `ProviderRefundIdentity` rows with `num_nonnulls("standardRefundId", "customRefundId") = 1` satisfy the updated constraint. A staging populated-DB rehearsal remains required prior to production.
- Section 15 queries in `final-corrective-remediation-report.md` (`PaymentAttempt` + `OperationalAlert` lacking `LateCaptureRecovery`, `BRAND_ACCEPTANCE_PORTION` allocations missing `ledger:custom-order:<id>:acceptance_release`, off-taxonomy alerts, and `FAILED`/`RECONCILIATION_REVIEW` payouts) were inspected and confirmed **strictly read-only `SELECT` diagnostics**; historical adjustments remain separately authorized operator actions.

---

## F. Final Gate Decisions

### Gate 1 — Financial security implementation
**CYCLE B — FINAL SECURITY VERIFICATION PASS**

All Cycle B findings (`REV-01` through `REV-06`) and Phase 2.2 operational hardening items are independently verified as remediated with durable database/trigger integrity, balanced ledger accounting, shared ceiling protection, concurrency safety, and zero unresolved material implementation defects.

### Gate 2 — SIT integration readiness
**CONDITIONALLY READY FOR SIT INTEGRATION**
Prerequisites:
1. Controlled sequential merge with `bthreadly-security-cycle-a` across the 6 shared files (after Cycle A clears its own verification gate), wrapping the 5 new `/admin/finance/late-captures*` controller inputs for `StrictValidationPipe` compatibility and deploying migrations `20261201130000` -> `130100` -> `160000` cleanly.
2. Clean non-junction CI `npm ci` execution of `fthreadly`: `npm run build`, `npm run lint`, `npm test -- --run`, `npm run test:release-boot`, `npm run test:subscription-quotes`, and `npx playwright test tests/e2e/checkout-session-reset.spec.ts --workers=1`.

### Gate 3 — Production readiness
**PRODUCTION RELEASE REQUIREMENTS OUTSTANDING**
Prerequisites before production cutover:
1. Rehearse `20261201160000_late_capture_recovery` against a populated staging database snapshot.
2. Execute live Paystack `sk_test_*` sandbox/staging verification covering late capture webhooks/verify, `/refund`, `GET /refund?transaction=` + `merchant_note` lookup (`findByNote`), pending/ambiguous refund polling, dispute resolutions (`merchant-won`, `customer-won`, `declined`, `merchant-accepted`), payout cancellation, and delayed transfer success.
3. Run the read-only Section 15 historical SQL diagnostics on staging/production snapshots and execute authorized operator remediation prior to go-live.
4. Enforce production runtime configuration (`PAYMENTS_MODE=live`, valid `PAYSTACK_SECRET_KEY`, `ALLOW_PAYMENT_SIMULATION` & refund simulation flags unset/`false`, Redis distributed lock availability).
