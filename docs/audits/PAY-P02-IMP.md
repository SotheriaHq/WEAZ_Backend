# PAY-P02-IMP — Brand identity verification
3 December 2026 · SIT preparation · implementation/pay-p02-brand-identity-verification

## A. Executive summary

The implementation adds personal identity evidence to ARU's brand application and preserves the existing documentary, administrative and physical or video decisions. Collection, provider execution and mandatory approval enforcement default to disabled. Development used synthetic fixtures. No real identity information was submitted, no merchant was switched and no deployment was performed.

The backend retains Phase 1 b1414f4 and Phase 2 audit 98c5671. Initial SIT revisions were backend ee4ba5f, web 21e7a21 and mobile 91d5e08. The final integration fetched backend 8fdfd63, web b04ad5d and mobile c3478b1. The newer backend SIT included the financial security implementation. The integration preserves the merchant-bound refund checks and adopts SIT's migration identity for its identical late-capture SQL. The owner subsequently authorized merging the implementation into local SIT.

## B. Finding resolution

|Finding|Status|Files and implementation|Validation and limits|
|---|---|---|---|
|F001|Partial|paystack-identity.ts and identity-reconciliation.ts provide a closed sandbox adapter and attributable-result handling.|Synthetic transport and reconciliation tests. Marketplace eligibility, fixture, name provenance and genuine terminal results await Paystack.|
|F002|Fixed locally|schema.prisma, identity-application.ts and identity-submission.ts bind an active nominated natural person, capacity, scoped customer, brand and current application.|PostgreSQL checked the composite foreign key, revision invalidation and unique current attempt.|
|F003|Partial|payment.service.ts, admin-payouts.service.ts and identity-inbox.ts isolate signed events. Customer codes alone produce quarantined receipts.|Inbox, payment migration and PostgreSQL checks. A trusted per-attempt correlation method is an external dependency.|
|F004|Fixed locally|Brand administrative services and review page whitelist fields, mask NIN server-side, restrict document access and audit assigned-reviewer reveal.|Backend privacy, verification regression and web reveal tests.|
|F005|Partial|identity-privacy.ts, identity-submission.ts, identity controller, expiry job and Studio form protect raw inputs and evidence.|Draft projection, key rotation, withdrawal, deletion and transient-input checks. Consent and retention terms await approval.|
|F006|Fixed locally|identity-approval.ts guards document approval and final physical/video approval inside their transactions.|Approval tests, document and physical regression suites and a PostgreSQL proof. Historical transition policy is outstanding.|
|F007|Partial|identity-names.ts and identity-policy.ts separate named components, natural persons and corporate review.|Synthetic name and capacity tests. Authoritative provider attributes still require acceptance.|
|F008|Partial|PersonalIdentityCheck.tsx, IdentityReviewHistory.tsx and the existing Studio and review pages support status, consent, correction and review.|Web tests and mobile contracts. Physical device validation remains outstanding.|
|F009|Fixed locally|identity-result.ts offers a purpose- and scope-bound internal version 1 read.|Synthetic scoped-read and PostgreSQL checks. Future payout destination ownership requires its own evidence.|

## C. Identity lifecycle

Group A restricted the administrative and applicant response projections. Group B added four scoped Paystack operations. POST /customer creates the mapping, GET /customer/:customer_code retrieves an explicitly bound profile, POST /customer/:customer_code/identification submits a linked personal account and GET /bank/resolve resolves an account name. The adapter uses a fixed HTTPS host, rejects redirects, times out at five seconds, retries a transient read once and treats uncertain writes as requiring reconciliation. A 429 produces a sanitized reason. Customer creation and HTTP 202 provide no positive identity evidence.

Groups C–E bind each attempt to an explicitly nominated active user. The same person may represent multiple brands. The brand owner can nominate a director or representative separately. Admission establishes consent and the attempt before external dispatch. A keyed fingerprint binds the names, identity inputs and application. Repeat submissions with matching inputs return the existing attempt. Durable deadlines move stalled requests to UNKNOWN. New application revisions, material changes, withdrawal or controlled reverification supersede the previous result.

Authenticated success and failure callbacks use a dedicated, merchant-scoped digest inbox before financial processing. The stored receipt excludes the raw body. Missing customer bindings, ambiguous correlation and conflicting outcomes go to review. A callback may arrive before the submission response. Even then a customer code cannot identify which attempt it concerns. Only an independently attributed attempt can enter reconciliation. There is no public or admin operation to mark an event correlated. The successful rehearsal uses a synthetic database fixture for that step.

Groups F–H compare the separately named first and last components of a post-success profile against the frozen application. Comparison normalizes Unicode, case, whitespace and equivalent typography. Initials, swapped names, ambiguous compound components and conflicting middle names require review. Material first/last mismatches fail. Missing authoritative middle names remain unavailable. A correlated success concerns the submitted personal account. The provider's ordinary customer profile still requires confirmation as a source of authoritative names before activation.

