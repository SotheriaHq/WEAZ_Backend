# Custom-order deadline rehearsal (disposable PostgreSQL)

This is a test-only rehearsal, not a time-advance API or a production migration. New queue orders are automatically accepted when capacity admits them; do not represent a legacy manual acceptance timeout as the current paid checkout behavior.

| Scenario | Existing authority and check |
|---|---|
| Delayed brand response (legacy) | Hourly pending acceptance risk at 24h; 48h timeout requests refund under existing guarded path. New queue ACTIVE starts production immediately on activation; no manual brand acceptance delay. |
| Capacity and waiting | Pending/Up Next retain full hold, no acceptance/final allocation, expiry 42 days. Reminder outbox scheduled at 48/24/5 hours. One buyer retain at 48–12 hours remaining adds 42 days to previous expiry. |
| Expiry | Actual queue sweep with fixture-only past deadlines; terminal/refund-in-progress, no direct provider call; repeating sweep cannot duplicate cancellation. |
| Production and delivery | Actual hourly stale operational progress reminder (24h threshold) and six-hour stage warning/escalation jobs; repeated runs dedupe, stage escalation 24h after warning. |
| Dispute | Actual unclaimed-dispute escalation after claim deadline, repeat 4h; claimed stale threshold 48h, proposal consent window 48h. Active dispute incl awaiting consent must hold final settlement. |
| Delivery confirmation | Expired confirmation window completes only eligible order with no issue/active dispute; final allocation eligible, not paid out. Disputed orders remain held. |
| Refund | Existing paid queue PG settlement tests use synthetic response fixtures and assert settled amounts, balanced ledger, capture siblings and partial compensation; deadline rehearsal itself reserves refund only, does not invoke processor. |

## Run and review
Use the existing CI Phase 8 Quality Gate "Database-gated financial integration suites" on a branch. It creates a fresh localhost database named `wiez_queue_validation_` with a unique run identifier, migrates it, executes the queue integration and finance suites, and discards it. For an isolated local database provisioned explicitly for this test, set QUEUE_TEST_DATABASE_URL to that database and run:

`npm test -- src/custom-orders/queue/custom-order-queue.integration.spec.ts --runInBand`

Do not run against SIT or production, do not reuse a developer's application database. The test refuses non-loopback/non-test-prefixed targets. The deadline case uses its synthetic reference and IDs, ages only fixture columns, never changes global clocks, and blocks external fetch. Scheduled handlers are invoked directly; no background job or provider runs.

For watched SIT: use normal shopper and brand actions on synthetic test orders at actual configured deadlines, or show the disposable test results with its fixture timeline. Never adjust SIT time, directly age a live order, invoke a broad job on SIT, inject provider success, or advance a financial state just to satisfy demo timing. Distinguish observed browser behavior from local/scheduler evidence. A true time-compressed interactive browser demo requires a separate disposable backend/database and mocked provider, not the shared SIT environment.
