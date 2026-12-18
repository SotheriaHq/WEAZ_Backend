# PAY-P01-IMP — Paystack account migration preparation

## 1. Executive summary

ARU has one deployed environment, SIT. The owner identified the personal Paystack account as the previous account and the business account as the intended target. Deployment run [46810828056](https://github.com/SotheriaHq/WEAZ_Backend/actions/runs/46810828056) recorded backend revision `77a6e6f`. The implementation starts at that revision and uses the audit from `25733e6`. Changes are backend-only. Central collection, brand subaccounts and controlled payouts continue to use the existing architecture.

The 2 December closeout incorporated backend SIT at `ee4ba5f` and retained `f0915b3` in branch history. The earlier SSH timeout was resolved. See section 9 for the read-only SIT snapshot and release gates.

## 2. Finding resolution matrix

Status distinguishes branch behavior from provider and deployed acceptance. Paths below are relative to the backend. Section 8 lists every changed file.

| Finding | Status | Implementation and test evidence | Remaining limitation |
|---|---|---|---|
| F001 Credential policy | Fixed locally | `common/utils/paystack-secret.ts` under src and checkout, store, billing, payout and refund callers use the same test-key validation. Policy suite covers aliases, denied deployments and distinct merchant credentials. | Verify secret-store configuration on every deployed process. |
| F002 Financial provenance | Partial | Prisma, payment service, billing capture and refund services retain the originating merchant and mode. Historical verification still works while writes are paused. Migration suite tests wrong-account and unknown references. | Old provenance needs dashboard evidence. |
| F003 Scoped resources | Partial | Scoped destination, transfer and refund uniqueness, archived destination mappings, scoped webhook keys and renewal eligibility. PostgreSQL rehearsal exercises cross-merchant reuse, duplicate rejection and legacy refund attribution. Store suite tests a lost subaccount response. | Populate the restricted inventory, reconcile pending jobs, rehearse recreation in the business sandbox and compare both dashboards. No dedicated ARU Paystack customer-code mapping was identified. Reconcile dashboard customer codes separately and never infer ownership from email. |
| F004 Authenticated ingress | Partial | Both payment and payout paths use raw-body HMAC, verified signing identity, timestamp checking and account-specific routing. Policy, webhook and migration tests cover tampering, key mismatch, stale signatures, old credentials and wrong-account queued events. | Receive signed payment and transfer events through actual SIT ingress for both accounts. |
| F005 Execution controls | Fixed locally | Independent write gates cover checkout, saved charges, renewals, destinations, transfers, finalization and refunds, including provider calls made by workers. Read-only historical verification remains available. Payout, billing, refund and migration suites passed. | Verify controls and outstanding OTP operations using the deployed worker configuration. |
| F006 Synthetic destinations | Fixed locally | Store and payout services require an approved sandbox for test-bank resolution and reject synthetic payout destinations at admission and execution. Migration suite covers live key, unknown environment, expiry and leased worker. | SIT inventory returned zero synthetic destinations. Repeat before migration. |
| F007 Identity | Deferred | Authenticated identification events exit before payment processing. The migration suite exercises this case. | BVN eligibility for ARU's marketplace remains unconfirmed. The previous sandbox HTTP 400 establishes neither eligibility nor ineligibility. Phase 2 requires separate authorization. |

## 3. Configuration inventory

| Setting | Values, defaults and deployment use |
|---|---|
| PAYSTACK_DEPLOYMENT | Required for provider use. local, development, test or sit. Unknown/missing denies. Set sit on SIT regardless of NODE_ENV. |
| PAYSTACK_MERCHANT_ID, PAYSTACK_SECRET_KEY | Required stable identifier (1–80 letters, digits or hyphens) and sandbox secret with sk_test_ prefix and at least 32 alphanumerics. Bind the identifier to verified dashboard evidence. No default credential. |
| PAYSTACK_SECRET, PAYSTACK_SECRET_API, PAYSTACK_TEST_SECRET_API | Deprecated compatibility aliases. Identical configured values are tolerated. Conflicting credentials fail closed. |
| PAYSTACK_HISTORICAL_MERCHANT_ID, PAYSTACK_HISTORICAL_SECRET_KEY | Optional until prior-account operations exist. Use distinct confirmed identity and sandbox key. An unknown origin cannot fall back to the active secret. |
| PAYSTACK_WEBHOOK_KEY_ID, PAYSTACK_WEBHOOK_SECRET, PAYSTACK_HISTORICAL_WEBHOOK_KEY_ID, PAYSTACK_HISTORICAL_WEBHOOK_SECRET | Dashboard-issued whsec_ signing secret for each accepted sandbox merchant; the secret alone enables Paystack-Signature verification. The whk_ key ID is optional and, when set, pins verification to that key. No default. Keep old signing access for outstanding events; explicitly retire it after reconciliation. |
| PAYSTACK_LEGACY_WEBHOOK_UNTIL | Off when unset. An explicit future timestamp at most seven days away allows legacy API-secret HMAC. Use UTC. Never roll the deadline forward automatically. |
| PAYSTACK_EXECUTION_SUSPENDED | Safe by default. Only exact false allows individual gates to open. Set true during migration. |
| PAYSTACK_INITIALIZE_ENABLED, PAYSTACK_SAVED_CHARGE_ENABLED, PAYSTACK_RENEWAL_ENABLED, PAYSTACK_DESTINATION_ENABLED, PAYSTACK_PAYOUT_TRANSFERS_ENABLED, PAYSTACK_PAYOUT_FINALIZE_ENABLED, PAYSTACK_REFUND_ENABLED | Default off, each requires exact true and an open global gate. Preserve pending records and separate status reads from new submissions. |
| PAYSTACK_DESTINATION_MIGRATION_ENABLED | Exact true additionally permits replacing a verified previous-account mapping. Default off. |
| STORE_PAYMENT_ALLOW_TEST_ACCOUNT_IN_DEV, PAYSTACK_TEST_BANK_001_UNTIL | Require explicit opt-in plus unexpired date, approved sandbox and test key for synthetic bank 001. Leave off/blank in deployment. |
| PAYMENTS_MODE, ALLOW_PAYMENT_SIMULATION | Provider transport uses live (the historical setting name) with a validated test key on SIT. Explicit mock requires simulation opt-in. Keep simulation off on deployed SIT. NODE_ENV, APP_ENV and DEPLOY_ENV do not establish Paystack merchant ownership. |
| TRUST_PROXY, PAYSTACK_WEBHOOK_IP_ALLOWLIST, PAYSTACK_WEBHOOK_IP_ALLOWLIST_DISABLED | Trust only the actual forwarding infrastructure. Default provider IPs apply absent an override. A request cannot authorize itself with forwarded headers. Leave the disable flag off. |
| Existing operational settings | Retain encryption/identity keys STORE_PAYMENT_ACCOUNT_SECRET, STORE_PAYOUT_IDENTITY_SECRET and PAYMENT_SAVED_METHODS_SECRET. Keep callback and queue settings, official API origin, raw card entry off, existing card validation policy and dashboard OTP controls. PAYSTACK_PUBLIC_KEY is unnecessary for server-hosted checkout. See the audit configuration inventory for unchanged settings and inactive legacy rollout variables. |

Webhook signing uses Paystack's [documented signing mechanism](https://paystack.com/docs/v2/developer-tools/integration/webhooks). Incoming modern signatures cover the timestamp and original raw body and are accepted within five minutes. ARU derives merchant identity from the verified configured key. Modern authentication failures cannot downgrade to legacy verification.

## 4. Database migration report

Migration `20261202163000_paystack_origin` runs in a transaction. Nullable merchant/environment pairs preserve unknown history; existing rows receive no automatic account attribution. The refund registry adds an origin to its primary key. An attested first assignment on a payment attempt scopes its legacy refund identities in the same transaction. The database rejects changes to the bound refund owner. Scoped unique indexes protect proven records and partial indexes retain legacy destination/transfer uniqueness. A destination-history table retains previous codes when an authorized replacement succeeds. Saved authorizations require fresh consent under the business merchant. Existing paid periods and pending reservations must survive the change.

The read-only inventory works before and after migration. The post-schema manifest dry run compares approved dashboard evidence to stored rows; its output contains counts and line-level exceptions. It has no database writer. Missing evidence, conflicting references, duplicated manifest rows and unsupported resource types require investigation. Preserve restricted source evidence outside Git. Assignment requires a reviewed transaction with exact row and existing-value preconditions, followed by inventory comparison. No deployed backfill was performed.

## 5. Test results

Run from the backend root. The final focused run passed **60 tests across seven suites, zero failures**. Jest ran in a single process. The early default transformer exhausted its limited heap. An intermediate run also exposed five obsolete fixtures; corrected fixtures and the low-memory transformer passed. A simulated payout queue outage intentionally exercised the inline fallback.

```text
node node_modules/jest/bin/jest.js --config scripts/jest-paystack.config.cjs --runInBand --runTestsByPath src/common/utils/paystack-policy.spec.ts src/subscriptions/subscription-paystack.service.spec.ts src/admin/payouts/admin-payouts-webhook.controller.spec.ts src/finance/refund-provider.client.spec.ts src/store/store-payment-account-sync.spec.ts src/admin/payouts/admin-payouts.service.spec.ts src/payment/paystack-migration.spec.ts
node node_modules/typescript/bin/tsc -p .p01-types.json
node scripts/paystack-origin-rehearsal.cjs .p01-baseline.sql
```

The no-emit TypeScript check passed using a temporary project extending tsconfig.json, including touched TypeScript source and specs with incremental disabled. The PostgreSQL rehearsal passed against loopback using DDL generated from the pre-change Prisma schema and the historical refund triggers. A rolled-back scratch transaction checked unknown history, first attribution, registry immutability, recipient and refund collisions, repeated manifest assessment, and inventory stability. This is a fixture rehearsal, not a restoration of deployed SIT. No broad suite, provider credential switch, real money operation or deployed callback was exercised. Pending-OTP reconciliation and rollback against actual in-flight business remain outstanding.

## 6. Deployment and migration instructions

1. Require the reviewed combined revision. Apply the original late-capture recovery migration first, then the Paystack origin migration. Database triggers and generated application clients must move together. Keep old writers stopped. If either migration checksum or ordering differs on a target database, reconcile its history before deployment.
2. With read-only deployed access, run `psql -X -v ON_ERROR_STOP=1 -f docs/operations/paystack-reconciliation.sql` using an authorized connection profile. Record snapshot time, revision, scope, counts and currency totals in restricted storage. Match provider exports from both sandbox dashboards to attempts, captures, refunds, open subscriptions, authorizations, subaccounts, recipients, pending/OTP payouts, queued work and unmatched references. Record unknowns and preserve reservations. Never infer a merchant from a key prefix or account email.
3. Verify the personal and business dashboard identifiers and sandbox mode, permissions for historical status reads, distinct secrets and webhook signing keys. Verify callback https://weaz.me/bag/payment-return and canonical ingress https://api.weaz.me/webhooks/paystack against the actual SIT routes. Configure both dashboards, proxy trust, source-IP handling, clock synchronization and retry delivery. Store secrets in deployment configuration only.
4. Rehearse against a restricted database restore using compatible code. After schema application, run `node scripts/paystack-origin-dry-run.cjs <restricted-manifest.json>` with P01_READ_ONLY_DATABASE_URL, P01_PREVIOUS_MERCHANT_ID and P01_TARGET_MERCHANT_ID. Supply at most 1000 rows per batch with resource, id, reference, merchantId, environment and evidence. Repeat against the same snapshot and compare outputs. Preserve exceptions and resolve pending historical operations before authorizing their replacement.
5. Rehearse a sandbox destination replacement and interrupted response. Search for the original attempt and confirm unique ownership before retry. Reauthorize saved cards, preserve current subscription periods, and verify historical refunds, pending OTP transfers, webhook retry and duplicate delivery using both accounts. Require successful signed deliveries before retiring old signing access.
6. Only after separate approval, suspend new financial admission, quiesce old API and worker writers, preserve webhook retries, take and verify a restorable backup, and record queued/in-flight operations. Apply the reviewed migration, generate the matching Prisma client and deploy compatible API, cron and workers together. Keep every execution gate closed and initially retain the verified personal account. Apply separately reviewed proven mappings and compare before/after counts, amounts, subscriptions and reservations.
7. A future sandbox cutover requires separate sign-off. Retain historical credentials for read and reconciliation. Check old and new account events, refund status, transfer status, bank ownership and cross-account rejection before enabling any single sandbox operation. Remove temporary legacy signing acceptance when the overlap ends.
8. On failure, suspend new writes and preserve both account configurations, pending instructions and provider references. Reconcile every uncertain result on its originating merchant before retrying. Roll back application behavior only with a schema-compatible build. Never start the old refund writer against the new primary key. A credential change cannot undo an accepted provider transfer or refund. Restore a database backup only after accounting for all intervening provider events and obtaining recovery approval.

## 7. Outstanding dependencies

Dashboard identity, sandbox balance, historical read permissions, actual signed callback delivery for both merchants and destination recreation still require provider evidence. Section 6 gives the acceptance procedure. No dashboard keys, private exports or raw webhook bodies belong here.

## 8. Final implementation conclusion

See the dated closeout below for current engineering and release decisions. The original Phase 1 manifest follows.

### Backend file manifest

- `.env.example`
- `docs/audits/PAY-P01-IMP.md`
- `docs/operations/paystack-reconciliation.sql`
- `prisma/migrations/20261202163000_paystack_origin/migration.sql`
- `prisma/schema.prisma`
- `scripts/jest-paystack.config.cjs`
- `scripts/paystack-origin-dry-run.cjs`
- `scripts/paystack-origin-rehearsal.cjs`
- `src/admin/payouts/admin-payouts.service.spec.ts`
- `src/admin/payouts/admin-payouts.service.ts`
- `src/common/utils/paystack-policy.spec.ts`
- `src/common/utils/paystack-secret.ts`
- `src/common/utils/paystack-webhook.ts`
- `src/custom-order-ops/custom-order-ops.cron.service.ts`
- `src/custom-orders/queue/custom-order-queue-refunds.service.ts`
- `src/custom-orders/queue/queue-refund-query.ts`
- `src/finance/refund-lease-query.ts`
- `src/finance/refund-provider.client.spec.ts`
- `src/finance/refund-provider.client.ts`
- `src/finance/standard-order-refunds.service.ts`
- `src/payment/payment-runtime-health.service.ts`
- `src/payment/payment.service.ts`
- `src/payment/payment.types.ts`
- `src/payment/paystack-migration.spec.ts`
- `src/store/store-payment-account-sync.spec.ts`
- `src/store/store-payment-account-sync.ts`
- `src/store/store.service.ts`
- `src/subscriptions/subscription-checkout-command.ts`
- `src/subscriptions/subscription-paystack.service.ts`
- `src/subscriptions/subscription-renewal-query.ts`
- `src/subscriptions/subscriptions.service.ts`

## 9. Phase 1 engineering closeout, 2 December 2026

**Revisions.** Original implementation `f0915b3`, refund correction `acbf141`, combined backend baseline `10cdadd6aa64dfa2de3a112acf597d268dcfd71e`. This includes remote backend SIT `ee4ba5f009656c0f9e9f29ac8e4ba7bbaf439745`. The separate security checkout has uncommitted work based on `5fbbcf0`. Only its refund migration, writer, tests and financial dependencies were incorporated. The broader security release and its administrative endpoints remain under separate ownership. On later integration retain the combined versions of the writer, schema and refund admission code.

**Refund compatibility.** Migration `20261201160000_late_capture_recovery` establishes the historical registry and exactly-one-owner constraint. `20261202163000_paystack_origin` replaces the provider-wide unique index with a lookup index and enforces uniqueness in the shared registry on (provider, origin, provider refund ID). Existing records stay legacy until evidence-backed capture attribution moves them atomically. All three writers use that registry. The late-capture service reads the locked payment attempt for its merchant, reads or claims the typed composite key and carries the origin through submit, verify, poll and search. Financial leases, the shared capture limit and ledger idempotency continue to apply. Mock or unknown provider-traffic modes now fail before a Paystack refund API request. Historical traffic labelled `live` by the old application still requires an independently established test origin and test credential.

**SIT evidence.** A bounded SSH retry succeeded against the documented SIT host. The deployed checkout reported `ee4ba5f`. The reconciliation SQL completed against `wiez_sit` in read-only repeatable-read mode. No Paystack attempts, saved authorizations, standard/custom refunds, registry identities, subscription contracts/invoices/captures, payouts, unfinished syncs or recipient retirements were present. Stored bank destinations, recipient codes and synthetic banks each counted zero. A follow-up read at 18:48 UTC on 2 December found zero ledger accounts. Separate grouped reads found no escrow holds, custom allocations or brand balance adjustments, and zero unfinished migrations. Provider-only balances, orders, dashboard resources and pending OTPs cannot be inferred from an empty application database.

**Acceptance procedure.** An authorized operator must record both sandbox integration IDs and establish historical read permissions using an existing known provider reference or a specifically approved sandbox fixture. Match dashboard exports and balances to a fresh application snapshot. Use each dashboard to deliver a genuine signed event to SIT, confirm merchant routing and replay handling, then rehearse business-sandbox destination creation and interrupted-response recovery using authorized test data. Record masked evidence and final states. No credentials switched or real payment, refund, transfer or identity verification initiated.

**Verification.** The original 60-test record remains in section 5. This closeout ran 17 passing tests in the refund provider, late-capture recovery and shared-ceiling suites, plus 30 passing tests in the custom-order queue suite run alone. All used the existing Paystack Jest configuration with --runInBand. These counts overlap the earlier refund-provider suite. Prisma generation and focused no-emit TypeScript validation of the corrected writer, ceiling, provider client, queue and their imported dependencies passed. The rollback-only PostgreSQL rehearsal applied both actual migrations in order, exercised a standard-versus-late collision, allowed two merchants to own the same late refund ID, replayed the same owner and preserved legacy attribution checks. An initial generation attempt and a wider typecheck were stopped by the memory guard. The final focused runs passed.

| Decision | Status |
|---|---|
| Engineering completion | Complete for the reviewed combined refund implementation and Phase 1 corrections. |
| Code review readiness | Ready on the local implementation branch. |
| SIT deployment readiness | Conditional on release review, coordinated compatible API/worker binaries, restore rehearsal and verified runtime configuration. |
| SIT acceptance | Open pending two genuine signed sandbox deliveries and the provider reconciliation above. |
| Personal-to-business migration | Hold until historical reads, both provider inventories and business destination recreation pass. |
| Live payment activation | Out of scope. SIT only. Live credentials are rejected by this implementation. |


### Synthetic gate versus operator acceptance

The Backend Quality Gate runs the Paystack merchant-migration, webhook-signature, and webhook-policy suites under the repository's synthetic Jest configuration. The same fixture reference is verified with each stored merchant context using mocked transport; this is not evidence that the reference exists in either dashboard. The existing disposable PostgreSQL reconciliation fixture remains independent. A green gate does not approve a merchant cutover, enable payouts, or prove external callbacks.

Before an accepted sandbox cutover, an authorized operator must separately verify both dashboard merchant identities and test mode, capture evidence of an authentic sandbox delivery for each merchant as applicable, establish historical read and reconciliation permissions, and attest the deployed callback and signing configuration. Record only redacted outcomes and internal reference IDs permitted for the audit; keep secrets and raw payloads out of review artifacts. Keep rollout suspended until those checks and the existing acceptance criteria are satisfied.
