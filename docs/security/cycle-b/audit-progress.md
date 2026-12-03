# Cycle B: Payment and Financial Security Audit — Progress Tracker

## Baseline & Isolation

- **Backend Remote**: `origin` -> `https://github.com/SotheriaHq/WEAZ_Backend.git` (`SotheriaHq/WEAZ_Backend`)
  - **SIT Reference**: `origin/SIT`
  - **SIT Commit Hash**: `5fbbcf0bbce67236b05418b51f0c1fe358e58c34`
  - **SIT Commit Date**: `2026-11-29 01:32:08 +0100`
  - **Cycle B Branch**: `security/cycle-b-payment-financial-security`
  - **Isolated Workspace**: `c:\Users\UTL_ADMIN\Desktop\Shawn\threadly\bthreadly-security-cycle-b`
- **Frontend Remote**: `origin` -> `https://github.com/SotheriaHq/WEAZ_Frontend.git` (`SotheriaHq/WEAZ_Frontend`)
  - **SIT Reference**: `origin/SIT`
  - **SIT Commit Hash**: `722db0baf3e94c2c404d4f8b64f9c3f3e5c4db77`
  - **SIT Commit Date**: `2026-11-28 23:48:49 +0100`
  - **Cycle B Branch**: `security/cycle-b-payment-financial-security`
  - **Isolated Workspace**: `c:\Users\UTL_ADMIN\Desktop\Shawn\threadly\fthreadly-security-cycle-b`
- **Mobile Remote**: `origin` -> `https://github.com/SotheriaHq/WEAZ_Mobile.git` (`SotheriaHq/WEAZ_Mobile`)
  - **SIT Reference**: `origin/SIT`
  - **SIT Commit Hash**: `3486b8ae4a4fac2b0702111347e859bf18e2f63f`
  - **SIT Commit Date**: `2026-11-28 23:48:54 +0100`
  - **Cycle B Branch**: `security/cycle-b-payment-financial-security`
  - **Isolated Workspace**: `c:\Users\UTL_ADMIN\Desktop\Shawn\threadly\threadly-mobile-security-cycle-b`

## Phase Status

- **Section 4 — Financial Architecture & System Discovery**: COMPLETED
- **Completed Subsections**: B.01, B.02, B.03, B.04, B.05, B.06, B.07, B.08, B.09, B.10, B.11, B.12, B.13, B.14
- **Cross-Cutting Integrity (5.1-5.6)**: COMPLETED
- **Independent Discovery (6)**: COMPLETED
- **Final Report (`audit-report.md`)**: COMPLETED
- **Phase 2 Remediation & Verification**: COMPLETED
- **Pending Subsections**: None (Phase 1 Audit + Phase 2 Remediation & Verification Complete)

## Architecture Notes

- **Authoritative Payment Provider**: Paystack live checkout and transfers (`PAYSTACK_SECRET_KEY`). Flutterwave live checkout is explicitly disabled (`initFlutterwave` throws `BadRequestException`), and Pay-on-Delivery is explicitly disabled (`PaymentService.initializeGateway` throws `BadRequestException`). Mock mode (`PAYMENTS_MODE=mock`) throws on startup when `NODE_ENV=production`, though `initBankTransfer` does not enforce a live-mode guard.
- **Currency Model**: Single charge and settlement currency (`NGN`) enforced via `assertChargeCurrency` (`currency-policy.ts`) and `BRAND_SETTLEMENT_CURRENCY = 'NGN'` (`brand-position-query.ts`). Display FX quotes use `FxRateService` with `ExchangeRateSnapshot` persisted at initialization.
- **Confirmed Absent Functionality**: No customer wallet/stored-value credit, no gift card system, and no active coupon/promo discount deduction (`discountAmount = 0` hardcoded in `PaymentService.initializeUnifiedCheckout`). Brand debt/recovery is tracked via `BrandBalanceAdjustment` and `BrandBalanceRecovery` and deducted from withdrawable `loadBrandPosition`.
- **Materialization & Ledger Model**: Standard `Order` (`payment.service.ts:8545`) and `CustomOrder` (`payment.service.ts:8743`, `custom-orders-payments.service.ts:738`) rows are only materialized after `PaymentAttempt` reaches `PAID`. Double-entry accounting is maintained in `LedgerAccount`, `LedgerTransaction`, and `LedgerEntry` (`Decimal(18,2)`), alongside `EscrowHold` (standard orders), `CustomOrderLedgerAllocation` (custom orders), `StandardOrderRefund`, `CustomOrderQueueRefund`, and `BrandSubscription` / `BrandSubscriptionInvoice` / `BrandSubscriptionPaymentCapture`.

