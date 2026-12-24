# Scoped SIT standard delivery pilot (draft, no activation)

This separate dependent change implements an expiring exact synthetic shopper/seller/variant admission without changing any of the three existing global delivery flags. It is disabled unless the deployment identifies SIT and the active TEST merchant is configured with the existing customer-fee policy. The shopper must already be in the sandbox actor allowlist; no privilege or allowlist changes occur.

## Trusted admin review

- `GET /admin/finance/standard-delivery-pilot?shopperId=…&sellerId=…&variantId=…&destinationId=ng-la` is a no-store preview for an authorized SuperAdmin; validates active verified shopper, different eligible open approved seller owner, intended published tracked variant, known TEST merchant and canonical Lagos/Nigeria/Africa/Lagos admission.
- `POST /admin/finance/standard-delivery-pilot` takes the same exact scope, explicit `approved:true` and reason. It requires the actual per-action step-up proof even when the existing SIT SuperAdmin exemption exists. Approval context and transaction authorization must agree. The two-hour TTL is fixed. One open pilot at a time, database unique partial index plus issuance advisory lock; expired records are closed before another explicit issue.
- `POST /admin/finance/standard-delivery-pilot/:id/revoke` is also exact-action proof protected. Revocation blocks future scoped operations and recovery; does not cancel a paid order or initiate a refund. Audit records are retained.

Issuance is not authorization to charge a payment. A fresh sandbox payment requires separate user approval of exact amount and scope. Do not enable global flags. Scope references must be synthetic and owner-selected, not hardcoded.

## Runtime

While active, only the exact seller owner may use pilot delivery settings, using canonical catalogue options and revision checks. Only the exact allowlisted shopper and one tracked variant/quantity can quote; initialization requires explicitly accepting the owned server quote. Binding occurs inside the original checkout transaction, with a one-time compare-and-set on the pilot, exact generated quote id/session id/reference and subsequent audit payment event. No second pilot checkout can bind. Normal nonpilot clients retain existing behavior. Recovery allowance is tied to the exact reference, session, buyer and TEST merchant, rechecked under transaction lock. The pilot does not alter provider payment permission, money capture, refund or liability accounting. On expiry/revocation, no new scoped payment/recovery is admitted, and a captured unresolved payment remains reviewable through existing finance pathways.

Changed-term shopper acceptance is a separate recovery contract: never rewrite original accepted evidence, never charge/refund a price difference automatically. See STANDARD_CAPTURE_RECOVERY_EXPLICIT_RETRY.md. This draft does not claim a changed-term accept can place an order.
