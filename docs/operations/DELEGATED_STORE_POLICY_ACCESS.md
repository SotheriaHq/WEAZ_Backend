# Explicit brand-scoped store policy management

This proposed contract is restricted to verified, active ordinary user accounts with a current normal authenticated session and the selected brand's effective `settings.update` membership. An existing legal owner with the BRAND account type remains eligible. The selected brand owner must have a verified email; owner standing, active membership and effective role/grant authority are checked by the existing transaction-bound brand permission predicate. Platform administrators are not admitted by this policy. No membership or platform role is created or changed.

The existing owner/BRAND store routes are unchanged. The new routes take an explicit brand UUID from the server-matched path, not a guessed first active membership or the buyer's account type:

- GET/PATCH `/store/brands/:brandId/policies`
- GET/PATCH `/store/brands/:brandId/policies/standard-delivery-options`
- GET `/store/brands/:brandId/policies/custom-order-lead-time-impact?leadTime=...`

A delegated editor must choose an explicit brand in the client and use these routes. Only proven access to that brand authorizes its policy data; no other brand, payout, store opening/closing, verification submission, account settings or administrative access is conferred. The service rechecks current actor session, email, owner, and locked membership permission at persistence time. The regular account remains REGULAR. Existing delivery revision/region/method validation, seller-specific pilot admission and feature flags are unchanged. An independent owner-only test pilot does not become a delegation grant: when only a pilot enables delivery settings, a separate member does not inherit it.

This proposal deliberately excludes size-chart media writes (including inline uploads) from the new delegated endpoint until its file ownership/upload lifecycle is separately reviewed. Existing owner/BRAND size-chart routes are unchanged. The scoped policy read can still show the authorized brand's current chart. The scoped custom-order lead-time preview exposes the actual affected count for that exact brand; clients must retain the existing review-before-save interaction.

Before release: pair the delegated Studio client with these explicit routes, verify actual role/context selection and both negative and positive authorization with a disposable database, including concurrent revocation, and independently review the server policy. Do not deploy or change live user roles/permissions solely to demonstrate it.
