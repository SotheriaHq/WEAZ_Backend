# ARU — Cycle B: Phase 2.1 Corrective Remediation Report

- **Date**: 2026-12-01
- **Worktrees (`security/cycle-b-payment-financial-security`)**:
  - **Backend (`SotheriaHq/WEAZ_Backend`)**: `bthreadly-security-cycle-b` (HEAD `5fbbcf0bbce67236b05418b51f0c1fe358e58c34`, uncommitted/unpushed)
  - **Frontend (`SotheriaHq/WEAZ_Frontend`)**: `fthreadly-security-cycle-b` (HEAD `722db0baf3e94c2c404d4f8b64f9c3f3e5c4db77`, uncommitted/unpushed)
  - **Mobile (`SotheriaHq/WEAZ_Mobile`)**: `threadly-mobile-security-cycle-b` (HEAD `3486b8ae4a4fac2b0702111347e859bf18e2f63f`, clean)
- **Authoritative Input**: [independent-review-report.md](./independent-review-report.md) (preserved unmodified)

---

## A. Executive Summary & Corrective Verdict

All **6 Independent Review Findings (`CYCLE-B-REV-01` through `CYCLE-B-REV-06`)** and the **PostgreSQL database concurrency verification gap** identified during the independent review have been resolved, verified under strict single-heavy-job resource discipline, and tested against both mocked unit suites and real PostgreSQL transactions.

In addition, real PostgreSQL concurrency testing uncovered a latent schema mismatch in `releasePayoutSourceReservations` (`src/finance/payout-reservation-release.ts`): `PayoutLedgerSourceAllocation.payoutId` is non-nullable (`String @db.Uuid`) in `prisma/schema.prisma`, so `updateMany({ data: { payoutId: null } })` would fail at runtime with PostgreSQL constraint error `23502` on standard-order payouts. That path was corrected to `deleteMany({ where: { payoutId } })` and verified end-to-end against PostgreSQL.

- **Security Findings Remediated**: **6 / 6 (`CYCLE-B-REV-01`–`CYCLE-B-REV-06`) REMEDIATED & VERIFIED**
- **Real PostgreSQL Concurrency Verification**: **PASS** (`custom-order-queue.integration.spec.ts` `6/6` + 4 Cycle B concurrency proofs on migrated PostgreSQL schema)
- **Backend Consolidated Suite (`--maxWorkers=3`)**: **48 passed, 48 total suites; 472 passed, 472 total tests; 0 failed; 0 skipped** (`191.469 s`)
- **TypeScript (`tsc`)**: **0 errors** across Backend (`npx tsc --noEmit`), Frontend (`npx tsc -b`), and Mobile (`npm exec tsc -- --noEmit`)
- **Playwright Headless E2E**: **1 / 1 PASS (`58.9 s`, `checkout-session-reset.spec.ts`)**
- **Frontend Vitest Local Execution**: **BLOCKED LOCALLY** (`Error: Vitest failed to find the current suite` at `src/setupTests.ts:5:1` caused by NTFS junction `fthreadly-security-cycle-b\node_modules -> fthreadly\node_modules`; requires clean `npm ci` execution on CI/integration branch)

**Cycle B Phase 2.1 Verdict: CONDITIONAL PASS — All 6 review findings and real PostgreSQL concurrency checks verified PASS; final production merge gate requires CI execution of Frontend Vitest in a non-junction install (`npm ci`) and sequential conflict resolution with Cycle A (`bthreadly-security-cycle-a`).**

---

## B. Corrective Remediation Matrix (`CYCLE-B-REV-01` through `CYCLE-B-REV-06`)

