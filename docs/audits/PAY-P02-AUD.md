# PAY-P02-AUD — Brand identity verification and Phase 1 closeout

## 1. Executive summary

ARU can extend its existing owner verification application. It already supports signed evidence, an assigned reviewer, correction requests and a mandatory visit or video decision. The missing component is a separately recorded, authoritative check of the person applying. Keep that result separate from the decision to approve the brand.

Audit baseline on 2 December 2026: backend `b1414f4bdc5a76d76794f1a66df37656a3d4f210` on the completed Phase 1 implementation branch, including SIT `ee4ba5f009656c0f9e9f29ac8e4ba7bbaf439745`; web SIT `21e7a21d30c185078a5d202787f37f7bf9814273`; mobile SIT `91d5e080ef321ef2ee4d10c683086e6f09965d04`. The audit branch starts at the backend baseline. Stage A results and outstanding release gates are in [PAY-P01-IMP](PAY-P01-IMP.md). The independent security worktrees were inspected read-only. Stage B used source and documentation inspection. No identity request, runtime change or payment-account switch was made.

## 2. Existing brand verification workflow

The owner opens Store Verification in Studio. The wizard restores a server draft and tracks steps. Backend `src/brand-verification/brand-verification.service.ts` resolves the signed-in owner’s brand, checks store readiness, signs a versioned letter, scopes uploaded evidence to its owner and records an application attempt with a manifest. The owner can cancel in allowed states, answer a request for information, or apply again subject to rejection cooldown. Revision and assignment checks protect concurrent edits. A successful document review advances to PHYSICAL_PENDING and creates the visit. `physical-verification.service.ts` handles scheduling, video alternatives, visit completion and the final decision. A passed visit writes APPROVED. Approval controls ordering. Badge visibility also requires an active owner and open store.

The web owner screens are `src/pages/studio/store/VerificationWizardPage.tsx` and `StoreVerificationPage.tsx`. Administrative screens are `src/pages/admin/AdminBrandVerificationReviewPage.tsx` and `AdminVerificationVisitsPage.tsx`. Reviewers claim work, view signed evidence links, record notes, request corrections and approve or reject documents. Mobile routes verification, application and submitted views through Studio WebView (`src/features/studio/studioRoutes.ts`, `app/(tabs)/studio/webview.tsx`). Changes belong in the shared Studio form; test native session restoration and navigation explicitly.

## 3. Current verification field inventory

Evidence comes from `prisma/schema.prisma` (BrandVerificationAttempt and BrandPhysicalVerification), `src/brand-verification/dto/verification.dto.ts`, the verification service and the web wizard. “Reviewed” means available to the reviewer. It does not establish that a reviewer carried out an independent registry search.

| Information | Current collection and checks | Evidence available today |
|---|---|---|
| Applicant and authority | Brand's owner user ID; legal owner, director or authorized representative enum. Description and proof key supported. Web requires additional evidence conditionally; DTO fields optional. | Claimed capacity and uploaded evidence. Separate representative identity/mandate needs an explicit binding. |
| First / last / middle | Required trimmed legal first and last names. No distinct legal middle-name input in submission DTO. | Applicant declaration, visual comparison with documents. |
| DOB, gender, phone | ISO date, gender enum, normalized phone with profile fallback. | Format/contact details only. |
| NIN | Required nonempty text; detects a NIN associated with an approved application elsewhere. | Local duplicate screening and document review; no NIMC result. |
| CAC, entity and address | Required CAC text and certificate, entity enum, required street/city/state/country. Types include sole proprietorship, business name, limited company, partnership and other. | Submitted registration and address. No registry status, director register or authoritative legal-name result. Do not remove the current CAC requirement by inference. |
| Photo and ID | Owner photo, document type/number, front image, back where applicable and optional expiry. Reviewers can open evidence. | Documentary evidence; no automated biometric or issuing-authority result. |
| Agreement | Signed letter key, hash, version, signature time and method. | Evidence of the existing agreement. Additional provider processing needs its own disclosure and record. |
| Physical or video visit | Appointment, mode, visit completion, outcome and history. | Operational evidence of a human decision. |
| BVN, identity bank account, provider result | No structured application field, current scoped KYC customer mapping or external identity attempt. Store payout details exist separately. | No automated personal or corporate identity conclusion. |

