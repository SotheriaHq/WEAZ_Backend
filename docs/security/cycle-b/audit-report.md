# ARU — Cycle B: Payment and Financial Security Audit Report (Phase 1)

**Initiative**: ARU 12-Cycle Application Security Verification and Hardening Initiative  
**Assignment**: Cycle B, Phase 1 — Comprehensive Payment and Financial Security Audit  
**Baseline Date**: 2026-11-29  
**Scope**: Read-only architecture discovery, control verification, vulnerability identification, test verification, and Phase 2 remediation handover (`bthreadly`, `fthreadly`, `threadly-mobile`). No application source code, tests, schemas, dependencies, or production configurations were modified.

---

## 9.1 Executive Summary

ARU already implements a mature, defense-in-depth financial architecture centered on Paystack as the sole active live gateway, NGN-only charge and brand settlement enforcement, server-side checkout pricing and FX snapshot persistence, `PAID`-gated order materialization, idempotent webhook ingestion (`rawBody` + HMAC-SHA512 + `req.ip` allowlist + durable queue + unique event keys), double-entry PostgreSQL ledger accounting, OTP-authorized brand payouts (`Brand` `FOR UPDATE` + `loadBrandPosition`), and adaptive step-up approval for bank payout account changes.

Across the 14 audit subsections (`B.01`–`B.14`):
- **6 subsections**: `B.08` — Customer Stored-Value Wallets / Vouchers / Gift Cards (`NOT APPLICABLE` — verified absent from codebase); Brand Balance / Escrow / Payout / Recovery controls (`VERIFIED SECURE`); and `B.05`, `B.06`, `B.12`, `B.13`, `B.14` (`VERIFIED SECURE`).
- **8 subsections** are **PARTIALLY PROTECTED** due to specific confirmed business-logic, state-machine, precision, or lifecycle gaps (`B.01`, `B.02`, `B.03`, `B.04`, `B.07`, `B.09`, `B.10`, `B.11`), yielding **11 confirmed vulnerability findings** (**3 High**, **6 Medium**, **2 Low/Medium**) plus **1 operational/test build hygiene discovery** (`CYCLE-B-DISC-01`).

**Most critical issues requiring Phase 2 remediation**:
1. **Unpaid/Refunded Order Fulfillment Transitions (`CYCLE-B-B01-01`, High)**: `CustomOrdersService.updateBrandProgressStage` (`custom-orders.service.ts:3713-3754`), `updateLifecycleStatus` (`3936-4032`), and `OrderService.updateStatus` (`order.service.ts:457-534`) permit status progression (including `DRAFT`/`PENDING_PAYMENT` custom orders and shipment/delivery transitions) without asserting `paymentStatus === PaymentStatus.PAID`.
2. **Active Unified Checkout Session Reuse Before Recomputing Cart/Payload (`CYCLE-B-B02-01`, High)**: `PaymentService.initializeUnifiedCheckout` (`payment.service.ts:522-576`) returns an unexpired `PENDING_PAYMENT`/`PAYMENT_PROCESSING` session before loading live cart/custom lines or validating changed shipping state/gateway/payload.
3. **Missing Chargeback Webhook Handling (`CYCLE-B-B04-01`, High)**: Paystack `charge.dispute.*` events are ignored/unmatched in `PaymentService` webhook ingress (`payment.service.ts:2539-2560`, `6274`, `6292-6302`), leaving escrow holds unfrozen and omitting automated `BrandBalanceAdjustmentType.CHARGEBACK` debt creation.

---

## 9.2 Repository & Branch Baseline

All Cycle B audit operations were conducted inside dedicated, isolated Git worktrees branched directly from each repository's latest fetched `origin/SIT` commit, without disturbing primary checkouts or parallel Cycle A work.

| Repository | Remote | Baseline Reference | Baseline Commit Hash | Baseline Commit Date | Cycle B Branch | Isolated Workspace | Working Tree Status (End of Phase 1) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Backend (`bthreadly`) | `origin` (`SotheriaHq/WEAZ_Backend`) | `origin/SIT` | `5fbbcf0bbce67236b05418b51f0c1fe358e58c34` | `2026-11-29 01:32:08 +0100` | `security/cycle-b-payment-financial-security` | `c:\Users\UTL_ADMIN\Desktop\Shawn\threadly\bthreadly-security-cycle-b` | Clean of app edits; contains only untracked `docs/security/cycle-b/` audit docs (+ read-only `node_modules` junction) |
| Frontend (`fthreadly`) | `origin` (`SotheriaHq/WEAZ_Frontend`) | `origin/SIT` | `722db0baf3e94c2c404d4f8b64f9c3f3e5c4db77` | `2026-11-28 23:48:49 +0100` | `security/cycle-b-payment-financial-security` | `c:\Users\UTL_ADMIN\Desktop\Shawn\threadly\fthreadly-security-cycle-b` | Clean (zero modified/untracked files) |
| Mobile (`threadly-mobile`) | `origin` (`SotheriaHq/WEAZ_Mobile`) | `origin/SIT` | `3486b8ae4a4fac2b0702111347e859bf18e2f63f` | `2026-11-28 23:48:54 +0100` | `security/cycle-b-payment-financial-security` | `c:\Users\UTL_ADMIN\Desktop\Shawn\threadly\threadly-mobile-security-cycle-b` | Clean (zero modified/untracked files) |

**Limitations Noted**:
- Backend `node_modules` in `bthreadly-security-cycle-b` is a directory junction to `bthreadly\node_modules` for local Jest execution. No packages were installed and `prisma generate` was not executed in `bthreadly`, resulting in a schema-vs-generated-client mismatch on `OrderItem.sourceSection` (`CYCLE-B-DISC-01`).
- Frontend `fthreadly-security-cycle-b` does not have `node_modules` installed; frontend code was audited statically while frontend Vitest unit tests remain unexecuted in the isolated worktree.

---

## 9.3 Financial Architecture Overview