| ID | Severity | Root Cause Addressed | Implemented Fix & Exact Files | Verification Tests | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`CYCLE-B-REV-01`** | **High** | `applyProviderTransferSync` did not block `REJECTED` payouts (whose reservations were already released) from transitioning back to `PAID` on delayed `transfer.success`, and `applyPayoutStatusSideEffects` skipped parity checks when allocations were empty. Also `releasePayoutSourceReservations` attempted `payoutId: null` on non-nullable `PayoutLedgerSourceAllocation`. | Created `src/finance/payout-reservation-release.ts` (`verifyPaystackTransferForRelease`, `doesPaystackTransferPayloadMatchPayout`, `sumReservedPayoutSourceAmount`, `releasePayoutSourceReservations` using `deleteMany` for `PayoutLedgerSourceAllocation`, `reconcileLateSuccessAfterReleaseInTx`). Updated `AdminPayoutsService.applyProviderTransferSync`, `applyPayoutStatusSideEffects` (throws `ConflictException` on `REJECTED -> PAID`), and `reconcileStaleFailedPayouts` (`src/admin/payouts/admin-payouts.service.ts`) to verify live Paystack status off-lock and escalate late successes into `RECONCILIATION_REVIEW` with idempotent `PAYOUT_DISBURSED` ledger + `LATE_SUCCESS_AFTER_REJECTION` `PayoutEvent` + `CRITICAL` `OperationalAlert`. | `src/admin/payouts/admin-payouts.service.spec.ts` + real PostgreSQL concurrency Proof 2 (`verify-cycle-b-concurrency.ts`) | **REMEDIATED & VERIFIED** |
| **`CYCLE-B-REV-02`** | **Medium** | Lost Paystack chargebacks on `CustomOrder` reversed allocations and raised `CHARGEBACK` brand debt but omitted balanced `LedgerService.postTransaction(..., 'REVERSAL')`; standard-order chargebacks used `BRAND:<id>:AVAILABLE` instead of canonical `BRAND_WALLET:<id>`; custom chargeback math needed `PLACEMENT_CAPTURE` separation. | Updated `PaymentService.processPaystackDisputeWebhook` (`src/payment/payment.service.ts`): switched standard-order wallet line to `BRAND_WALLET:${hold.brandId}`; filtered out `PLACEMENT_CAPTURE` when split allocations exist on custom orders; added balanced `LedgerService.postTransaction` (`type: 'REVERSAL'`, idempotencyKey `` `ledger:chargeback:${disputeId}:custom:${customOrder.id}` ``, `DEBIT SYSTEM:CUSTOM_ORDER_ESCROW`, `DEBIT SYSTEM:PLATFORM_COMMISSION_REVENUE`, `DEBIT BRAND_WALLET:${customOrder.brandId}`, `CREDIT SYSTEM:GATEWAY_RECEIVABLES`). | `src/payment/payment.service.spec.ts` (`Phase 2.1 Group 2`, `REV-02` specs) | **REMEDIATED & VERIFIED** |
| **`CYCLE-B-REV-03`** | **Medium** | `AdminPayoutsService.reconcileStaleFailedPayouts` had no `@Cron` scheduler or distributed lock wrapper. | Added `AdminPayoutsCronService` (`src/admin/payouts/admin-payouts.cron.service.ts`) with `@Cron(CronExpression.EVERY_HOUR)`, local re-entrancy guard, and Redis `NX` `PX 300000` distributed lock (`payout:reconcile-stale-failed:lock` via `WebhookEventsQueueService.getRedisClient()`); registered in `AdminModule` (`src/admin/admin.module.ts`). | `src/admin/payouts/admin-payouts.cron.service.spec.ts` | **REMEDIATED & VERIFIED** |
| **`CYCLE-B-REV-04`** | **Medium** | (1) `alreadyRefunded` did not exclude `FAILED`/`CANCELLED`/`REJECTED` refunds on standard & custom chargebacks; (2) `lostResolutions` omitted `'merchant-lost'` and unrecognized/malformed `charge.dispute.resolve` payloads silently marked processed; (3) `merchant-won` left eligible `CustomOrderLedgerAllocation` rows stuck in `HELD`. | Updated `PaymentService.processPaystackDisputeWebhook` (`src/payment/payment.service.ts`): excluded `['FAILED', 'CANCELLED', 'REJECTED']` refunds on both `StandardOrderRefund` and `CustomOrderQueueRefund`; added `'merchant-lost'` explicitly to `lostResolutions`; added fail-closed `isUnrecognizedDisputeOutcome` branch keeping holds frozen, setting `hasActivePaystackDispute: true`, logging `PAYSTACK_DISPUTE_UNRECOGNIZED_OUTCOME` (`processedAt: null`) & `HIGH` `OperationalAlert`, and throwing `ConflictException` outside `$transaction` so webhook is not marked processed; added post-`won` custom-order restoration (`COMPLETED` restores `BRAND_ACCEPTANCE_PORTION` + `FINAL_COMPLETION_PORTION` + `postCustomOrderFinalRelease`; active orders restore `BRAND_ACCEPTANCE_PORTION` only, gated by `PAID`, `!cancelledAt`, zero open custom disputes, `lockBrand` + `reconcileRecoveries`). | `src/payment/payment.service.spec.ts` (`Phase 2.1 Group 2`, `REV-04` specs) | **REMEDIATED & VERIFIED** |
| **`CYCLE-B-REV-05`** | **Low/Med** | `verifyPayment` returned unpaid on `CANCELLED`/`EXPIRED` Paystack attempts without live provider inspection; stale expiry did not check Paystack before expiring; `assertExistingSessionMatchesRequest` ignored `validationSessionId` changes. | Updated `PaymentService` (`src/payment/payment.service.ts`): added `inspectTerminalAttemptWithProvider` to `verifyPayment` (`UNIFIED_CHECKOUT` & `STANDARD_ORDER` terminal paths); added customer-safe recovery messages in `buildVerifyResult` & `buildUnifiedVerifyResult`; added `discoverySource`, idempotency guard, `lateCaptureRecoveryState`, `lateCaptureDisposition`, and `checkoutSessionId` metadata to `recordLatePaymentOnTerminalAttempt`; upgraded `reconcileStalePaymentAttempts` to check provider via `resolveAttemptVerification` & `canExpiredAttemptStillFulfillSafely` before expiring and added bounded `reconcileTerminalLateCaptures` sweep; added `validationSessionId` mismatch `ConflictException` in `assertExistingSessionMatchesRequest`. | `src/payment/payment.service.spec.ts` (`Phase 2.1 Group 3`, `REV-05` specs) | **REMEDIATED & VERIFIED** |
| **`CYCLE-B-REV-06`** | **Low** | Self-service `POST brands/:brandId/payouts/:payoutId/cancel-failed` trusted stored failure status without live Paystack check, lacked `AdminAuditLog` recording, and omitted active/verified owner check. | Updated `PayoutController.cancelFailedPayout` (`src/payout/payout.controller.ts`) to forward `req`; hardened `PayoutService.cancelFailedPayout` (`src/payout/payout.service.ts`) with active & email-verified owner enforcement (`ForbiddenException`), off-lock `verifyPaystackTransferForRelease` (escalating unexpected `CONFIRMED_SUCCESS` into `RECONCILIATION_REVIEW` + `UNEXPECTED_PROVIDER_SUCCESS_ON_CANCEL` `PayoutEvent` + `CRITICAL` `OperationalAlert` + `ConflictException`), re-locked state/transfer-code stability check, `releasePayoutSourceReservations`, and `adminAuditService?.safeLogInTransaction(..., req)` (`CANCEL_FAILED_PAYOUT`, IP, correlationId). | `src/payout/payout.service.spec.ts`, `src/payout/payout.controller.spec.ts` | **REMEDIATED & VERIFIED** |