Personal and corporate policies preserve NIN, CAC, documentary evidence, representative authority and the visit or video decision. A personal success cannot establish company ownership, directorship or authority. Both approval transitions reacquire locks, check the current revision, applicant, active subject, merchant, consent, policy, mandatory attributes and expiry when enforcement is enabled.

## D. Privacy and access

Assigned reviewers with verification permission can explicitly reveal the NIN. The backend records the reveal before responding. Standard history and general administrative projections omit the raw NIN. Full BVN and linked account inputs exist transiently for dispatch. Drafts use an allowlist. The form clears raw fields on submission, page hide, backgrounding and unmount. Backend limits apply to the subject, brand, merchant and request route. The hourly cleanup enforces configured deadlines, removes expired receipts and attempts, and removes orphaned customer mappings. Withdrawal clears fingerprints and attributes and invalidates downstream use. Legacy documentary evidence remains governed by its existing policies.

**Proposed applicant wording for owner and privacy review.** “I agree that ARU may send my legal name, BVN and linked personal bank account details to Paystack to check my identity for this brand application. ARU will keep the outcome and verification evidence for the period stated in the Privacy Policy. I can withdraw my consent in verification settings. Withdrawal stops ARU using this result for verification.” Approve exact wording, purpose, processor terms, lawful basis, retention, withdrawal consequences and matching Privacy Policy and Terms before displaying it.

## E. Configuration and activation

|Setting|Default and accepted values|
|---|---|
|KYC_PROVIDER_ENABLED, KYC_COLLECTION_ENABLED, KYC_ENFORCEMENT_ENABLED|Unset is off. Exact lowercase true or false only. Malformed flags prevent activation. Collection requires provider execution. Malformed enforcement blocks the guarded decision.|
|PAYSTACK_DEPLOYMENT|Identity accepts local, test or sit with a validated Phase 1 test credential and distinct merchant identity.|
|KYC_POLICY_VERSION, KYC_CONSENT_VERSION, KYC_PROCESSING_APPROVAL|Required approval identifiers for enabled controls. Each is 1–80 ASCII letters, digits, periods or hyphens.|
|KYC_APPROVED_DISCLOSURE|Nonblank owner-approved text required for collection. No default.|
|KYC_ACTIVE_KEY_ID, KYC_HMAC_KEY_<id>|Key ID is 1–24 letters, digits or underscores. Secret is 64 hex characters. Provision through secret management.|
|KYC_PREVIOUS_KEY_IDS|Optional comma-separated previous IDs. Retain previous keys while corresponding fingerprints or receipts are valid. Provision the replacement first, then rotate the active ID and retain old IDs for deduplication. Retire after associated records expire.|
|KYC_SUBJECT_HOURLY_LIMIT, KYC_BRAND_HOURLY_LIMIT, KYC_MERCHANT_HOURLY_ATTEMPTS|Required positive integer counts, 1–9,999,999 without leading zero. No runtime defaults. Applicant nomination and submission also have a route limit of five requests per minute.|
|KYC_PENDING_MINUTES, KYC_RETENTION_HOURS, KYC_RESULT_VALID_HOURS|Required positive integers in the same range. Retention must exceed the pending deadline. Result expiry is bounded by deletion. The assignment sets no retention period.|

## F. Database migration results

Apply SIT's 20261203100000_late_capture_recovery, then 20261203110000_paystack_origin, 20261203111000_verification_reveal, 20261203112000_brand_identity and 20261203113000_invalidate_brand_identity. The earlier private Phase 1 precursor contained the same late-capture SQL under a different name. Only the SIT copy belongs in the integrated chain. Check the deployed migration ledger before release, especially on any database used to rehearse private branches. Affected tables use the existing physical "_id" key. Existing approved applications acquire no verification result or status change.

The three KYC migrations add a reveal audit enum value, subject/customer/attempt/receipt structures, relational and partial uniqueness constraints, and a material-change invalidation trigger. Apply migrations before starting the updated API workers. Disable execution and enforcement to roll back application functionality. Preserve audit records and evidence according to approved retention policy. Schema removal would require a separately reviewed data migration.

## G. Studio, administration and mobile

Group I extends the existing owner-information and store verification screens and gives a separately nominated applicant an authenticated entry point. The server supplies status and disclosure. Submission is explicit. Group J displays the assigned reviewer's submitted and provider names, capacity, applicant, per-attribute status, timestamps, outstanding checks and controlled reverification. Document and physical review remain separate actions.

Group K uses the existing native Studio WebView. Android preview build b2a8b258-d8e3-4eaf-b066-6201fd6a8bff finished from 91d5e08. The build packages the native shell. Rendering the new web surface on a device also requires a matching web/backend environment. No attached device was available for session restoration, Android back, expired-session recovery, background/resume or interrupted-network interaction.

