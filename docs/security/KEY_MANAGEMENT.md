# Credential encryption and key management

What the hub encrypts, with what, where the key lives, what losing it means, and how to rotate it. Code:
`apps/hub/src/secrets.ts`, `apps/hub/src/rotate.ts`, `apps/hub/src/rotate-keys.ts`. Tests:
`apps/hub/test/secrets-hardening.test.ts`, `apps/hub/test/rotate.test.ts`, `apps/hub/test/legal-safeguards.test.ts`.

## What is stored, and how

| Credential | Stored as | Bound to |
|---|---|---|
| Slack incoming webhook URL | AES-256-GCM, format `v2` | its channel row (`channel:<id>:slack`) |
| Pasted Stripe restricted key (hosted scan, test mode) | AES-256-GCM, `v2` | its project (`project:<id>:stripe-key`) |
| Stripe Connect refresh token | AES-256-GCM, `v2` | its project (`project:<id>:stripe-refresh`) |
| Hub API tokens (`kbk_`), session secrets (`kbs_`), sign-in links | SHA-256 hash only | (not reversible; 256-bit random values) |
| WorkOS, Google, Microsoft, Resend, Stripe App credentials | not stored: environment variables only | |

- **Algorithm:** AES-256-GCM (authenticated encryption), Node's `crypto`.
- **Nonce:** 12 random bytes from `crypto.randomBytes` for every encryption. With random 96-bit nonces, one key
  should encrypt fewer than about 2^32 values; the hub stores a few per project, far below that.
- **Tag:** 16 bytes, length enforced on decryption (`authTagLength`), so a truncated tag is refused.
- **Associated data (`v2`):** the row the ciphertext belongs to. A ciphertext copied onto another row does not decrypt.
  Every stored value is `v2`. The earlier `v1` (no associated data) is no longer read: it is refused like any
  unknown format.
- **Fails closed:** a changed byte, a cut ciphertext, an unknown format, a plaintext value, or the wrong key all
  throw. There is no path that treats a stored value as plaintext (tested). A failed decryption stops that alert or
  scan and records an error on the channel or project; the error says which row, never the value.
- **Key derivation:** none. `HUB_ENCRYPTION_KEY` is used directly as the AES key, so it must itself be 32 random
  bytes (`openssl rand -base64 32`). The hub refuses a key with fewer than 16 distinct byte values (32 copies of one
  byte, a typed phrase), which a random key has with probability below 1 in 10^12. A passphrase is not accepted.
- **Never logged:** configuration errors about keys never quote the key (tested); the logger redacts 32-byte base64
  values and any field named like a key (`apps/hub/src/log.ts`).

## Where the key lives, and what that protects against

The key is an environment variable, read at start and held in the hub process's memory. That protects stored
credentials against a leak of the **database alone** (a stolen backup, a database provider incident, a read-only SQL
injection). It does **not** protect against anyone who can read the hub's environment or memory (the hosting
dashboard, a shell on the host or container, a process dump): they can decrypt everything. This is not equivalent to
a hardware security module or a cloud key management service, and is not described as such.

## Losing the key

Without the key that encrypted them, stored credentials cannot be decrypted by anyone, Kirbege included. Nothing
else is lost: findings, runs, members and the audit log are not encrypted with it.

| Lost | Effect | Recovery |
|---|---|---|
| `HUB_ENCRYPTION_KEY` | Slack alerts fail ("could not reach Slack"); hosted scans fail; the hub logs at start how many stored credentials it cannot decrypt (counts only). | Admins add each Slack webhook again and reconnect Stripe (Settings). Then set a new key. |

Keep a copy of the key outside the host (a password manager or secret store), separate from database backups: a
backup and its key together are the credentials in plaintext. The backup passphrase (`BACKUP_AND_RECOVERY.md`) is a
different secret and should be stored separately too.

## Rotating the key

1. Generate a new key: `openssl rand -base64 32`.
2. Set `HUB_ENCRYPTION_KEY` to the new key and `HUB_ENCRYPTION_KEYS_PREVIOUS` to the old one (comma-separated if
   several). Restart. New credentials use the new key; old ones still decrypt. The hub logs how many are still under
   a previous key.
3. Run `npm run rotate-keys -w @kirbege/hub` with the same environment. The container image has no npm: run
   `node apps/hub/dist/rotate-keys.js` in the hub's container instead (Render: Shell; compose:
   `docker compose exec hub node apps/hub/dist/rotate-keys.js`). It re-encrypts everything under the current key in
   one transaction, writes an audit entry per organization with counts only, and exits 1 if anything could not be
   decrypted.
4. When it reports nothing left under a previous key, remove `HUB_ENCRYPTION_KEYS_PREVIOUS` and restart.
5. Backups taken before step 3 still need the old key. Keep the old key as long as those backups are kept
   (`BACKUP_AND_RECOVERY.md`, retention), then destroy it.

Rotate after any suspected exposure of the environment (see "Credential compromise" in `BACKUP_AND_RECOVERY.md`),
when someone with access to it leaves, and on a schedule you choose (yearly is a reasonable default). Rotation does
not change the third-party credentials themselves: if the key may have been read, also rotate the Slack webhooks and
Stripe connections it protected.

## Customer-managed secrets and key management (self-hosted and enterprise)

The hub reads secrets from environment variables only. To keep them in a customer-managed store:

- **Secret managers** (AWS Secrets Manager, Google Secret Manager, Azure Key Vault, HashiCorp Vault, Doppler,
  1Password): inject `HUB_ENCRYPTION_KEY` and the other secrets into the process environment at start (the
  platform's secret injection, an init container, or `vault agent` / `envconsul`). The key then never sits in a file
  or the repository. Rotation is the procedure above, with the store holding both keys during step 2.
- **Key management services with envelope encryption** (KMS-wrapped data keys): not supported by the hub today. A
  deployment can store the 32-byte key wrapped by a KMS key and unwrap it into the environment at start, which puts
  KMS access control and audit on the act of starting the hub; the key is still in process memory while it runs.
  Native KMS integration (decrypting each credential through the KMS) is a possible enterprise feature, not built.
- **Database encryption at rest** is the database provider's (Neon, RDS, a self-managed disk) and is separate from
  this application-level encryption.
