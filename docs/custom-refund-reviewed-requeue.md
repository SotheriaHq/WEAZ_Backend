# Custom order refund: reviewed resumption after a pre-submit failure

Status: design only. No route, runtime permission, environment toggle, migration, or provider request is introduced.

The latest failure code does not prove that a historical request had no provider side effect. A null provider ID is not proof either: a submission may have completed while its response or durable link was lost. Exhausted or unresolved legacy rows remain in Needs attention unless their history can be proved. Existing provider refunds use the reconciliation flow instead.

## Evidence and approval

Use the immutable refund ID and match original payment attempt, provider merchant and environment, transaction ID and reference, currency, authorized component amount, and original capture evidence. Use existing transaction verification and verified fee proof; never use a display amount or fee estimate. Require durable evidence for **each claimed attempt**, showing it stopped before any provider POST. For historical attempts without that audit trail, do not infer safety. A provider result already present, incomplete lookup, uncertainty, active lease, or committed reservation belonging to another refund blocks resumption.

Propose a dedicated operator capability and reuse existing recent step-up MFA for the exact action. Bind authorization to the refund ID, immutable context digest, evidence generation, action, operator, and expiry; store no OTP or provider credentials. Require a separate authorized approver for a resumption beyond the ordinary attempt limit. Auditors may inspect normalized eligibility and state without submission rights.

## Durable execution

Request, approve, then explicitly execute one attempt. Approval alone must not requeue work. Execution consumes a single short-lived permit under parent and refund row locks, rechecks immutable identity and the latest absence of provider linkage, and reserves only the component amount with the existing liability fencing. Atomic consume, unique permit and ledger IDs, and the existing provider refund identity guard prevent concurrent or duplicate claims. Do not reset the historical counter. Preserve CAPTURE verification and all provider execution fences; initial rollout remains default-off and exact TEST-only. Never use production credentials or send a provider request in tests. A worker crash or uncertain result follows the existing reconciliation path, not another permit.

## Required proof before building

Inspect whether complete per-attempt pre-submit evidence exists for the selected record without claiming or contacting the provider to submit. If missing, keep the legacy row on hold. A future implementation needs a transactional attempt journal and normalized evidence before operator resumption is safe. Test expired/missing MFA, insufficient scope, mismatched reference/amount/evidence, competing claim, used permit, existing provider ID and uncertain historical outcome, plus successful exact TEST action with a mocked provider and no more than one recorded submit.