---

## C. Verification Group 4 Outcomes

### 1. Real PostgreSQL Integration & Concurrency Verification (`PASS`)
Executed against ephemeral loopback PostgreSQL databases (`wiez_queue_validation_<uuid32>`, full 188 migrations deployed via `prisma migrate deploy`, cleanly terminated and dropped in `finally` with `0` leaked test databases):

1. **Existing Queue & Refund Integration Suite (`src/custom-orders/queue/custom-order-queue.integration.spec.ts`)**:
   - **Result**: **PASS — 1/1 suite, 6/6 tests (`43.528 s`)**
   - Covers real PostgreSQL transactional admission serialization, Up Next protection, capture ceiling across siblings, partial refund reserve/remainder accounting, and dispute resolution.
2. **Cycle B Dedicated Concurrency Proof (`verify-cycle-b-concurrency.ts` against migrated PostgreSQL)**:
   - **Proof 1 — Standard Order Shared Capture Ceiling Race**: Two concurrent transactions racing via `lockPaymentAttempt` + `assertSharedCaptureRefundCeiling` for `6,000` NGN each against a shared `10,000` NGN `PaymentAttempt` — **PASS** (1 fulfilled, 1 rejected).
   - **Proof 2 — Payout Cancel (`FAILED -> REJECTED`) vs Delayed Transfer Success**: Concurrent `lockPayoutSource` (`Brand FOR NO KEY UPDATE` + `Payout FOR UPDATE`) transactions where `cancelFailedPayout` transitions `FAILED -> REJECTED` and deletes `PayoutLedgerSourceAllocation` rows while delayed `applyProviderTransferSync` blocks on lock, observes `REJECTED`, and escalates via `reconcileLateSuccessAfterReleaseInTx` — **PASS** (`RECONCILIATION_REVIEW`, `paidAt = null`, `0` leaked `PayoutLedgerSourceAllocation` rows, `1` `LATE_SUCCESS_AFTER_REJECTION` event).
   - **Proof 3 — Escrow Dispute Freeze vs Final Release & Duplicate Concurrent Final Releases**: `StandardOrderEscrowService.freezeHold` + `releaseFinalPortionNow` serialize cleanly (`FROZEN` respected, `secondReleasedAt = null`), and duplicate concurrent `releaseFinalPortionNow` calls after unfreeze emit strictly `1` `LedgerTransaction` (`ledger:order:<id>:final_release`) — **PASS**.
   - **Proof 4 — Concurrent Brand Withdrawal Serialization**: Two parallel `5,000` NGN payout admissions under `Brand FOR UPDATE` + `loadBrandPosition` against `7,200` NGN available position admit strictly `1` payout, leaving `2,200.00` NGN positive position — **PASS**.