### Payment Providers & Trust Boundaries
- **Paystack** (`PAYSTACK_SECRET_KEY`): Sole active live payment and payout provider across unified checkout, custom-order payments, brand subscriptions (`wzsub-*`), refunds (`RefundProviderClient`), NUBAN verification/recipient creation, and bank transfers (`AdminPayoutsService`).
- **Flutterwave** (`FLUTTERWAVE_*`): Legacy/standby integration. Live checkout is explicitly blocked (`PaymentService.initFlutterwave` throws `'Flutterwave live checkout is not enabled on this deployment. Use Paystack for live checkout.'` at `payment.service.ts:3406`), though webhook ingress and refund code paths retain support.
- **Pay on Delivery**: Explicitly blocked (`payment.service.ts:2954-2957`).
- **Bank Transfer** (`PaymentMethod.BANK_TRANSFER`): Returns static mock virtual account details (`Providus Bank` / `4012568897` at `payment.service.ts:3572-3573`); lacks a live-mode block (`CYCLE-B-B03-01`).

### Confirmed Feature Inventory
- **Unified Checkout (`PaymentModule` + `BaggingModule` + `StoreModule`)**: Materializes multi-brand `Order` records (`payment.service.ts:8545`) and admitted `CustomOrder` records (`payment.service.ts:8743`, `custom-orders-payments.service.ts:738`) strictly after `PaymentAttempt` transitions to `PAID`. Pre-payment inventory is held via `InventoryReservation` and `CheckoutSession` (`PENDING_PAYMENT`/`PAYMENT_PROCESSING`).
- **Escrow, Commission, & Ledger (`FinanceModule`)**: Standard orders create `SettlementSnapshot` + `EscrowHold` (splitting optional shipment upfront release and post-delivery final release, debited/credited in `LedgerAccount` / `LedgerTransaction` / `LedgerEntry`). Custom orders use `CustomOrderLedgerAllocation` (queue intake placement capture, acceptance portion, and final completion portion).
- **Refunds & Brand Debt Recovery**: Managed by `StandardOrderRefundsService` (standard orders), `CustomOrderQueueRefundsService` (custom full/queue/partial dispute refunds), and `SubscriptionsService` (duplicate/late capture compensation). Released brand funds refunded to shoppers generate `BrandBalanceAdjustment` (`REFUND_CLAWBACK`) rows and reduce subsequent payouts via `loadBrandPosition` (`src/finance/brand-position-query.ts`) and `BrandBalanceService.reconcileRecoveries`.
- **Payouts & Bank Accounts (`PayoutModule`, `AdminPayoutsModule`, `StoreModule`)**: Brands request payouts above ₦5,000 via 2-step email OTP (`PAYOUT_REQUEST`) bound to `brandId|amount`. Admin payouts are claimed, approved, verified against `loadBrandPosition` + `assertBrandPayoutSafe`, executed via Paystack `/transfer`, and reconciled via `transfer.*` webhooks. Bank account changes (`PATCH /store/payment-account`) require `BRAND_OWNER` `CRITICAL_CHANGE` adaptive approval and AES-256-GCM + HMAC claim uniqueness.
- **Confirmed Absent**: No customer wallet or stored-value balance, no gift card system, and no promo/coupon discount engine (`discountAmount = 0` hardcoded at `payment.service.ts:640`).

---

## 9.4 Coverage Matrix (`B.01`–`B.14`)

| Subsection | Title | Classification | Summary Basis |
| :--- | :--- | :--- | :--- |
| **B.01** | Payment Bypass | `PARTIALLY PROTECTED` | Materialization requires `PAID`; however, fulfillment/progress/lifecycle status updates (`CustomOrdersService`, `OrderService`) omit `paymentStatus === PAID` guards (`CYCLE-B-B01-01`). |
| **B.02** | Underpayment | `PARTIALLY PROTECTED` | Server computes prices, shipping, and NGN FX snapshots; however, unexpired `activeSession` reuse skips cart/request re-validation (`CYCLE-B-B02-01`), JS float `< 0.01` tolerance permits 1-kobo drift (`CYCLE-B-B02-02`), and `minFeeAmount` is uncapped (`CYCLE-B-B02-03`). |
| **B.03** | Fake Payment Confirmation | `PARTIALLY PROTECTED` | Live Paystack verification ignores `statusHint` and requires provider confirmation, and web/mobile UIs delegate to backend verify; however, `initBankTransfer` runs in live mode with static mock instructions (`CYCLE-B-B03-01`) and `isMockMode` only blocks startup in `NODE_ENV=production` (`CYCLE-B-B03-02`). |
| **B.04** | Webhook Forgery & Manipulation | `PARTIALLY PROTECTED` | Webhook ingress enforces `rawBody` HMAC-SHA512 (`timingSafeEqual`), `req.ip` allowlist, queue durability, and unique `providerEventKey`; however, Paystack chargeback (`charge.dispute.*`) events are unhandled (`CYCLE-B-B04-01`). |
| **B.05** | Duplicate Payment Processing | `VERIFIED SECURE` | `PaymentAttempt` `FOR UPDATE` locking, unique `PaymentEvent.providerEventKey`, unique `LedgerTransaction.idempotencyKey`, unique `CustomOrder.checkoutIntentId`, and `BrandSubscriptionPaymentCapture` deduplication prevent double processing/fulfillment. |
| **B.06** | Transaction Replay | `VERIFIED SECURE` | `IdempotencyInterceptor` (`userId` + SHA-256 request body), single-use `CustomOrderCheckoutIntent.consumedAt`, 5-min DB-clock `BrandSubscriptionQuote`, single-use `PAYOUT_REQUEST` OTPs, and `transferLeaseToken` lookup-before-retry prevent replay. |
| **B.07** | Refund Abuse | `PARTIALLY PROTECTED` | Refunds reserve atomically under lock, verify original captures before submission, bind `requestKey` idempotency, and raise `REFUND_CLAWBACK` debt; however, `StandardOrderRefundsService` lacks a cross-engine capture-level ceiling across shared attempts (`CYCLE-B-B07-01`). |
| **B.08** | Double Spending (Customer Wallets/Vouchers vs Brand Balance) | `NOT APPLICABLE` (Customer Wallets/Vouchers/Gift Cards) / `VERIFIED SECURE` (Brand Escrow/Payouts/Recovery) | Customer stored-value wallets, gift cards, and promo voucher engines are absent (`NOT APPLICABLE` — verified `payment.service.ts` hardcodes `discountAmount = 0`). Brand withdrawal/escrow balance double-spending is prevented via `Brand` `FOR UPDATE` row locks (`payout.service.ts:282`) and unified `loadBrandPosition` subtraction of reserved/paid payouts and recovery adjustments. |
| **B.09** | Payout Manipulation | `PARTIALLY PROTECTED` | Brand OTP + `loadBrandPosition` + `assertBrandPayoutSafe` + admin claim/transfer checks protect live transfers; however, `FAILED` payouts lock funds indefinitely (`CYCLE-B-B09-01`), `AdminFinanceService.releaseEscrowHold` (custom) lacks lock/recovery parity, and `releaseEligibleLedgerAllocations` omits `assertBrandPayoutSafe` at row creation (`CYCLE-B-B09-02`). |
| **B.10** | Commission & Platform Fee Manipulation | `PARTIALLY PROTECTED` | Admin RBAC (`PAYOUTS_PROCESS`), audit logs, and immutable `SettlementSnapshot` protect historical orders; however, rule create/update lacks numeric rate/fee bounds and `CommissionService.applyBreakdown` can produce negative net amounts (`CYCLE-B-B02-03`). |
| **B.11** | Financial Rounding & Precision Exploitation | `PARTIALLY PROTECTED` | Core ledger, FX, and settlement services use `Prisma.Decimal` + `ROUND_HALF_UP`; however, `PaymentService`, `AdminPayoutsService`, and `CustomOrdersPaymentsService` use JS `Number()` float comparisons (`CYCLE-B-B02-02`). |
| **B.12** | Bank Account Substitution | `VERIFIED SECURE` | Enforced via `UserType.BRAND`, `EmailVerifiedGuard`, mandatory `CRITICAL_CHANGE` adaptive approval, `Brand` `FOR UPDATE`, Paystack NUBAN resolve, encrypted storage + `StorePayoutBankClaim` uniqueness, recipient retirement, and transfer-time recipient code matching. |
| **B.13** | Transaction Reference Reuse | `VERIFIED SECURE` | Enforced by DB `@unique` constraints on `PaymentAttempt.reference`, `PaymentAttempt.providerTransactionId`, `PaymentEvent.providerEventKey`, `PayoutEvent.providerEventKey`, `CustomOrder.checkoutIntentId`, `StandardOrderRefund.requestKey`, `LedgerTransaction.idempotencyKey`, and `BrandBalanceAdjustment.sourceKey`. |
| **B.14** | Currency Mismatch | `VERIFIED SECURE` | NGN-only charge and brand settlement currency enforced at checkout init, Paystack/webhook verification, refunds, and payouts; non-NGN earnings are segregated in `loadOtherCurrencyEarnings` and excluded from `loadBrandPosition`. |

