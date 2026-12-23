# Profile UID branding and staged identity migration

## Scope of this release

The historical profile reference is `WIE[A-Z][0-9]{10}Z`. Its initial and decimal payload are generated from the UUID and current first name using a deterministic 32-bit hash/LCG, not a database sequence. The replacement display spelling is `AR[A-Z][0-9]{10}U`: **only the outer branding changes**. Existing payloads, including the initial, are preserved; the old spelling remains a strict alias in the account-bound administrator password-reissue confirmation. Mixed prefix/suffix forms, raw UUIDs, lower-case, whitespace, and wrong identities are rejected. Authorization, selected UUID, current stored actor email, roles, transaction, revocation and audit remain unchanged.

No schema or record migration is included. The profile UID is not a login, secret, standalone account locator or database primary key. Do not replace UUIDs, usernames, link targets, order references, payment references, device headers, storage keys or analytics identifiers. Current search/QR/deep links use UUID, unique username or resource-specific identifiers; the UID has no independent lookup path. Web generates it for the profile menu and administrator brand/review and reissue screens; the native app has no separate human-facing UID display found in source, and its embedded Web Studio uses the updated Web code.

## Observed risks

- The schema does not store or uniquely index these profile UIDs.
- A first-name change can change both initial and digits. The compatibility alias covers branding only, not prior names.
- A 32-bit derivation into decimal output does not guarantee uniqueness. Reproducible synthetic collision: `synthetic-6458` and `synthetic-6753` with name `Ada` both yield payload `A7076305874`. This is not evidence of any real production or SIT collision.
- The old display spelling is not persisted. Historical first-name values may be unrecoverable without an authorized, privacy-scoped source.

## Proposed durable identity migration (design only; not approved or executed)

1. Take a reviewed read-only inventory on the intended environment and compute candidate canonical UID payloads from existing user UUIDs/current profile names. Report only aggregate missing/collision counts; do not expose account identifiers unnecessarily.
2. Define an immutable profile UID record keyed by the existing User UUID and a unique payload. Add a unique canonical payload constraint, and a normalized alias mapping with uniqueness at the accepted-reference level. Keep old and new outer spellings as the same alias family, not two separate identities.
3. In a staging dry run, derive all candidates, check duplicates transactionally, and quarantine ambiguous collision groups. Do not silently assign an existing alias to one of two users. Resolve groups explicitly and preserve only unambiguous legacy aliases; decide what to do with identifiers from prior names before enabling public lookup. No change to existing UUIDs or FK relationships.
4. Provision future accounts in the same transaction as identity creation using a collision-safe allocator/retry under the unique constraint (choose payload size/sequence policy with product approval). Decouple generation from mutable first name. Ensure rollback or restart cannot allocate the same identity twice.
5. Backfill in reviewed transactions with idempotent checkpoints, reconcile counts and unique constraints, and verify rename stability, concurrent creation, deleted accounts/alias reuse rules, and all existing references. Stage server compatibility before clients; return canonical profile UID from authorized identity APIs rather than deriving it independently. Any new UID lookup must fail closed on ambiguity and retain current authorization.
6. Keep compatibility for legacy references, measure adoption, and retire only if an explicit retention policy allows. No irreversible migration or production change without separately approved data review, rollback plan and gates.

Current change belongs only to the cosmetic rebranding and strict alias compatibility stage. It must not be described as providing globally unique or immutable account identifiers.
