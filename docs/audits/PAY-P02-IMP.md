# PAY-P02-IMP — implementation checkpoint

## A. Executive summary

Group A backend privacy checks passed. Group B transport checks passed. Group C binding and migration rehearsal is active. The local backend and web branches are both named implementation/pay-p02-brand-identity-verification. Backend implementation 81946af descends from audit 98c5671 and Phase 1 b1414f4, including current backend SIT ee4ba5f009656c0f9e9f29ac8e4ba7bbaf439745. Web implementation eeed3d9 starts at SIT 21e7a21d30c185078a5d202787f37f7bf9814273. Mobile baseline is 91d5e080ef321ef2ee4d10c683086e6f09965d04. All three SIT refs were fetched. Only local branches received changes.

## B. Finding resolution

F004 and F005 are partial. Administrative detail now has an explicit response projection, restricted evidence, server-side masking, an assigned-reviewer reveal endpoint and transactional audit. Raw attempt records were removed from the owner status response. The generic admin brand detail now selects allowed fields. F001 is partial (guarded transport and synthetic coverage); F002 is in progress. F003 and F006–F009 are pending subsequent groups.

Changed backend files:
- prisma/migrations/20261202190000_verification_reveal/migration.sql
- prisma/schema.prisma
- src/admin/brands/admin-brands.controller.ts
- src/admin/brands/admin-brands.service.ts
- src/brand-verification/brand-verification.service.spec.ts
- src/brand-verification/brand-verification.service.ts
- src/brand-verification/verification-privacy.spec.ts

Changed web files:
- src/api/AdminApi.ts
- src/pages/admin/AdminBrandVerificationReviewPage.tsx
## C–E. Identity, privacy and activation

No BVN collection, provider request, identity consent workflow or verification enforcement was introduced. A full NIN can be requested only through the review endpoint, which checks BRANDS_VERIFY, locks the assigned active review and records access before returning evidence. The page requests it on explicit confirmation. Standard responses omit full NIN. Complete the remaining response and consumer checks before classifying this fix as verified. Transport configuration is documented in the Group B checkpoint below.

## F. Migration

20261202190000_verification_reveal adds an audit action enum value after Phase 1. It requires no historical changes. Rehearsal remains pending. No migration was applied to SIT.

## G–H. Client and validation

Web review code was edited. Mobile work and the Android build are pending. Backend and web git diff --check passed. The machine-wide resource guard declined two requests to launch the focused privacy suite at 83% RAM, above its 82% starting ceiling. Those launch attempts started no tests. Subsequent runs are recorded below.

Resume Group A on these existing branches. After checking for other heavy jobs and physical memory, run each command separately from the backend implementation checkout:

    node --max-old-space-size=640 node_modules/jest/bin/jest.js --config scripts/jest-paystack.config.cjs --runInBand --runTestsByPath src/brand-verification/verification-privacy.spec.ts
    node --max-old-space-size=640 node_modules/jest/bin/jest.js --config scripts/jest-paystack.config.cjs --runInBand --runTestsByPath src/brand-verification/brand-verification.service.spec.ts

Validate the web reveal flow, owner status consumers and generic administrative response consumers, check other evidence/history/export paths, rehearse the audit migration and run targeted types. Complete the Group A checkpoint before beginning B. Continue B through L in the assignment order.

## I. External dependencies

Marketplace eligibility, approved fixture, signed terminal events, positive attempt correlation, authoritative names, processing terms, consent, retention and historical-brand transition policy remain open. Phase 1 still requires both merchant dashboards, signed deliveries, historical reads and business sandbox destination recreation.

## J. Phase 3 and readiness

No reusable Phase 3 contract has been delivered. Engineering incomplete. Code review and SIT deployment readiness pending. Genuine provider acceptance unproven. Collection and automatic verification disabled. Live payments outside scope.
3 December: privacy scope (A) passed 3/3 focused checks and 14/14 existing verification checks, one Jest process at a time. Assigned correction fields retained in 9d2f2d8. Group B adapter e631896 passed 5/5 synthetic tests covering closed defaults, scope, 202, unknown outcome and 429. Group C schema rehearsal pending. No provider traffic.

### Provider transport checkpoint

The adapter uses the current sandbox merchant and provider environment, the Phase 1 credential resolver, the fixed official host, TLS, blocked redirects and a five-second request timeout. Customer create, customer fetch by bound code, linked personal account identification and bank resolution have separate result shapes. HTTP 202 means pending. Writes with uncertain results require reconciliation. Only read operations retry once on transient failure. Rate limits return a bounded-action reason and provider reset interval to the caller.

KYC_PROVIDER_ENABLED, KYC_COLLECTION_ENABLED and KYC_ENFORCEMENT_ENABLED default to disabled. Only exact lowercase true/false values are accepted. Any malformed flag closes all controls. KYC_POLICY_VERSION, KYC_CONSENT_VERSION and KYC_PROCESSING_APPROVAL require explicit nonempty approved tokens; the approved sandbox deployment label is required. Collection also depends on execution. No settings were changed in any runtime.

Executed serially with the pre-existing scripts/jest-paystack.config.cjs and --runInBand --runTestsByPath:

- src/brand-verification/verification-privacy.spec.ts: 3 passed.
- src/brand-verification/brand-verification.service.spec.ts: 14 passed.
- src/brand-verification/paystack-identity.spec.ts: 5 passed with mocked fetch only.

All three commands used node --max-old-space-size=640 node_modules/jest/bin/jest.js --config scripts/jest-paystack.config.cjs. Zero skipped tests in these suites.