## 4. Paystack identity API capability matrix

The prior local sandbox created a synthetic customer (HTTP 200). Identification with the published fixture returned HTTP 400. No 202 or signed terminal event was observed. The credential was not independently attributed to the target business sandbox. No fixture replay was justified. **Target-account entitlement is unconfirmed for every identity claim below.** No row has a successful ARU business-account identity proof.

| Capability | Public API support | ARU evidence and interpretation |
|---|---|---|
| Standalone BVN validation | Unconfirmed for standalone marketplace use. Nigerian bank-account identification combines BVN, a linked account and names. | Prior 400 only. No bare BVN lookup established. |
| BVN to bank account | Conditional for a linked personal Nigerian account. | No successful match or mismatch event. |
| Legal first name | Conditional. Successful identification updates the customer’s first name from BVN. | Fetch the same scoped customer after signed success. |
| Legal last name | Same documented behavior for last name; revalidation is required to change validated names. | A value returned before validated success can be merchant-submitted. |
| Middle name | Optional input in API reference; independent verification or return of authoritative middle name unconfirmed. | Mark unavailable unless explicitly evidenced. |
| Account holder name | GET /bank/resolve returns account name for supported accounts. The Nigerian guide describes personal accounts. | Name resolution is a separate result. Corporate coverage and entitled sandbox fixture need confirmation. |
| DOB | Unsupported as an independently verified output of the reviewed Nigerian flow. | Retain document-review evidence separately. |
| Customer identity | Conditional asynchronous bank-account identification. | Creating/fetching a customer is a profile operation. Acceptance is pending. |
| Owner/director identity | Conditional personal check of mapped applicant; no proof of appointment or power to represent. | Corporate relationship requires separate evidence. |
| NIN | No supported NIN verification in this flow. | Existing NIN is self-submitted. |
| CAC / company status / directors | No supported corporate registry lookup in these endpoints. | Review registration and representation separately. |

