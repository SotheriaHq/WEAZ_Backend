# Queued email body protection

The backend can protect queued HTML and text at rest using Node's built-in AES-256-GCM. The stored envelope binds the message to its row, scenario, recipient and subject. Transport decrypts only after the worker claims the row. The recipient still gets the ordinary email. Subjects, recipients and delivery metadata are not encrypted by this feature. A database-only copy does not include the body keys; an application host with key access and the mail provider remain within the trust boundary.

## Activate in SIT

1. Deploy this reader-capable code to every email dispatcher and application process with writes disabled (`EMAIL_OUTBOX_ENCRYPT_BODIES=false`). Do not activate during a mixed-version rollout or roll back to a reader that does not understand encrypted rows.
2. Set `EMAIL_OUTBOX_BODY_KEY` via the existing deployment secret store to a new, independent 32-byte canonical standard-Base64 key. Never put its value in the repository, Telegram, logs, or tickets. Provision different keys in SIT and production.
3. Enable `EMAIL_OUTBOX_ENCRYPT_BODIES=true` only after all readers have the key and can decrypt test deliveries. Missing or invalid keys fail closed when enabled. The default is off; a deploy by itself does not encrypt writes.
4. On isolated SIT fixtures, verify enqueue ciphertext, eventual email delivery, retry, and that terminal rows keep delivery metadata but no body. Existing blank/legacy rows are not rewritten automatically. Old plaintext in database backups and historical rows remains subject to the existing retention and removal policy.

Expired verification and password-reset emails already recognized by the dispatcher are terminal and have their bodies cleared. Completion, suppression and exhausted retries also clear protected bodies. This does not create expiry policies for other mail categories.

## Rotate and retire

Run rotation through the deployment secret store, not the application or chat. This change adds no automatic timer and no live secret. For daily rotation, schedule the privileged operation externally after the drain and overlap checks are in place.

On rolling deployments, first provision the next key in the previous-key slot on every reader without changing the active write key. Confirm that any earlier retired key has no remaining pending/retryable rows before replacing that slot. Then swap active and previous keys and validate on SIT. Keep the previous key until the rows encrypted under it have drained or been safely withdrawn. Keep plaintext-free delivery metrics and alert on key or delivery errors, never on key values.

If a key may already be compromised, rotation alone does not restore secrecy. Revoke affected outstanding links and codes through the relevant account-security operation before reissuing, and treat old database copies as potentially exposed. A graceful rotation and a compromise response have different requirements.