## Findings Tracker

- **B.01 Payment Bypass (`PARTIALLY PROTECTED`)**: `CYCLE-B-B01-01` (High) — `CustomOrdersService.updateBrandProgressStage` (`src/custom-orders/custom-orders.service.ts:3713-3754`), `updateLifecycleStatus` (`3936-4032`), and `OrderService.updateStatus` (`src/order/order.service.ts:457-534`) omit `paymentStatus === PaymentStatus.PAID` checks when advancing order fulfillment/delivery/closing states.
- **B.02 Underpayment (`PARTIALLY PROTECTED`)**: `CYCLE-B-B02-01` (High) — Active `CheckoutSession` reuse (`src/payment/payment.service.ts:522-576`) returns an existing unexpired `PENDING_PAYMENT`/`PAYMENT_PROCESSING` session before inspecting current bag/custom lines or updated request payload; `CYCLE-B-B02-02` (Medium) — Float subtraction tolerance (`< 0.01` / `>= 0.01`) in `verifyPaystackAttempt` (`7304-7312`) and `webhookAmountsMatch` (`6387-6391`) allows IEEE-754 1-kobo discrepancies (`0.009999999999990905 < 0.01`); `CYCLE-B-B02-03` (Low/Medium) — `CommissionService.applyBreakdown` (`src/finance/commission.service.ts:229-240`) does not clamp `minFeeAmount <= grossAmount`, causing negative `netAmount` and invariant rejection if `minFeeAmount > grossAmount`.
- **B.03 Fake Payment Confirmation (`PARTIALLY PROTECTED`)**: `CYCLE-B-B03-01` (Medium) — `initBankTransfer` (`src/payment/payment.service.ts:3543-3611`) lacks a live-mode disable check and issues static mock Providus Bank virtual account details (`4012568897`) in live mode with 60-minute inventory holds; `CYCLE-B-B03-02` (Medium) — `isMockMode()` (`5882-5888`) fails closed at startup only for `NODE_ENV=production`, allowing `statusHint` trust (`5823-5834`) in non-production environments if `PAYMENTS_MODE=mock`.
- **B.04 Webhook Forgery & Manipulation (`PARTIALLY PROTECTED`)**: `CYCLE-B-B04-01` (High) — Paystack dispute/chargeback webhooks (`charge.dispute.*`) are unhandled across `PaystackWebhookController` and `PaymentService.recordWebhookReceipt`/`processWebhookPayload` (`2539-2560`, `6274`, `6292-6302`), preventing automatic escrow hold freezing or `CHARGEBACK` `BrandBalanceAdjustment` creation.
- **B.05 Duplicate Payment Processing (`VERIFIED SECURE`)**: Protected by `FOR UPDATE` row locks on `PaymentAttempt`, unique `PaymentEvent.providerEventKey`, unique `LedgerTransaction.idempotencyKey`, unique `CustomOrder.checkoutIntentId`, and `BrandSubscriptionPaymentCapture` deduplication + auto-compensation refund.
- **B.06 Transaction Replay (`VERIFIED SECURE`)**: Protected by `IdempotencyInterceptor` (SHA-256 body hash scoped to `userId`), single-use `CustomOrderCheckoutIntent.consumedAt`, 5-min DB-clock `BrandSubscriptionQuote`, single-use `EmailLoginCode` (`PAYOUT_REQUEST`), and `transferLeaseToken` lookup-before-retry on payouts.
- **B.07 Refund Abuse (`PARTIALLY PROTECTED`)**: `CYCLE-B-B07-01` (Medium) — `StandardOrderRefundsService` (`src/finance/standard-order-refunds.service.ts:114-166, 909-911`) lacks a cross-engine cumulative capture ceiling (`SUM(StandardOrderRefund) + SUM(CustomOrderQueueRefund) <= PaymentAttempt.amount`) and submits `order.totalAmount`/`order.currency` directly.
- **B.08 Double Spending (`NOT APPLICABLE` — Customer Wallets/Vouchers/Gift Cards; `VERIFIED SECURE` — Brand Escrow/Payouts/Recovery)**: Customer wallet, gift-card, and coupon/voucher engines do not exist in codebase (`NOT APPLICABLE`; verified `discountAmount = 0` in `PaymentService`); brand withdrawal balance is serialized via `Brand` `FOR UPDATE` lock (`payout.service.ts:282`) and unified `loadBrandPosition` subtraction of reserved/paid payouts and adjustments (`VERIFIED SECURE`).
- **B.09 Payout Manipulation (`PARTIALLY PROTECTED`)**: `CYCLE-B-B09-01` (Medium) — Failed Paystack transfers (`PayoutStatus.FAILED`) do not release source reservations in `applyPayoutStatusSideEffects` (`src/admin/payouts/admin-payouts.service.ts:1405-1428`) while `RESERVED_PAYOUT_STATUSES` includes `FAILED`, stranding funds until manual `REJECTED` transition; `CYCLE-B-B09-02` (Medium) — `AdminFinanceService.releaseEscrowHold` (`src/admin/finance/admin-finance.service.ts:1742-1795`) for `CUSTOM_ORDER` lacks row locking, dispute/refund-state checks, and `reconcileRecoveries`, and `CustomOrderAdminService.releaseEligibleLedgerAllocations` (`src/custom-order-admin/custom-order-admin.service.ts:2010-2029`) creates `PENDING_APPROVAL` payouts without checking `assertBrandPayoutSafe` upfront.
- **B.10 Commission & Platform Fee Manipulation (`PARTIALLY PROTECTED`)**: Protected by RBAC (`PAYOUTS_PROCESS`), `AdminAuditLog`, and `SettlementSnapshot` immutability; lacks upper/lower rate and fee bounds validation in `AdminFinanceService.createCommissionRule`/`updateCommissionRule` (`459-565`) and clamping in `CommissionService` (`CYCLE-B-B02-03`).
- **B.11 Financial Rounding & Precision Exploitation (`PARTIALLY PROTECTED`)**: Core ledger/position/settlement services use `Prisma.Decimal`; JS `Number()` float tolerance (`< 0.01` / `>= 0.01`) in `PaymentService` (`7304-7312`, `6387-6391`) and `AdminPayoutsService` (`1369`) plus `!==` float check in `CustomOrdersPaymentsService` (`106-113`, `462-469`) weakens exact minor-unit comparison (`CYCLE-B-B02-02`).
- **B.12 Bank Account Substitution (`VERIFIED SECURE`)**: Enforced via `UserType.BRAND`, `EmailVerifiedGuard`, mandatory live `CRITICAL_CHANGE` adaptive approval (`StorePaymentAccountSynchronizer.admit`), `Brand` `FOR UPDATE` lock, Paystack NUBAN resolve, AES-256-GCM + `StorePayoutBankClaim` uniqueness, recipient retirement, and recipient binding at transfer time (`admin-payouts.service.ts:556-564`).
- **B.13 Transaction Reference Reuse (`VERIFIED SECURE`)**: Enforced by DB `@unique` constraints across `PaymentAttempt.reference`, `PaymentAttempt.providerTransactionId`, `PaymentEvent.providerEventKey`, `PayoutEvent.providerEventKey`, `CustomOrder.checkoutIntentId`, `StandardOrderRefund.requestKey`, `LedgerTransaction.idempotencyKey`, and `BrandBalanceAdjustment.sourceKey`.
- **B.14 Currency Mismatch (`VERIFIED SECURE`)**: NGN-only charge and brand settlement policy enforced at initialization, verification, webhook, refund, and payout stages; `loadOtherCurrencyEarnings` is isolated from withdrawable NGN `loadBrandPosition`.
- **Discovery (`CYCLE-B-DISC-01`)**: Existing automated test suite surfaced TS2353 failure in `src/order/order.service.ts:245,275` against workspace Prisma Client (`sourceSection` missing in generated `OrderItemOmit`) and stale Prisma mock in `src/admin/finance/admin-finance.service.spec.ts:201` (`customOrderLedgerAllocation.aggregate` undefined).