---

## 9.5 Vulnerability Register

### `CYCLE-B-B01-01` — Order Fulfillment State Transitions Lack `paymentStatus === PAID` Enforcement
- **Severity**: High | **Classification**: Confirmed Vulnerability | **Subsystem**: Standard & Custom Orders (`B.01`)
- **Affected Files & Symbols**:
  - `src/custom-orders/custom-orders.service.ts:3713-3754` (`updateBrandProgressStage`)
  - `src/custom-orders/custom-orders.service.ts:3936-4032` (`updateLifecycleStatus`)
  - `src/order/order.service.ts:457-534` (`updateStatus`)
- **Description & Evidence**:
  - While `acceptBrandOrder` (`custom-orders.service.ts:3587`) explicitly rejects unpaid orders (`order.paymentStatus !== 'PAID'`), `updateBrandProgressStage` includes `CustomOrderStatus.DRAFT` and `CustomOrderStatus.PENDING_PAYMENT` in `preAcceptanceStatuses` (`3713-3717`) and transitions matching orders to `IN_PRODUCTION` or `READY_FOR_DISPATCH` without checking `order.paymentStatus`.
  - `updateLifecycleStatus` (`3936-4032`) then permits transitions across `READY_FOR_DISPATCH -> IN_TRANSIT -> DELIVERED_PENDING_BUYER_CONFIRMATION -> CLOSED` without checking `order.paymentStatus === PaymentStatus.PAID`.
  - Similarly, `OrderService.updateStatus` (`order.service.ts:457-534`) enforces `validTransitions` (`491-494`) and triggers `releaseShipmentPortion` on `SHIPPED` (`517-522`) without verifying `order.paymentStatus === PaymentStatus.PAID` (relying solely on `StandardOrderEscrowService` ignoring missing/refunded holds).
- **Exploit / Failure Scenario**: Any pre-refactor/legacy `DRAFT` or `PENDING_PAYMENT` custom order—or any `Order` whose `paymentStatus` became `REFUNDED` (or `PENDING`/`FAILED` via admin/seed/recovery paths) while `status` remained non-cancelled—can be advanced to dispatch/delivery/closed by a brand account.
- **Recommended Remediation**: Require `order.paymentStatus === PaymentStatus.PAID` inside the transaction guards of `updateBrandProgressStage`, `updateLifecycleStatus`, and `OrderService.updateStatus`, and remove `DRAFT`/`PENDING_PAYMENT` from `preAcceptanceStatuses`.

### `CYCLE-B-B02-01` — Unexpired Active Unified Checkout Session Reused Before Re-Validating Cart & Request Payload
- **Severity**: High | **Classification**: Confirmed Vulnerability | **Subsystem**: Unified Checkout (`B.02`)
- **Affected Files & Symbols**:
  - `src/payment/payment.service.ts:522-576` (`initializeUnifiedCheckout`)
- **Description & Evidence**:
  - After failing to match `idempotencyKey` (`470-520`), `initializeUnifiedCheckout` queries `checkoutSession.findFirst` for any `PENDING_PAYMENT` or `PAYMENT_PROCESSING` session for the buyer (`522-536`). If its `PaymentAttempt` has not reached `expiresAt` (30 minutes for Paystack, 60 minutes for bank transfer), it returns that prior session (`565-574`) **before** `loadUnifiedStandardLineDrafts` / `loadUnifiedCustomLineDrafts` (`579-582`) or amount/shipping/gateway comparison runs.
