# Admin dashboard count contract

All dashboard metrics require `DASHBOARD_READ`; the underlying work queues retain their own existing permissions. Counts are global, not personal assignments. `attentionCountVersion: 2` in stats and badges identifies the nullable-count and revised semantics contract; legacy absent version cannot prove suppressed zero. `signupDayTimezone` identifies the actual server calendar timezone used by the daily signup count (not implicitly the shopper locale).

- `activeUsers30d` is a historical key for non-SuperAdmin user records updated in the last 30 days, not observed sign-ins. `activeUsersMetric=USER_RECORD_UPDATED_30D` makes that definition explicit.
- `pendingVerifications` is new PENDING documents only, matching the verification queue's totalPending. `verificationQueueCount` is full open document-review work (PENDING, IN_REVIEW, ADDITIONAL_INFO_REQUESTED), matching default GET /admin/brands/verification-queue. Physical verification is a separate queue, not included. Additional-information waiting is not a promise that every item needs immediate administrator action.
- `openDisputes` includes OPEN, ASSIGNED, IN_PROGRESS and REOPENED standard admin dispute records. Custom-order disputes and consent-pending obligations have their own separate domain/attention rules; no double count claim.
- `pendingPayouts` includes PENDING_APPROVAL, APPROVED, PROCESSING, ON_HOLD and RECONCILIATION_REVIEW. Both it and `customOrdersNeedingAttention` may be null when the respective query fails. Zero means successful count of no matching rows. Clients must use an unavailable/stale indicator, never coerce null into zero.
- `ordersNeedingAttention` is paid standard orders PENDING or PROCESSING, paid more than seven days ago. `customOrdersNeedingAttention` follows the canonical active attention predicate.

Do not infer assigned-to-me, unclaimed workload, SLA deadlines or unique combined total from these counters. For work items, use the authorized queue endpoints and explicit returned fields, not invented aggregates.