POST /customer creates a customer using email. Store the integration-scoped customer code and provider customer ID alongside the authenticated subject. GET /customer/:email_or_code can retrieve the profile; prefer the bound code. POST /customer/:customer_code/identification takes NG, bank_account, bank code, account number, BVN and first/last names. A 202 admits work. The documented success/failure callbacks identify the customer. On success Paystack sets the profile names from BVN. ARU must compare them with the submitted application. The provider does not publish its matching algorithm. Do not treat the submitted names echoed on an initial profile as verified. [Customer API](https://paystack.com/docs/api/customer/) · [Customer validation guide](https://paystack.com/docs/identity-verification/validate-customer/)

No DVA or split identifier is required in that request. Paystack describes validation before allocating DVAs for certain business categories. Registration alone is insufficient evidence of permission to use it independently for third-party brand KYC. Subaccounts and transfer recipients support settlement and payouts and supply no personal identity attestation. No evidence supports matching a director’s BVN against a corporate destination. Preserve central collection and controlled payouts. [Intended use](https://support.paystack.com/en/articles/2126978) · [Account resolution](https://paystack.com/docs/identity-verification/verify-account-number/)

Nigerian account resolution is listed as free. A Nigerian customer-identification tariff and per-person attempt limit require confirmation. Standard limits are 100 requests/minute in test and 600/minute in live, with 1,500/minute for live account resolution. Honor 429 reset headers. Obtain written permitted purpose, data-sharing/consent terms and approved fixtures before calling this endpoint for applicants. [Pricing](https://support.paystack.com/en/articles/2130818) · [Rate limits](https://paystack.com/docs/api/rate-limits/)

## 5. Personal versus corporate verification requirements

For an individual or sole proprietor, bind the applicant to the authenticated owner and current application. Obtain consent, legal names and a linked personal bank account only if the chosen provider requires it. Check the same individual against provided identity documents. Record identity, personal bank match and brand-document review as independent outcomes.

For a company, identify the named natural person and their claimed capacity. A director or representative uses their own identity evidence. Review corporate legal name, CAC record, current officers and a mandate where applicable. Compare the corporate destination with the company legal name when Phase 3 verifies the bank. A verified director’s personal account must never silently become the payout destination. Route partnerships, delegated applicants and unclear ownership to a reviewer.

## 6. Automatic BVN and legal name verification design

Add a personal identity step inside the existing owner-information flow, with server-owned fields prefilled from the current KYC revision. Show the intended person, purpose, provider and whether a linked personal account is needed. Never auto-initiate on page load. Persist consent and an attempt before provider submission. After signed success, fetch only required canonical attributes and compare them with the frozen application revision.

Use Unicode canonical normalization, case folding and whitespace normalization. Normalize equivalent apostrophe and hyphen glyphs while preserving name components. Compare first and last as separate named fields. Reorder only when the source explicitly identifies component roles. Compare middle names only when both sources provide authoritative full values. Initials, missing required names, reordered unstructured bank names, diacritic loss, omitted compound-name components, unexplained middle-name conflicts and legal name changes require human review. A clearly different first or last name, account or person fails the corresponding check. Do not fuzzy-approve on one shared token. Keep corporate legal-name matching separate, preserving the legal form and recording evidence for trading-name aliases.

A check can pass automatically only for the required evidenced attributes and an unambiguous current attempt. Provider refusal fails that attempt. Timeouts are indeterminate. A human can resolve document discrepancies and request new evidence, while mandatory external failures remain visible and block progression. Existing approved brands have historical approval and unknown automated status. Inventory them, agree a transition policy and use defined risk triggers or a scheduled reverification window. No retroactive pass or blanket unapproval. Changes to person, legal name, material identity data, linked account or consent invalidate the affected assertion.

## 7. Required backend, web and mobile changes

Backend: add scoped subject mappings, consent, attempts and independent outcomes; owner-authorized submit/status/correction endpoints; protected provider adapter, callback inbox and server-side approval checks. On resubmission, compare material fields with the stored evidence version. Recheck gate conditions inside both reviewer transitions and the final visit transaction. Never put full BVN into generic draft JSON, application snapshots or general-purpose DTO responses.

Web: extend the existing wizard and verification status panel with explicit consent, masked inputs, controlled start/retry and a resumable pending state. Provide field-specific corrections without indicating other people’s enrollment. Clear raw input on submission or navigation. In the admin review page show separate identity, name and bank statuses, permitted submitted/verified fields, reason category, timestamps, attempts and outstanding review. Audit reveal/reverify actions and preserve assignment, document and visit controls. Mobile: reuse the Studio routes and shared server attempt on resume, including Android back, iOS navigation, expired session and interrupted upload. No second native identity store.

Phase 3 may reference a purpose-compatible, current result for the same person, provider scope, verification policy and unchanged inputs. A destination change invalidates ownership proof for that destination. Resolve and verify the new destination. Repeat personal BVN identification only where the identity, bound account, freshness, consent or provider policy requires it. The existing payout safety check requires an active owner and approved brand; preserve it and existing execution gates. A Phase 2 callback never associates or enables a payout destination.

## 8. Webhook and verification lifecycle requirements

Route only authenticated customeridentification.success and customeridentification.failed to a dedicated identity handler before financial dispatch. Reuse Phase 1 raw-body authentication and derived merchant plus environment. Keep an idempotent inbox keyed by trusted provider event ID when supplied, otherwise by scoped keyed digest of a canonical event. Never persist the raw body. Preserve stable redacted evidence across delivery retries.

Bind subject, brand, application revision, scoped customer code/ID, consent and attempt before dispatch. Use a unique active attempt per scoped subject/customer, a single-flight submission and durable deadlines. Require positive correlation: the documented customer code and masked identity values alone cannot distinguish successive attempts for the same customer. If the provider supplies no trustworthy attempt reference, a late callback could settle the wrong revision even with only one active attempt. Quarantine ambiguity, reconcile with the provider or use a documented distinct per-attempt correlation mechanism before permitting automatic pass.

Persist created, submitted/pending, verified, failed, timed-out/unknown, superseded and review states. Deduplicate transactionally. Persist events arriving before the submission response. Contradictory terminal results require investigation; older events cannot overwrite a newer application. For timeouts, reconcile first. Back off transient errors with a bounded attempt budget and honor 429. Reject invalid inputs without automatic retry. Manual corrections create a linked attempt. An identity event can update only identity evidence and status, never orders, transfers, balances, settlements or brand approval.

## 9. Data security and privacy requirements

Use separate tables for (1) scoped provider customer to ARU subject, (2) per-brand application verification attempt, (3) versioned consent with actor/time/purpose/processor, and (4) minimal event/reviewer history. Store policy version, input revision, masked bank/BVN suffix only when justified, provider references, verified attribute provenance, comparisons, reason codes, timestamps, superseding attempt and review actor. Enforce scoped uniqueness and owner/brand authorization in both writes and reads.

Prefer transient full BVN and personal account input, never in URLs, analytics, queues with general readers, error trackers, audit text or WebView storage. If submission must be queued, envelope-encrypt a restricted short-lived payload under a rotated key and erase after dispatch or expiry. Use an access-restricted keyed fingerprint only if justified for scoped duplicates; one person may legitimately represent multiple brands. Never use an unsalted BVN hash or reveal which brand matched. Limit attempts per subject, brand, device/IP and provider budget. Mask at the backend, audit privileged access, and whitelist evidence from provider responses.

Before collection, document necessity, lawful basis, notice and provider terms; assess high-risk processing, cross-border transfers, processor contracts, access, correction, objection, human review and deletion. Agree retention periods separately for transient input, verified attributes, evidence, backups and legal holds. Test deletion and key rotation. Product owner and privacy lead must approve exact consent, Privacy Policy and Terms wording before release. [Nigeria Data Protection Act, particularly sections 24–29, 34–39 and 41–43](https://ndpc.gov.ng/wp-content/uploads/2024/03/Nigeria_Data_Protection_Act_2023.pdf) · [NDPC GAID 2025](https://ndpc.gov.ng/wp-content/uploads/2025/03/NDP-ACT-GAID-2025-MARCH-20TH.pdf)

## 10. Alternative provider assessment

Prembly merits limited commercial and sandbox diligence for the documented NIN/CAC gap. It publishes Nigerian BVN validation, biometric BVN/NIN channels and Nigerian CAC KYB with advanced registry-declared director information. Its separate bank account lookup returns account details. Independently prove a direct BVN-to-account linkage, legal-name field coverage, authorized access to individual datasets, any OTP/liveness conditions, data residency, fees per endpoint and sandbox discrepancies. An account-name lookup alone cannot close the linkage requirement. Server authentication and wallet funding are operational dependencies. No ARU entitlement, quote or successful test is recorded. Prefer a non-biometric route where it meets the purpose; a biometric channel requires a separate necessity assessment. Procurement and integration are outside this audit. [BVN API](https://docs.prembly.com/reference/bvn-basic) · [Verification channels](https://docs.prembly.com/guides/products/biometrics/channels) · [KYB and director evidence](https://docs.prembly.com/guides/products/verification/kyb) · [Bank account resolution](https://docs.prembly.com/docs/bank-accounts-basic-copy)

## 11. Audit findings

| ID / severity | Affected files and evidence | Required correction and scope |
|---|---|---|
| PAY-P02-F001 High | Backend verification DTO and service, Paystack validation guide and Phase 1 probe. Application has no authoritative identity result; independent use remains unconfirmed. | Obtain written entitlement, approved fixture and proven result path before enabling a backend adapter. |
| PAY-P02-F002 High | Backend prisma/schema.prisma, brand-verification.service.ts. Application records owner-linked submissions without a scoped provider subject/attempt. | Add versioned subject, capacity, consent and attempt bindings; isolate merchants, modes and personal identities. Backend/data. |
| PAY-P02-F003 High | src/payment/payment.service.ts:2611 and src/webhooks/paystack-webhook.controller.ts. Signed identification events exit payment processing without a KYC lifecycle. | Dedicated idempotent identity inbox, attempt correlation, stale-event quarantine and transactional updates. Backend. |
| PAY-P02-F004 High | src/brand-verification/brand-verification.service.ts:976, src/admin/brands/admin-brands.controller.ts, web AdminBrandVerificationReviewPage.tsx. Admin detail spreads brand and recent attempt records alongside maskedOwnerNin. The frontend reveal control cannot minimize data already delivered. | Whitelist redacted fields server-side, review legacy NIN/document exposure and require an audited privileged reveal where justified. Backend and admin. |
| PAY-P02-F005 High | prisma/schema.prisma, verification.dto.ts, brand-verification.service.ts:354. Encrypted generic drafts coexist with submitted string identity fields. Existing letter does not record this provider purpose. | Exclude raw BVN from general drafts and history; approved consent, minimization, redaction and deletion tests before launch. Privacy/backend/web. |
| PAY-P02-F006 High | brand-verification.service.ts:1277, physical-verification.service.ts:794, verification-truth.util.ts. Document approval schedules the visit; a passed visit grants brand approval. | Guard both transitions with policy-versioned mandatory results. Preserve the visit and active-owner rules. Backend/admin. |
| PAY-P02-F007 Medium | verification.dto.ts; web VerificationWizardPage.tsx; backend payment.service.ts namesMatch/namesSoftMatch. KYC has no middle-name result and cardholder comparison serves another purpose. | Separate deterministic legal-name comparisons, corporate matching, error reasons and human review. Backend/web. |
| PAY-P02-F008 Medium | Web StoreVerificationPage.tsx, AdminBrandVerificationReviewPage.tsx, VerificationWizardPage.tsx; mobile studioRoutes.ts. Existing application/review flows lack external pending, failure and retry evidence. | Add resumable, masked identity states and per-attribute admin evidence to the existing Studio flow. Web/mobile QA. |
| PAY-P02-F009 High | src/finance/brand-financial-safety.ts, src/admin/payouts/admin-payouts.service.ts and store-payment-account-sync.ts. Current payout protection consumes brand approval and destination readiness, not a person-to-destination ownership proof. | Define a versioned result contract for Phase 3. Keep personal and company destinations separate. No payout restructuring in Phase 2. |

## 12. Prioritized PAY-P02-IMP implementation checklist

1. Resolve intended use, approved sandbox fixture, attribute semantics, reliable correlation, pricing and legal/consent gates. Keep the feature disabled if any mandatory claim cannot be proven.
2. Agree individual/company requirements, identity freshness, legacy-brand transition and manual-review policy. Define minimal, redacted evidence and deletion periods.
3. Add scoped mappings, attempt/consent/inbox schema, constraints, authorization and versioned invalidation. Implement a sandbox-only adapter with controlled retries and rate limits.
4. Route authenticated events, reconcile terminal evidence, compare legal names, quarantine ambiguous outcomes and guard both administrative approval transitions.
5. Extend Studio owner and admin views, verify WebView resume, run the targeted tests and record signed sandbox evidence. Release requires separate approval.

## 13. Mandatory targeted test checklist

- Valid and failed signed sandbox identifications, wrong merchant/mode/customer/brand, bad signature, stale timestamp. No financial side effects on any path.
- 202 then timeout, lost response, callback before response, duplicate, reordered success/failure, corrected application, old callback after retry and simultaneous submissions.
- Confirm profile names are fetched only after attributable success. Exercise harmless case/spacing and typography, swapped components, conflicting middle names, initials, compound surnames, changed names and corporate versus personal accounts.
- Verify controller-level authorization, assigned reviewer access, redacted response shape, no raw identity in logs/database drafts/mobile cache, enumeration resistance, key rotation, deletion and consent withdrawal.
- Owner/representative switch, reincorporation, personal bank change, corporate destination change, historical verified brand and expiry. Mandatory checks survive concurrent review/visit approval.
- Web, Android and iOS Studio return from background, expired session, lost network, save/resume, correction, double tap, accessible labels and feedback. Existing document and visit workflows still complete.
- Prove person-level reuse never grants payout eligibility; separately prove Phase 1 old/new merchant routing for identity events on actual SIT ingress before enabling automation.

## 14. Unresolved dependencies

Paystack must confirm ARU’s use case, target entitlement, valid sandbox fixture, name retrieval, correlation semantics, corporate account handling, rate/pricing terms and permitted processing. Obtain scoped business-account evidence plus signed terminal events. Agree a lawful basis, retention policy, provider contract, legacy migration treatment, applicant role rules and exact customer copy. If Paystack cannot meet mandatory claims, assess Prembly under a restricted approved trial. Account migration still has the separate gates in the Phase 1 report.

## 15. Audit conclusion

The existing Studio application is the right entry point. Automatic identity checking is feasible as a separate prerequisite to human brand approval. ARU-specific Paystack capability remains unproven. The next bounded assignment is PAY-P02-IMP after the dependencies above are resolved. Phase 3, activation, deployment and identity approval were outside this audit.