## Tests Executed

1. `npx jest src/payment/currency-policy.spec.ts --no-cache` -> **PASSED** (1/1 suite, 3/3 tests, 49.809 s).
2. `npx jest src/payment/ src/finance/ src/payout/ src/admin/payouts/ src/admin/finance/ src/subscriptions/ src/order/ src/custom-orders/payments src/custom-orders/custom-orders-payments.service.spec.ts src/custom-orders/custom-order-refund.service.spec.ts src/custom-orders/queue/ --runInBand` -> **COMPLETED WITH FAILURES**:
   - Suites: 48 passed, 3 failed (`admin/finance/admin-finance.service.spec.ts`, `order/order.service.spec.ts`, `order/order.controller.spec.ts`), 1 skipped (51 of 52 total).
   - Tests: 395 passed, 1 failed (`AdminFinanceService ... includes settlement-state fields in finance overview`), 6 skipped (402 total, 282.482 s).
3. Frontend (`fthreadly-security-cycle-b`) `npm test -- --run ...`: **NOT RUN / BLOCKED** in Phase 1 (see Phase 2 section below).

## Phase 2 Remediation & Verification Summary

- **Remote `origin/SIT` Advance Assessment**: Checked all 3 repos cleanly before implementation (`bthreadly`: `5fbbcf0bb -> c3da87ab`, `fthreadly`: `722db0baf -> c4cb9a73`, `threadly-mobile`: `3486b8ae4 -> 050c6a50`); advances are non-overlapping Market/performance/subscription-notice commits. Per assignment scope, Phase 2 work remains cleanly on audited Cycle B baseline branches without unsolicited merge/rebase.
- **Resolved Findings**:
  - `CYCLE-B-DISC-01` (**RESOLVED**): Synced read-only `node_modules` junctions and fixed stale mocks in `admin-finance.service.spec.ts` and `order.controller.spec.ts`.
  - `CYCLE-B-B01-01` (**RESOLVED**): Enforced transactional `PaymentStatus.PAID` + `FOR UPDATE` guards in `CustomOrdersService.confirmDelivery`, `updateBrandProgressStage` (removed `DRAFT`/`PENDING_PAYMENT`), `updateLifecycleStatus`, `CustomOrderOpsCronService.autoCompleteExpiredAcceptanceWindows`, `OrderService.updateStatus`, and `StoreService.confirmOrderDelivery`.
  - `CYCLE-B-B02-01` (**RESOLVED**): Updated `PaymentService.initializeUnifiedCheckout` to compare authoritative checkout digest (`computeUnifiedCheckoutSnapshot`) and validation session before reusing any `activeSession`, cleanly superseding mismatched sessions and surfacing `LATE_PAYMENT_ON_TERMINAL_ATTEMPT` `OperationalAlert`/`PaymentEvent` without auto-fulfillment; updated `CheckoutPage.tsx` (`fthreadly`) to invalidate cached idempotency key and validation session on cart/address/method changes and `409 Conflict`.
  - `CYCLE-B-B04-01` (**RESOLVED**): Added Paystack `charge.dispute.*` (`create`, `remind`, `resolve`) webhook parsing via `data.transaction.reference` + `providerTransactionId` fallback, escrow freeze (`freezeHold`) + Paystack dispute flags on `PaymentAttempt`, merchant-won unfreeze, bounded merchant-lost `BrandBalanceAdjustmentType.CHARGEBACK` clawbacks for released net amounts + balanced `REVERSAL` ledger entries, out-of-order terminal dispute protection, and custom-order escrow release blocks (`CustomOrdersService`, `CustomOrderOpsCronService`, `AdminFinanceService`, `CustomOrderAdminService`).
  - `CYCLE-B-B02-02` (**RESOLVED**): Created `src/common/utils/money.util.ts` (`toExactMinorUnits`, `minorUnitsEqual`, `providerMinorToMajorDecimal`, `roundCurrencyMoney`) and replaced JS `< 0.01` float tolerance / `!==` checks in `PaymentService`, `CustomOrdersPaymentsService`, and `AdminPayoutsService`.
  - `CYCLE-B-B02-03` (**RESOLVED**): Added bounded rate/fee/date/currency validation in `AdminFinanceService` and `CommissionService`, cross-field partial-update validation, and negative brand earnings rejection in `CommissionService.applyBreakdown`.
  - `CYCLE-B-B03-01` & `CYCLE-B-B03-02` (**RESOLVED**): Blocked `PaymentMethod.BANK_TRANSFER` directly in `PaymentService.initBankTransfer`/`initializeGateway` in live mode; hardened `onModuleInit`, `allowPaymentSimulation`, and `resolveVerificationStatus` so mock/simulation and `statusHint` fail closed outside local `development`/`test` or whenever a `sk_live_` Paystack secret is configured.
  - `CYCLE-B-B07-01` (**RESOLVED**): Created `src/finance/capture-refund-ceiling.ts` (`assertSharedCaptureRefundCeiling`) and enforced unified `StandardOrderRefund + CustomOrderQueueRefund + lostChargebacks <= PaymentAttempt.amount` checks under `PaymentAttempt` `FOR UPDATE` locks across both `StandardOrderRefundsService` and `CustomOrderQueueService` (`requestCancellationInTransaction`, `requestFullRefundInTransaction`, `requestPartialRefundInTransaction`).
  - `CYCLE-B-B09-01` (**RESOLVED**): Extracted `src/finance/payout-reservation-release.ts`; added auto-rejection + reservation release for non-retriable Paystack terminal failure statuses (`ABANDONED`, `REJECTED`, `BLOCKED`), `AdminPayoutsService.reconcileStaleFailedPayouts`, and brand self-service `POST brands/:brandId/payouts/:payoutId/cancel-failed` (`PayoutController` / `PayoutService`), while preserving strict guards against releasing active leases or `OUTCOME_UNKNOWN`/outstanding transfers.
  - `CYCLE-B-B09-02` (**RESOLVED**): Added transactional `FOR UPDATE` locking, cancelled/refund/dispute/Paystack-dispute checks, atomic `WHERE status = 'HELD'` guard, and `brandBalance.lockBrand` + `reconcileRecoveries` to `AdminFinanceService.releaseEscrowHold` (`CUSTOM_ORDER`), plus upfront `assertBrandPayoutSafe` and live dispute/Paystack-dispute exclusions in `CustomOrderAdminService.releaseEligibleLedgerAllocations`.