- **Exploit / Failure Scenario**: A buyer who initializes checkout (e.g., via `BANK_TRANSFER` for 60 minutes or with a prior shipping state `Lagos`), then edits their bag, updates delivery address (`Port Harcourt` / higher shipping tier), or switches payment method/saved card and retries checkout with a fresh `idempotencyKey`, silently receives the stale `PaymentAttempt` reference/amount/shipping snapshot. While `finalizeUnifiedCheckoutAttempt` materializes only `checkoutSession.lines` (preventing free goods from uncharged cart additions), buyers can be charged/fulfilled for stale items, wrong shipping states, or locked out of retrying after modifying their cart for 30–60 minutes.
- **Recommended Remediation**: Supersede/expire the prior open `CheckoutSession` (releasing `InventoryReservation`) whenever the cart/custom-intent snapshot, shipping state, or payment method/gateway differs from the active session, instead of blindly returning the existing attempt.

### `CYCLE-B-B02-02` — IEEE-754 Float Tolerance (`< 0.01`) & Float Equality in Payment/Settlement Checks
- **Severity**: Medium | **Classification**: Confirmed Vulnerability | **Subsystem**: Payment Verification & Settlement (`B.02`, `B.11`)
- **Affected Files & Symbols**:
  - `src/payment/payment.service.ts:7304-7312` (`verifyPaystackAttempt`)
  - `src/payment/payment.service.ts:6387-6391` (`webhookAmountsMatch`)
  - `src/admin/payouts/admin-payouts.service.ts:1369` (`applyPayoutStatusSideEffects`)
  - `src/custom-orders/custom-orders-payments.service.ts:106-113, 462-469` (`verifyPayment`, `verifyPaymentByReference`)
- **Description & Evidence**:
  - `verifyPaystackAttempt` checks `Math.abs(this.roundMoney(amount) - this.roundMoney(Number(attempt.amount ?? 0))) >= 0.01`, and `webhookAmountsMatch` checks `< 0.01`. In IEEE-754 floating point, `100.10 - 100.09 === 0.009999999999990905 < 0.01`, allowing a 1-kobo shortfall to pass both checks (contrasting `SubscriptionsService:1380` and `AdminPayoutsService.assertTransferMatches:1466-1492`, which correctly convert to integer minor units).
- **Recommended Remediation**: Standardize all payment, webhook, payout, and refund amount comparisons on exact minor-unit integers (`Math.round(Number(...) * 100)` or `Prisma.Decimal.times(100)`).

### `CYCLE-B-B02-03` — Unbounded Commission Rule Configuration & Unclamped `minFeeAmount`
- **Severity**: Low/Medium | **Classification**: Confirmed Vulnerability | **Subsystem**: Commission & Admin Finance (`B.02`, `B.10`)
- **Affected Files & Symbols**:
  - `src/finance/commission.service.ts:221-242` (`applyBreakdown`)
  - `src/admin/finance/admin-finance.service.ts:459-565` (`createCommissionRule`, `updateCommissionRule`)
- **Description & Evidence**:
  - `createCommissionRule` / `updateCommissionRule` persist `ratePercent`, `minFeeAmount`, and `maxFeeAmount` without validating `0 <= ratePercent <= 100` or `minFeeAmount <= maxFeeAmount`.
  - In `CommissionService.applyBreakdown`, `if (resolved.minFeeAmount !== null) commissionAmount = Math.max(commissionAmount, resolved.minFeeAmount)` does not clamp `commissionAmount <= amount`, so if `minFeeAmount > grossAmount`, `netAmount` becomes negative and fails `SettlementCalculatorService.assertInvariants` (`value < 0`), halting checkout finalization/escrow creation for low-value orders.
- **Recommended Remediation**: Enforce DTO/service bounds (`0 <= ratePercent <= 100`, non-negative fees, `minFeeAmount <= maxFeeAmount`) and cap `commissionAmount = Math.min(commissionAmount, amount)` before computing `netAmount`.

### `CYCLE-B-B03-01` — `initBankTransfer` Callable in Live Mode Returning Static Mock Virtual Account
- **Severity**: Medium | **Classification**: Confirmed Vulnerability | **Subsystem**: Payment Initialization (`B.03`)
- **Affected Files & Symbols**:
  - `src/payment/payment.service.ts:3543-3611` (`initBankTransfer`, `buildVirtualAccountResult`)
- **Description & Evidence**:
  - Unlike `initPaystack` (`2975`, throws in mock mode) and `initFlutterwave` (`3406`, throws in live mode), `initBankTransfer` performs no mode check and executes in `live` mode, generating static placeholder virtual account instructions (`Providus Bank`, `4012568897`, expiry 60 minutes) and reserving inventory. Because live verification ignores client `statusHint` and no provider integration listens to `4012568897`, sessions remain stuck `PENDING` until 60-minute expiry.
- **Exploit / Failure Scenario**: Any authenticated user can repeatedly initialize unified checkout with `paymentMethod: BANK_TRANSFER` in live mode to lock inventory for 60 minutes per session against dummy account details or trigger broken live payment flows.
- **Recommended Remediation**: Reject `PaymentMethod.BANK_TRANSFER` in `live` mode inside `initializeGateway` / `initBankTransfer` until a real dynamic virtual-account provider flow is implemented.

### `CYCLE-B-B03-02` — `PAYMENTS_MODE=mock` Startup Guard Applies Only When `NODE_ENV=production`
- **Severity**: Medium | **Classification**: Confirmed Vulnerability | **Subsystem**: Payment Verification (`B.03`)
- **Affected Files & Symbols**:
  - `src/payment/payment.service.ts:5800-5835` (`resolveVerificationStatus`)
  - `src/payment/payment.service.ts:5882-5888` (`isMockMode`)
- **Description & Evidence**:
  - In mock mode, `resolveVerificationStatus` accepts client `dto.statusHint` (`5823-5834`) to transition `PaymentAttempt` to `PAID`. Startup fail-closed rejection checks `NODE_ENV === 'production'`; staging/UAT/SIT deployments accidentally booted with `PAYMENTS_MODE=mock` remain vulnerable to fake client confirmation via `statusHint=PAID`.
- **Recommended Remediation**: Require an explicit multi-flag or non-SIT allowlist check (or enforce live Paystack test keys `sk_test_` in staging/SIT per `initPaystack:2977`) and restrict `statusHint`-based confirmation strictly to local/automated test environments (`NODE_ENV=test` / explicit test-only flag).

