# Multipart upload capacity

This optional, per-account Redis budget is independent of the usual HTTP count limits. It reserves the route's existing Multer file ceiling before parsing; it does not trust Content-Length, change user file-size limits or measure accepted daily bytes. Reservations are bounded by concurrent count and total reserved bytes. Normal finish, rejection and disconnect release a reservation once; a one-hour Redis lease expires after an API crash or release failure. Keep ingress request deadlines shorter than that lease before enforcing. All replicas must use the same Redis target.

| Surface | This policy |
| --- | --- |
| UploadController single-file preview, profile/banner, post/review, message image/document | Covered |
| Collection/bulk forms, custom-order or admin/identity attachments implemented in other controllers | Existing route policy only |
| Inline metadata/URL retrieval, direct/presigned object flows, object reads, reprocessing jobs | Not covered; apply distinct storage/job policies |
| Application probes, inbound webhooks and outbound HTTP | No change |

Absent configuration is off. Set MULTIPART_UPLOAD_BUDGET_MODE=observe and explicitly choose MULTIPART_UPLOAD_BUDGET_COUNT (1–64) and MULTIPART_UPLOAD_BUDGET_BYTES (at least the largest covered route's file ceiling). Review legitimate multi-device and mixed video/image usage before enabling enforce. Observe logs bounded capacity/unavailable warnings and keeps requests usable; enforce returns 429 on full capacity and 503 when Redis cannot establish a reservation. Do not enable without checking shared Redis and the ingress deadline.