- **Reclassified Clarification (`B.08`)**: Customer stored-value wallets, gift cards, and vouchers are `NOT APPLICABLE` (absent in codebase); brand/escrow/payout/recovery double-spending protections are `VERIFIED SECURE`.
- **Phase 2 Final Verification Status**:
  - Backend: `npx tsc --noEmit` (**PASSED**, 0 errors) and all targeted Cycle B Jest suites (`--maxWorkers=3`) **PASSED**.
  - Frontend: `npx tsc -b` (**PASSED**, 0 errors); headless Chromium Playwright E2E `tests/e2e/checkout-session-reset.spec.ts` (`--workers=1`) **PASSED (1/1, `23.2s`)**; `npx vitest` in worktree hit pre-existing NTFS `node_modules` junction module-split at `src/setupTests.ts:5:1` (`Vitest failed to find the current suite`).
  - Mobile: `npm exec tsc -- --noEmit` (**PASSED**, 0 errors), `npm run audit:design-system` (**PASSED**, `0/0`), `test-mobile-checkout-contract.js` (**PASSED**), `test-display-currency.cjs` (**PASSED**), `test-subscription-quotes.cjs` (**PASSED**, `6/6`). Pre-existing baseline `ARU`/`WIEZ` wording drift in `test-refund-presentation-contract.js` and `test-custom-order-queue-contract.js` left untouched.