### `CYCLE-B-B04-01` — Paystack Chargeback / Dispute Webhooks (`charge.dispute.*`) Are Unhandled
- **Severity**: High | **Classification**: Confirmed Vulnerability | **Subsystem**: Webhook Handling & Chargebacks (`B.04`)
- **Affected Files & Symbols**:
  - `src/payment/payment.service.ts:2539-2560, 2775-2782` (`recordWebhookReceipt`, `processWebhookPayload`)
  - `src/payment/payment.service.ts:6269-6302` (`extractWebhookReference`, `resolveWebhookStatus`)
- **Description & Evidence**:
  - Paystack sends `charge.dispute.create`, `charge.dispute.remind`, and `charge.dispute.resolve` to `POST /webhooks/paystack`, containing transaction details under `payload.data.transaction.reference`.
  - In `PaymentService.recordWebhookReceipt`, `queueRefunds`/`standardRefunds` return `false` (`2544-2548`), `extractWebhookReference` reads only `payload.data.reference` (`6274`) causing `MALFORMED_PAYLOAD` (`missing reference`), and `resolveWebhookStatus` (`6292-6302`) maps dispute statuses to `null`. Neither `EscrowHold.status = FROZEN` nor `BrandBalanceAdjustmentType.CHARGEBACK` is triggered automatically via webhook.
- **Exploit / Failure Scenario**: A buyer initiates a bank chargeback with Paystack; Paystack dispatches `charge.dispute.create`, which ARU discards or ignores. Unless an admin manually freezes escrow or creates a debt adjustment, pending escrow releases and brand payouts proceed uninhibited, causing direct platform loss.
- **Recommended Remediation**: Parse `charge.dispute.*` payloads (`data.transaction.reference`) after signature/IP verification, automatically freeze associated unreleased `EscrowHold`/`CustomOrderLedgerAllocation` rows, create a idempotent `BrandBalanceAdjustment` (`CHARGEBACK`) or dispute operational alert when dispute is created/lost, and release/reverse if resolved in merchant favor.

### `CYCLE-B-B07-01` — `StandardOrderRefundsService` Lacks Cross-Engine Capture Ceiling Validation
- **Severity**: Medium | **Classification**: Confirmed Vulnerability | **Subsystem**: Standard Order Refunds (`B.07`)
- **Affected Files & Symbols**:
  - `src/finance/standard-order-refunds.service.ts:114-166, 909-911` (`requestInTransaction`, `target`)
- **Description & Evidence**:
  - Unlike `CustomOrderQueueService` (`custom-order-queue.service.ts:1072-1077`), which verifies `reserved._sum.amount + captureKobo <= attempt.amount`, `StandardOrderRefundsService.requestInTransaction` checks only `standardOrderRefund.findUnique({ where: { orderId } })` and submits `order.totalAmount`/`order.currency` (`target` at `909-911`). On mixed unified-checkout captures (multiple `Order` + `CustomOrder` lines sharing one `PaymentAttempt`), no single guard checks total reserved `StandardOrderRefund + CustomOrderQueueRefund <= PaymentAttempt.amount` before hitting the provider.
- **Recommended Remediation**: Enforce a unified capture-level sum guard (`SUM(StandardOrderRefund) + SUM(CustomOrderQueueRefund) <= PaymentAttempt.amount`) under the `PaymentAttempt` `FOR UPDATE` lock before creating a `StandardOrderRefund`.

### `CYCLE-B-B09-01` — Failed Paystack Payouts Permanently Lock Reserved Brand Funds Until Manual Rejection
- **Severity**: Medium | **Classification**: Confirmed Vulnerability | **Subsystem**: Admin Payout Lifecycle (`B.09`)
- **Affected Files & Symbols**:
  - `src/admin/payouts/admin-payouts.service.ts:1405-1428` (`applyPayoutStatusSideEffects`)
  - `src/finance/brand-position-query.ts:9-16` (`RESERVED_PAYOUT_STATUSES`)
- **Description & Evidence**:
  - `RESERVED_PAYOUT_STATUSES` keeps `PayoutStatus.FAILED` deducted from withdrawable `loadBrandPosition` (`reserved` balance), yet `applyPayoutStatusSideEffects` unlocks `customOrderLedgerAllocation.payoutId` and `payoutLedgerSourceAllocation.payoutId` only on `PayoutStatus.REJECTED` (`1405-1428`). While intentional while awaiting retry, no automated SLA/workflow moves stale non-retriable `FAILED` payouts to `REJECTED` or notifies/unblocks source reservations, stranding brand earnings indefinitely unless manually rejected by an operator.
- **Recommended Remediation**: Clarify and automate failed-payout lifecycle handling (e.g., auto-transition permanently failed bank/recipient errors to `REJECTED` after retry exhaustion or provide self-service cancellation of `FAILED` payouts for brands when no provider transfer is live).

### `CYCLE-B-B09-02` — Custom Escrow Manual Release & Batch Allocation Release Parity Gaps
- **Severity**: Medium | **Classification**: Confirmed Vulnerability | **Subsystem**: Admin Finance & Custom Payout Releases (`B.09`)
- **Affected Files & Symbols**:
  - `src/admin/finance/admin-finance.service.ts:1742-1795` (`releaseEscrowHold` `CUSTOM_ORDER` branch)
  - `src/custom-order-admin/custom-order-admin.service.ts:1996-2057` (`releaseEligibleLedgerAllocations`)
- **Description & Evidence**:
  - `AdminFinanceService.releaseEscrowHold` (`1742-1795`) for `CUSTOM_ORDER` checks `allocation.status === HELD` outside the transaction without `FOR UPDATE` locking, updates the allocation without an atomic `WHERE status = 'HELD'` guard, does not check for active custom order disputes or `REFUND_IN_PROGRESS`/cancelled status, and omits `brandBalance.reconcileRecoveries` (unlike `StandardOrderEscrowService`).
  - `CustomOrderAdminService.releaseEligibleLedgerAllocations` (`2018-2029`) creates `PENDING_APPROVAL` `Payout` rows without checking `assertBrandPayoutSafe` upfront (deferring sanction rejection until `AdminPayoutsService.initiateTransfer`).
- **Recommended Remediation**: Lock the `CustomOrder` / `CustomOrderLedgerAllocation` row `FOR UPDATE`, verify order status and absence of active disputes/refunds, call `brandBalance.lockBrand` + `reconcileRecoveries` in `AdminFinanceService.releaseEscrowHold`, and check `assertBrandPayoutSafe` before creating batch payout rows in `releaseEligibleLedgerAllocations`.

---

## 9.6 Financial Invariants Register