### 2. Frontend Vitest Junction Investigation (`BLOCKED LOCALLY`)
- Command run: `$env:NODE_OPTIONS='--preserve-symlinks'; npx vitest run src/api/subscriptionQuote.test.ts` inside `fthreadly-security-cycle-b`.
- Result: **FAILED (`0 test`)** at `src/setupTests.ts:5:1` with `Error: Vitest failed to find the current suite`.
- Root Cause: `fthreadly-security-cycle-b\node_modules` is an NTFS directory junction pointing to `fthreadly\node_modules` (`fs.lstatSync().isSymbolicLink() === true`), causing Vitest v4.1.12's Vite SSR module runner to split `vitest` runtime identity between the junctioned `node_modules` and worktree `src/setupTests.ts`.
- Required CI Verification Procedure: On a standard non-junctioned CI checkout (`npm ci`), execute `npm test -- --run` (and `npm run test:release-boot`, `npm run test:subscription-quotes`). No Vite or Vitest workaround configuration was committed into `fthreadly-security-cycle-b`.

### 3. Mobile Baseline Confirmation (`PARTIAL — PRE-EXISTING COPY DRIFT CONFIRMED`)
- `npm exec tsc -- --noEmit`: **PASS (`0` errors)**
- `npm run audit:design-system`: **PASS (`Findings: 0/0`)**
- `node scripts/test-mobile-checkout-contract.js`: **PASS**
- `node scripts/test-display-currency.cjs`: **PASS**
- `node scripts/test-subscription-quotes.cjs`: **PASS (`6/6`)**
- `node scripts/test-refund-presentation-contract.js` & `node scripts/test-custom-order-queue-contract.js`: Fail (exit `1`) exclusively on pre-existing `'ARU'` vs `'WIEZ'` brand string expectations on untouched baseline `3486b8ae4`.

### 4. Cycle A Integration Overlap Checklist (`bthreadly-security-cycle-a`)
| File | Cycle A Changes (`bthreadly-security-cycle-a`) | Cycle B Changes (`bthreadly-security-cycle-b`) | Merge Guidance |
| :--- | :--- | :--- | :--- |
| **`src/payment/payment.service.ts`** | Lines ~`4-65` (`paymentRequestSnapshot`, `requireCartQuantity`, `commerceAmount`, `MAX_CHECKOUT_TOTAL_NGN`), ~`622-645` (Decimal subtotal + 5M NGN cap), ~`5667`, ~`6821-6861`, ~`7562-7640` | Lines `33-80` (imports), `554-864` (unified checkout session lock/digest/supersession), `1909-2485` (terminal `verifyPayment` & stale/late reconciliation), `6324-7029` (live `BANK_TRANSFER`/sim guards), `10222-11720` (`charge.dispute.*` + late capture + custom/std ledger reversal) | **Manual coordinated merge required** around `initializeUnifiedCheckout` (`622-645`) and shared helper imports/validation around `6821-7640`: preserve both Cycle A `commerceAmount` / `MAX_CHECKOUT_TOTAL_NGN` / DTO sanitizers and Cycle B snapshot digest / locking / dispute & late-capture logic. |
| **`src/admin/finance/admin-finance.service.spec.ts`** | Lines ~`44`, `325` (`queuedCustomHeldAmount`/`pendingRefundAmount` mock fields & overview test) | Lines ~`44-96` (`queryRaw` & service dependency mocks) & `344+` (commission rule bounds + custom release lock specs) | **Manual test-file merge required** around line `44` mock fixture & trailing specs: merge both mock properties and both describe/it blocks. |
| **`src/store/store.service.ts`** | Lines `90-6975` (`createOrder`/cart quantity/commerce inputs) | Lines `8322-8338` (`confirmOrderDelivery` `PaymentStatus.PAID` CAS guard) | **Disjoint line ranges** — should auto-merge cleanly; run combined `store.service.spec.ts`. |
| **New Cycle B Files** | None overlapping | `payout-reservation-release.ts`, `admin-payouts.cron.service.ts(.spec.ts)`, `money.util.ts(.spec.ts)`, `capture-refund-ceiling.ts(.spec.ts)`, `commission.service.spec.ts` | Zero path conflicts; ensure `AdminModule` imports remain clean after merge. |

---