## H. Executed checks

Each Jest invocation used one process. The command prefix was `node --max-old-space-size=640 node_modules/jest/bin/jest.js --config scripts/jest-paystack.config.cjs --runInBand --runTestsByPath`. Append the paths below, one suite per run unless paired as documented. The physical suite used a 768 MB heap.

|Suite path under src/brand-verification unless indicated|Passing tests|
|---|---:|
|verification-privacy.spec.ts|3|
|brand-verification.service.spec.ts|14|
|paystack-identity.spec.ts|5|
|identity-privacy.spec.ts|3|
|identity-inbox.spec.ts|2|
|src/payment/paystack-migration.spec.ts|10|
|identity-names.spec.ts|7|
|identity-policy.spec.ts|3|
|identity-approval.spec.ts|3|
|identity-reconciliation.spec.ts|6|
|physical-verification.service.spec.ts|30|

The inbox and reconciliation pair passed 8 tests together. Counts above list distinct tests. Targeted web command: `node node_modules/vitest/vitest.mjs run --maxWorkers=1 src/__tests__/PersonalIdentityCheck.test.tsx src/__tests__/VerificationIdentityReveal.test.tsx`. The first 3-test group passed after correcting a test fixture for the review page. Subsequent results are listed below.

With IDENTITY_REHEARSAL_URL bound to loopback PostgreSQL, execute `node scripts/brand-identity-migration-rehearsal.cjs` and `node -r ts-node/register/transpile-only -r tsconfig-paths/register scripts/brand-identity-lifecycle-rehearsal.cjs`. The private launch wrappers only read the local URL and reject remote hosts. The migration check rolls back all data. The lifecycle check uses a randomly named disposable schema and synthetic cases. The independent-session lock proof uses a temporary committed fixture that the script removes on completion.

Targeted compiler command in each app: `node --max-old-space-size=1536 node_modules/typescript/bin/tsc -p scripts/tsconfig.brand-identity.json --pretty false`. Schema command: `node node_modules/prisma/build/index.js validate`. Mobile contracts: `node scripts/test-studio-warm-entry-contract.cjs` and `node scripts/test-studio-nav-latency-contract.js`. Android command: `eas build --platform android --profile preview --non-interactive --no-wait`. The device-only scenarios and approved Paystack acceptance cases were outside the available fixtures.

## I. Acceptance blockers and readiness

The business account needs confirmation of standalone marketplace eligibility, an approved non-personal sandbox fixture, genuine signed terminal events, dependable per-attempt correlation, and confirmation of authoritative profile names. The prior HTTP 400 fixture was not repeated. Provider processing terms, lawful basis, versioned consent, retention and a transition policy for already-approved brands also await approval. Phase 1 still requires old and business merchant dashboard reconciliation, signed sandbox deliveries and recreation and checking of business-sandbox destinations. SIT is the only deployment environment.

Engineering and code review status follow the final integration results below. SIT rollout requires separate owner authorization and a migration ledger check. Genuine Paystack acceptance is outstanding. Collection and automatic identity verification remain disabled. Live payments are outside the assignment.

## J. Phase 3 handover

Group L provides readPersonalIdentityResult(tx, actor, binding). The internal caller supplies the authenticated subject separately. A version 1 result requires matching person, brand, current application and revision, attempt, payout-independent purpose brand-kyc, active merchant, sandbox environment, policy and consent versions, and fresh, unwithdrawn evidence. Eligible results expose the evidence ID, subject, verification and expiry timestamps, personal identity VERIFIED and payoutDestinationOwnership UNAVAILABLE. Other inputs return null. A bank destination change requires a fresh ownership check in the future payout phase. The contract creates no bank account, recipient, subaccount, transfer or eligibility grant.

## Files changed for PAY-P02-IMP

Backend

