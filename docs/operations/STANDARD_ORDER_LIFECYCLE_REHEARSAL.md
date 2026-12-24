# RTW lifecycle rehearsal

The lifecycle-only fixture creates a uniquely named disposable, migrated localhost PostgreSQL database, with synthetic accounts, orders, captures and a loopback refund provider. It does not load .env or use production/SIT, send notifications, initiate checkout, contact Paystack, transfer money, change global clocks or publish reviews. Environment clocks are not changed; only synthetic row timestamps are aged. Fixture cleanup is mandatory.

Run only with the dedicated CI PostgreSQL service:

    node scripts/verify-standard-refund-integrity.cjs --lifecycle-only

Coverage: ordinary buyer/brand status progression, foreign and premature transitions, payment-required and no self-cancellation rules, buyer confirmation, review prompt and moderated one-verified-purchase review (local feature flags), timed dispatch/escalation and optional automated cancellation, separately aged administrative cancellation, audited explicit escrow freeze, final journal idempotency, simulated provider refund reconciliation and suspension/reactivation preserving obligations. This proves actual service/controller methods and migrated database constraints, not HTTP guard middleware or a physical device. Order placement and payment capture are separate scoped recovery tests; these fixtures start from synthetic paid orders.

**Known P0 workflow checks for owner/finance review:** generic Admin ORDER complaint registration alone historically does not freeze associated standard-order escrow, while an explicit Finance hold does. Do not treat complaint registration as protection until that workflow is confirmed or corrected. The SLA admin cancellation endpoint checks an unshipped paid status and permission but does not itself verify elapsed SLA; distinguish deliberate authorized manual cancellation from automatic elapsed-SLA cancellation. This rehearsal uses an aged row, not a live order, and must not be read as approval of an early-cancellation policy.

Separate: Custom-order consent-pending hold/deadline regression is maintained by B173; actual checkout, payment service and payout concurrency are independently tested. Site/provider/device acceptance remains required.