| Invariant ID | Expected Invariant | Enforced By | Verification Status |
| :--- | :--- | :--- | :--- |
| **INV-01** | Every `Order` and `CustomOrder` originates strictly from a `PAID` capture | `PaymentService.finalizeUnifiedCheckoutAttempt`, `CustomOrdersPaymentsService`, DB unique `checkoutIntentId` | **PASS** (creation); **FAIL** on subsequent fulfillment transitions (`CYCLE-B-B01-01`) |
| **INV-02** | Server-side totals, shipping, FX, and proration cannot be lowered by client input | `PaymentService.initializeUnifiedCheckout`, `CustomOrderPricingService`, `FxRateService`, `SubscriptionsService` | **PASS** for calculation; **GAP** on stale session reuse (`CYCLE-B-B02-01`) & 1-kobo float tolerance (`CYCLE-B-B02-02`) |
| **INV-03** | Double-entry ledger balance (`SUM(DEBIT) === SUM(CREDIT)` per currency) | `LedgerService.postTransaction` (`ledger.service.ts:109-111`) | **PASS** (`ledger.service.spec.ts` passing) |
| **INV-04** | Total payout + reserved payouts never exceed released settled earnings minus brand debt | `loadBrandPosition` (`brand-position-query.ts`), `PayoutService.writePayoutRow` (`Brand` `FOR UPDATE`), `AdminPayoutsService.assertTransferFunds` | **PASS** for payouts (`CYCLE-B-B09-02` affects admin custom release parity) |
| **INV-05** | Provider webhooks and verify responses match capture reference, currency, and exact minor-unit amount | `PaymentService`, `AdminPayoutsService.assertTransferMatches`, `RefundProviderClient.verifyCapture` | **PARTIAL** (Paystack transfer & refunds use exact `Decimal`/integer; checkout verify/webhook uses `< 0.01` float tolerance; chargebacks unhandled) |
| **INV-06** | Payout recipient bank account cannot be silently swapped mid-flight or duplicated across brands | `StorePaymentAccountSynchronizer` (`CRITICAL_CHANGE` approval + `StorePayoutBankClaim`), `AdminPayoutsService.initiateTransfer:556-564` | **PASS** |
| **INV-07** | Cumulative refunds never exceed original captured payment amount | `CustomOrderQueueService:1076,1230` | **PARTIAL** (`StandardOrderRefundsService` lacks unified capture ceiling `CYCLE-B-B07-01`) |

---

## 9.7 Existing Test Coverage & Verification Assessment

### Commands Executed in `bthreadly-security-cycle-b`
1. `npx jest src/payment/currency-policy.spec.ts --no-cache` -> **PASSED** (1 suite, 3/3 tests, `49.809 s`).
2. `npx jest src/payment/ src/finance/ src/payout/ src/admin/payouts/ src/admin/finance/ src/subscriptions/ src/order/ src/custom-orders/payments src/custom-orders/custom-orders-payments.service.spec.ts src/custom-orders/custom-order-refund.service.spec.ts src/custom-orders/queue/ --runInBand`:
   - **Test Suites**: `3 failed, 1 skipped, 48 passed, 51 of 52 total`
   - **Tests**: `1 failed, 6 skipped, 395 passed, 402 total`
   - **Elapsed Time**: `282.482 s`
   - **Passed Highlights**: `payment.service.spec.ts`, `payment.controller.spec.ts`, `custom-orders-payments.service.spec.ts`, `custom-order-refund.service.spec.ts`, `custom-order-queue.service.spec.ts`, `custom-order-queue-refunds.service.spec.ts`, `custom-order-queue.authorization.spec.ts`, `queue-refund-settlement.spec.ts`, `partial-refund-allocation.spec.ts`, `standard-order-escrow.service.spec.ts`, `ledger.service.spec.ts`, `refund-provider.client.spec.ts`, `payout.service.spec.ts`, `payout.controller.spec.ts`, `admin-payouts.service.spec.ts`, `payout-outcome-authority.spec.ts`, `admin-payouts-webhook.controller.spec.ts`, `subscriptions.service.spec.ts`, `settlement-calculator.service.spec.ts`, `settlement-policy.service.spec.ts`, `reconciliation.service.spec.ts`, `brand-financial-safety.spec.ts`, `fx-rate.service.spec.ts`, `currency-policy.spec.ts`.
   - **Observed Failures**:
     - `admin/finance/admin-finance.service.spec.ts` (`AdminFinanceService settlement policy management › includes settlement-state fields in finance overview`): `TypeError: this.prisma.customOrderLedgerAllocation.aggregate is not a function` at `admin/finance/admin-finance.service.ts:201:47` (mock object in spec missing `.aggregate`).
     - `order/order.service.spec.ts` & `order/order.controller.spec.ts`: failed to compile with `TS2353: Object literal may only specify known properties, and 'sourceSection' does not exist in type 'OrderItemOmit<DefaultArgs>'` (`src/order/order.service.ts:245,275`).

### Assessment of Coverage Gaps
- Strong unit test coverage exists for Paystack webhook signatures/IP allowlist, unified checkout initialization/finalization idempotency, subscription quotes/compensations, payout OTP/locking/transfer authority, and custom-order queue refund allocation.
- **Missing automated test coverage**:
  - `updateBrandProgressStage` / `updateLifecycleStatus` / `OrderService.updateStatus` rejecting unpaid/refunded orders (`CYCLE-B-B01-01`).
  - Cart modification or address change while an unexpired `CheckoutSession` is open (`CYCLE-B-B02-01`).
  - Sub-cent / 1-kobo float-tolerance edge cases (`100.10` vs `100.09`, `CYCLE-B-B02-02`).
  - `charge.dispute.*` webhook handling (`CYCLE-B-B04-01`).
  - Blocking `BANK_TRANSFER` mock fallback in live mode (`CYCLE-B-B03-01`).

---

## 9.8 Additional Discoveries