## D. Consolidated Post-Edit Verification Results

| Check Scope | Workspace | Command / Target | Result | Observed Evidence |
| :--- | :--- | :--- | :--- | :--- |
| **Consolidated Backend Jest** | `bthreadly-security-cycle-b` | 19 targets / regex across `money.util`, `finance`, `payment`, `payout`, `admin/payouts`, `admin/finance`, `order`, `store`, `custom-orders`, `custom-order-ops`, `custom-order-admin`, `subscriptions` (`--maxWorkers=3`) | **PASS** | **`48 passed, 48 total` suites · `472 passed, 472 total` tests (`0` failed, `0` skipped) · `191.469 s`** |
| **Backend TypeScript** | `bthreadly-security-cycle-b` | `npx tsc --noEmit` | **PASS** | `0` errors |
| **Backend Module Cycles & CORS Headers** | `bthreadly-security-cycle-b` | `node scripts/check-module-cycles.js` & `node scripts/test-client-headers-allowed.js` | **PASS** | `58 modules, 4 cycle(s)` deferred; `8 client headers` permitted |
| **PostgreSQL Integration & Concurrency** | `bthreadly-security-cycle-b` | `custom-order-queue.integration.spec.ts` + `verify-cycle-b-concurrency.ts` (ephemeral DB `wiez_queue_validation_<uuid32>`) | **PASS** | Queue integration: **`6/6` PASS (`43.528 s`)**; Cycle B concurrency: **`4/4` PASS**; ephemeral DBs dropped (`0` leaked) |
| **Frontend TypeScript** | `fthreadly-security-cycle-b` | `npx tsc -b` | **PASS** | `0` errors |
| **Frontend Playwright Headless E2E** | `fthreadly-security-cycle-b` | `tests/e2e/checkout-session-reset.spec.ts --workers=1` | **PASS** | **`1 passed` (`58.9 s`; test `35.9 s`, headless Chromium, `0` errors)** |
| **Frontend API Contract** | `fthreadly-security-cycle-b` | `node scripts/test-api-contract.cjs` | **PASS** | `Web API contract parity checks passed` |
| **Frontend Vitest Probe** | `fthreadly-security-cycle-b` | `$env:NODE_OPTIONS='--preserve-symlinks'; npx vitest run src/api/subscriptionQuote.test.ts` | **BLOCKED (Junction)** | Failed (`0 test`) at `src/setupTests.ts:5:1` due to NTFS `node_modules` junction; requires clean CI `npm ci` |
| **Mobile TypeScript, Audit & Contracts** | `threadly-mobile-security-cycle-b` | `npm exec tsc -- --noEmit`, `npm run audit:design-system`, `test-mobile-checkout-contract.js`, `test-display-currency.cjs`, `test-subscription-quotes.cjs` | **PASS** | `tsc`: `0` errors; design audit: `0/0`; checkout, currency, quotes (`6/6`): **PASS** (2 unrelated pre-existing `WIEZ` copy scripts fail on baseline `3486b8ae4`) |
| **Rule 27 Hygiene Check** | All Cycle B modified/new files & docs | `Select-String` scan for forbidden workspace meta/AI references | **PASS** | `0` matches |

---

## E. Deployment & Integration Checklist

1. **Sequential Merge on Integration Branch**: Merge Cycle A (`bthreadly-security-cycle-a`) and Cycle B (`bthreadly-security-cycle-b`, `fthreadly-security-cycle-b`, `threadly-mobile-security-cycle-b`), resolving the 2 textual overlaps in `src/payment/payment.service.ts` and `src/admin/finance/admin-finance.service.spec.ts`, then re-run combined Jest + `npx tsc --noEmit`.
2. **CI Frontend Vitest Execution**: Run the full `fthreadly` Vitest suite inside a non-junctioned checkout (`npm ci`) to remove the local NTFS symlink restriction.
3. **Production/Staging Runtime Environment**: Verify `PAYMENTS_MODE=live`, valid `PAYSTACK_SECRET_KEY` (`sk_test_*` on staging/SIT, `sk_live_*` on prod), `ALLOW_PAYMENT_SIMULATION` unset/`false`, Redis connectivity for `AdminPayoutsCronService` distributed lock (`payout:reconcile-stale-failed:lock`), and `FAILED_PAYOUT_AUTO_RELEASE_HOURS` threshold.
4. **Operational Backfill Before Cutover**: Inspect historical Paystack disputes (`GET /dispute`), aged `FAILED` payouts, and any flagged `LATE_PAYMENT_ON_TERMINAL_ATTEMPT` alerts in SIT/prod before enabling live webhooks and hourly payout cron.