- `docs/audits/PAY-P02-IMP.md`
- `prisma/migrations/20261203110000_paystack_origin/migration.sql`
- `prisma/migrations/20261203111000_verification_reveal/migration.sql`
- `prisma/migrations/20261203112000_brand_identity/migration.sql`
- `prisma/migrations/20261203113000_invalidate_brand_identity/migration.sql`
- `prisma/schema.prisma`
- `scripts/brand-identity-lifecycle-rehearsal.cjs`
- `scripts/brand-identity-migration-rehearsal.cjs`
- `scripts/paystack-origin-rehearsal.cjs`
- `scripts/tsconfig.brand-identity.json`
- `src/admin/brands/admin-brands.controller.ts`
- `src/admin/brands/admin-brands.service.ts`
- `src/admin/payouts/admin-payouts.service.ts`
- `src/brand-verification/brand-identity.controller.ts`
- `src/brand-verification/brand-verification-cron.service.ts`
- `src/brand-verification/brand-verification.module.ts`
- `src/brand-verification/brand-verification.service.spec.ts`
- `src/brand-verification/brand-verification.service.ts`
- `src/brand-verification/identity-application.ts`
- `src/brand-verification/identity-approval.spec.ts`
- `src/brand-verification/identity-approval.ts`
- `src/brand-verification/identity-inbox.spec.ts`
- `src/brand-verification/identity-inbox.ts`
- `src/brand-verification/identity-names.spec.ts`
- `src/brand-verification/identity-names.ts`
- `src/brand-verification/identity-policy.spec.ts`
- `src/brand-verification/identity-policy.ts`
- `src/brand-verification/identity-privacy.spec.ts`
- `src/brand-verification/identity-privacy.ts`
- `src/brand-verification/identity-reconciliation.spec.ts`
- `src/brand-verification/identity-reconciliation.ts`
- `src/brand-verification/identity-result.ts`
- `src/brand-verification/identity-review.ts`
- `src/brand-verification/identity-status.ts`
- `src/brand-verification/identity-submission.ts`
- `src/brand-verification/paystack-identity.spec.ts`
- `src/brand-verification/paystack-identity.ts`
- `src/brand-verification/physical-verification.service.ts`
- `src/brand-verification/verification-privacy.spec.ts`
- `src/payment/payment.service.ts`

Web

- `scripts/tsconfig.brand-identity.json`
- `src/App.tsx`
- `src/__tests__/PersonalIdentityCheck.test.tsx`
- `src/__tests__/VerificationIdentityReveal.test.tsx`
- `src/api/AdminApi.ts`
- `src/components/admin/IdentityReviewHistory.tsx`
- `src/components/studio/verification/PersonalIdentityCheck.tsx`
- `src/pages/admin/AdminBrandVerificationReviewPage.tsx`
- `src/pages/studio/store/StoreVerificationPage.tsx`
- `src/pages/studio/store/VerificationWizardPage.tsx`

Mobile used the existing shared Studio routes.

## Integration verification checkpoint

### Outstanding review decisions, 6 December

- M3: The Phase 2 pre-transfer account read is not locked. Account switching remains disabled and the payout pins its recipient code; Phase 3 adds a shared row lock and revision fence. This is a temporary mitigation, not a claim that Phase 2 has the lock.
- L1: `SubscriptionPaystackService.request` still permits an omitted origin and falls back to the configured credential. Initialization and active saved-card charging use that path; existing transaction verification supplies an origin. Keep this as an open hardening item and audit every non-initialization caller before tightening the contract.
- L2: A configured historical merchant without its historical secret can throw during legacy webhook authentication. This fails closed but can return a server error and retry valid deliveries; retain as an open operational hardening item.
- L3: Seven partial unique indexes for origin-less legacy records are SQL-managed and not represented in Prisma's schema. Future generated schema diffs must preserve them explicitly until a safe replacement is in place.
- Additional release concern: `reconcileStalePaymentAttempts` can expire an attempt after provider verification throws. Review the delayed-payment and reservation consequences before release; do not treat a failed provider query as confirmation of non-payment.

The initial 86 distinct backend tests and initial targeted backend/web type checks, schema validation and the two loopback rehearsals passed on the Paystack branch. The physical suite ran independently. On integrated local SIT the updated web suite passed 5/5, and the PostgreSQL lifecycle rehearsal passed, including overlapping submission, expiry, withdrawal, key rotation, retention and two independent sessions contending on the approval lock. Both targeted TypeScript checks passed on the integrated baseline. The backend needed a 1792 MB heap after the memory guard interrupted an earlier run. Prisma generation and validation passed. Both database migration rehearsals passed again.

On 4 December the updated Android preview finished at mobile SIT commit 12c9db9. Both mobile Studio contracts passed. The physical device checks remain outstanding. [Android preview](https://expo.dev/accounts/shawnoloye/projects/threadly/builds/ad1b21bc-f6da-4844-a2da-7c6acddfd829)

Additional integration regressions ran separately with the same Jest configuration. Store service passed 22/22, payout outcome authority 8/8, payment service 52/52, late-capture recovery 6/6, refund provider 9/9, admin payouts 14/14, payout webhook controller 1/1 and session refresh 7/7. Web toast tests passed 18/18. Gateway fixtures use scoped sandbox identities and synthetic signatures. Genuine provider verification and BVN collection remain disabled.

Web PR 85 passed the web build, quality and Lighthouse checks and merged into SIT. Mobile SIT passed its quality gate. Backend PR 80 carries the complete integration and its CI record. Production main is reserved. [Backend PR 80](https://github.com/SotheriaHq/WEAZ_Backend/pull/80) · [Web PR 85](https://github.com/SotheriaHq/WEAZ_Frontend/pull/85)
