# Reconciliation coverage and release evidence

A complete reconciliation run means it exhausted the configured stages and cursors. It does **not** mean its financial observations describe one point-in-time snapshot. Each page reads in a separate read-only Repeatable Read transaction; an interrupted run can resume later.

The eligibility cutoff limits the creation time of each stage's primary records. Mutable states, balances and supporting rows are evaluated as the relevant page reads them. New eligible activity can change what later pages observe. The API preserves the existing `coverage.complete` flag and includes `pointInTime: false`, the cutoff meaning, and the observed time range and page count by stage. The ranges bound committed page reads; they do not establish exact database snapshot timestamps. If some pages predate observation tracking, the response identifies that historical limitation rather than reconstructing their timestamps.

The CI run uses synthetic records only in a uniquely named disposable local PostgreSQL database. It checks multi-page capture, account and brand coverage, interruption after a committed cursor, post-cutoff primary record exclusion, later live-state observations, and idempotent replay.

Before relying on the report as an audit attestation, take a consistent source snapshot or use versioned ledger/event data as agreed with Finance. Separately, the Paystack acceptance evidence in [PAY-P01-IMP](PAY-P01-IMP.md) still requires an authorized operator to verify actual sandbox merchant origin and signed delivery through SIT, including retry/reconciliation outcomes. Synthetic CI does not establish this provider evidence.