- **`CYCLE-B-DISC-01` — Stale Prisma Client Generation / Test Hygiene Failures (Medium)**: On `origin/SIT` (`5fbbcf0bb`), `prisma/schema.prisma:4986` defines `OrderItem.sourceSection`, and `src/order/order.service.ts:245,275` omits it, yet the shared `node_modules/.prisma/client` lacked `sourceSection` (`TS2353`), failing both `order.service.spec.ts` and `order.controller.spec.ts`. Additionally, `admin-finance.service.spec.ts` has a broken Prisma mock (`customOrderLedgerAllocation.aggregate`), and `OrderService.deleteProduct` vs `cancelOverdueOrderByAdmin` cleanup patterns highlight the need to run `prisma generate` cleanly in CI and keep service specs in sync with schema changes.
- **Dead / Dormant Discount & Multi-Gateway Surface**: `InitializeUnifiedCheckoutDto.promoCode` (`payment.types.ts:173`) is accepted in DTO validation and ignored (`discountAmount = 0`), while `CommissionService` fallback keys and Flutterwave/BankTransfer adapters remain wired into `PaymentService` / `AdminFinanceService`.

---

## 9.9 Phase 2 Remediation Handover Plan

Recommended execution sequence for Phase 2 (after approval):
1. **P0 (High — Order & Webhook Integrity)**:
   - Add `paymentStatus === PaymentStatus.PAID` assertions and remove `DRAFT`/`PENDING_PAYMENT` from `preAcceptanceStatuses` in `custom-orders.service.ts` (`3713-3754`, `3936-4032`) and `order.service.ts` (`457-534`) (`CYCLE-B-B01-01`).
   - Add request/cart digest validation or session supersession to `PaymentService.initializeUnifiedCheckout` (`522-576`) so cart/shipping/gateway edits invalidate stale unexpired `CheckoutSession` rows (`CYCLE-B-B02-01`).
   - Implement Paystack `charge.dispute.create`/`remind`/`resolve` webhook parsing (`data.transaction.reference`), automatic hold freeze, and `BrandBalanceAdjustment` (`CHARGEBACK`) recording (`CYCLE-B-B04-01`).
2. **P1 (Medium — Arithmetic, Refunds, Live-Mode Guards, & Admin Releases)**:
   - Replace `< 0.01` / `>= 0.01` and `Number()` comparisons with integer kobo / `Prisma.Decimal` equality across `PaymentService`, `CustomOrdersPaymentsService`, and `AdminPayoutsService` (`CYCLE-B-B02-02`).
   - Block `PaymentMethod.BANK_TRANSFER` in live mode until backed by dynamic virtual-account provider verification, and restrict `isMockMode()` bypass (`CYCLE-B-B03-01`, `CYCLE-B-B03-02`).
   - Add unified capture refund ceiling check to `StandardOrderRefundsService.requestInTransaction` (`CYCLE-B-B07-01`).
   - Fix `AdminFinanceService.releaseEscrowHold` (`CUSTOM_ORDER`) locking/dispute/recovery parity and check `assertBrandPayoutSafe` in `releaseEligibleLedgerAllocations`; add clear `FAILED` payout resolution paths (`CYCLE-B-B09-01`, `CYCLE-B-B09-02`).
3. **P2 (Low/Medium & Test Hygiene)**:
   - Add commission rule bounds validation (`0..100`, `min <= max`) and `commissionAmount <= grossAmount` clamping (`CYCLE-B-B02-03`).
   - Fix `admin-finance.service.spec.ts` mock, run `prisma generate` on SIT build pipelines, and add regression specs + Playwright E2E coverage for all Phase 2 fixes (`CYCLE-B-DISC-01`).

---

## 9.10 Remaining Risks, Assumptions & Blockers

- **Environment Assumption**: Audit assumes production runtime sets `NODE_ENV=production`, `PAYMENTS_MODE=live`, valid `PAYSTACK_WEBHOOK_IP_ALLOWLIST` (or Paystack default IPs with `TRUST_PROXY` matching infrastructure hops), and strong `STORE_PAYMENT_ACCOUNT_ENCRYPTION_KEY`.
- **Execution Blocker (Frontend/Mobile Tests)**: Vitest/RN tests in `fthreadly-security-cycle-b` and `threadly-mobile-security-cycle-b` were not executed because isolated frontend/mobile worktrees lack `node_modules`; behavior verification for web/mobile relied on direct source inspection.
- **Prisma Client Generation Blocker**: Because modifying `node_modules` via `prisma generate` would mutate shared dependencies in the primary `bthreadly` workspace, generated client sync for `OrderService` (`TS2353`) must be run cleanly in Phase 2 / CI.

---

## 9.11 Final Audit Verdict

**CONDITIONAL PASS / REMEDIATION REQUIRED BEFORE PRODUCTION SIGN-OFF ON DISCOVERED GAPS.**

ARU's core payment capture, ledger accounting, OTP-protected brand payouts, adaptive bank-account protection, and custom-order queue refund mechanics demonstrate strong engineering rigor. However, Phase 2 remediation is required to close **3 High-severity gaps** (`CYCLE-B-B01-01` unpaid/refunded order fulfillment transitions, `CYCLE-B-B02-01` stale `activeSession` reuse before cart/address checks, and `CYCLE-B-B04-01` missing chargeback webhook handling) and **6 Medium-severity gaps** (`B02-02` float kobo tolerance, `B03-01` live mock bank transfer, `B03-02` non-prod mock flag exposure, `B07-01` cross-engine refund capture cap, `B09-01` stranded failed payouts, `B09-02` custom escrow release locking/safety parity) before full production financial sign-off.

---

## 10. Phase 2 Remediation, Architecture Alignment & Final Verification Status

All 10 financial security findings and 1 test/build hygiene discovery from Phase 1 have been remediated across the isolated Cycle B worktrees (`security/cycle-b-payment-financial-security`).

| Finding ID | Severity | Status | Key Implementation Summary |
| :--- | :--- | :--- | :--- |
| `CYCLE-B-B01-01` | High | `REMEDIATED` | Enforced `PaymentStatus.PAID` + `FOR UPDATE` guards across `CustomOrdersService`, `CustomOrderOpsCronService`, `OrderService`, and `StoreService`; removed `DRAFT`/`PENDING_PAYMENT` from `preAcceptanceStatuses`. |
| `CYCLE-B-B02-01` | High | `REMEDIATED` | `PaymentService.initializeUnifiedCheckout` now validates `computeUnifiedCheckoutSnapshot` and supersedes mismatched `activeSession` rows (releasing holds + flagging late captures); `CheckoutPage.tsx` rotates `idempotencyKey` and clears `cardValidationSession` on cart/shipping/method edits and `409 Conflict`. |
| `CYCLE-B-B04-01` | High | `REMEDIATED` | Implemented Paystack `charge.dispute.*` webhook routing, escrow hold freezing (`EscrowHoldStatus.FROZEN` + dispute markers on `PaymentAttempt`), merchant-won unfreeze, bounded merchant-lost `CHARGEBACK` adjustments + `REVERSAL` ledger entries, out-of-order terminal event protection, and custom-order release blocks. |
| `CYCLE-B-B02-02` | Medium | `REMEDIATED` | Introduced `src/common/utils/money.util.ts` exact minor-unit conversion/comparison and eliminated `< 0.01` / float `!==` tolerance in `PaymentService`, `CustomOrdersPaymentsService`, and `AdminPayoutsService`. |
| `CYCLE-B-B02-03` | Low/Med | `REMEDIATED` | Enforced `0..100` rate, non-negative fee, `min <= max`, ISO date window, currency code bounds, partial-update validation, and negative brand earnings guard in `AdminFinanceService` & `CommissionService`. |
| `CYCLE-B-B03-01` | Medium | `REMEDIATED` | Rejected `PaymentMethod.BANK_TRANSFER` in live mode inside `initBankTransfer` and `initializeGateway`. |
| `CYCLE-B-B03-02` | Medium | `REMEDIATED` | Hardened `onModuleInit`, `allowPaymentSimulation`, and `resolveVerificationStatus` so mock/simulation and client `statusHint` fail closed outside `development`/`test` and whenever `sk_live_` credentials exist. |
| `CYCLE-B-B07-01` | Medium | `REMEDIATED` | Enforced shared capture refund ceiling (`StandardOrderRefund + CustomOrderQueueRefund + lostChargebacks <= PaymentAttempt.amount`) under `PaymentAttempt` `FOR UPDATE` across `StandardOrderRefundsService` and `CustomOrderQueueService`. |
| `CYCLE-B-B09-01` | Medium | `REMEDIATED` | Added non-retriable provider failure auto-rejection (`ABANDONED`/`REJECTED`/`BLOCKED`), `reconcileStaleFailedPayouts`, and brand `POST brands/:brandId/payouts/:payoutId/cancel-failed` using shared `releasePayoutSourceReservations`, while protecting active leases and ambiguous/outstanding transfers. |
| `CYCLE-B-B09-02` | Medium | `REMEDIATED` | Added `FOR UPDATE` locks, cancelled/refund/dispute/Paystack-dispute checks, atomic `HELD` update guard, and `brandBalance.lockBrand` + `reconcileRecoveries` to `AdminFinanceService.releaseEscrowHold`; enforced `assertBrandPayoutSafe` + dispute filtering in `CustomOrderAdminService.releaseEligibleLedgerAllocations`. |
| `CYCLE-B-DISC-01` | Hygiene | `REMEDIATED` | Wired `node_modules` worktree junctions (Prisma client aligned cleanly with `OrderItem.sourceSection`) and fixed stale mocks in `admin-finance.service.spec.ts` and `order.controller.spec.ts`. |

### Phase 2 Automated Verification Summary
- **Backend Typecheck**: `npx tsc --noEmit` -> **PASSED (0 errors)**.
- **Backend Focused Jest Runs (`--maxWorkers=3`)**: All touched and related payment, escrow, ledger, commission, refund, payout, order, store, custom-order, cron, subscription, and admin finance test suites passed with zero failures (`money.util.spec.ts`, `commission.service.spec.ts`, `payment.service.spec.ts`, `payment.controller.spec.ts`, `custom-orders-payments.service.spec.ts`, `admin-finance.service.spec.ts`, `custom-order-queue.service.spec.ts`, `custom-order-refund.service.spec.ts`, `capture-refund-ceiling.spec.ts`, `admin-payouts.service.spec.ts`, `payout-outcome-authority.spec.ts`, `payout.service.spec.ts`, `payout.controller.spec.ts`, `admin-payouts-webhook.controller.spec.ts`, `custom-order-admin.service.spec.ts`, `order.service.spec.ts`, `order.controller.spec.ts`, `standard-order-escrow.service.spec.ts`, `brand-financial-safety.spec.ts`, `ledger.service.spec.ts`, `store.service.spec.ts`, `custom-order-ops.cron.service.spec.ts`, `subscriptions.service.spec.ts`, `reconciliation.service.spec.ts`, `settlement-calculator.service.spec.ts`, `settlement-policy.service.spec.ts`, `settlement-snapshot.service.spec.ts`, `custom-order-finance-sync.service.spec.ts`).
- **Frontend Typecheck**: `npx tsc -b` (`fthreadly-security-cycle-b`) -> **PASSED (0 errors)**.
- **Frontend Playwright Headless E2E (`--workers=1`)**: `tests/e2e/checkout-session-reset.spec.ts` (headless Chromium) -> **PASSED (1/1 test, `23.2s`)** verifying `idempotencyKey` rotation after HTTP `409 Conflict` and after shipping address changes (`Lagos` -> `FCT`), zero page errors, and zero horizontal overflow.
- **Frontend Vitest Unit Runner Limitation**: `npx vitest` inside `fthreadly-security-cycle-b` fails at `src/setupTests.ts:5:1` (`Error: Vitest failed to find the current suite`) because `fthreadly-security-cycle-b/node_modules` is a read-only NTFS directory junction to `fthreadly/node_modules` (causing Vitest 4 SSR module identity split). TypeScript compilation (`tsc -b`) and headless Playwright E2E executed cleanly against the isolated worktree without modifying `fthreadly`.
- **Mobile Checks (`threadly-mobile-security-cycle-b`)**:
  - `npm exec tsc -- --noEmit` -> **PASSED (0 errors)**.
  - `npm run audit:design-system` -> **PASSED (`0/0` findings)**.
  - `node scripts/test-mobile-checkout-contract.js`, `node scripts/test-display-currency.cjs`, and `node --test scripts/test-subscription-quotes.cjs` (`6/6`) -> **PASSED**.
  - Pre-existing baseline drift noted (untouched `threadly-mobile` baseline `3486b8a` vs `fthreadly` baseline `722db0b`): `test-refund-presentation-contract.js` and `test-custom-order-queue-contract.js` fail on pre-existing `'ARU'` vs `'WIEZ'` wording drift outside Cycle B scope.
