# Backup and disaster recovery

How the hub's data is backed up, restored and checked, and what to do after an accidental deletion or a credential
compromise. Scripts: `scripts/backup/backup.sh`, `scripts/backup/restore.sh`; verification:
`apps/hub/src/backup-verify.ts` (`npm run verify-restore -w @kirbege/hub`); drill:
`apps/hub/test/backup-restore.test.ts`, run in CI by the `backup-drill` job (GitLab and GitHub).

## What there is to back up

The hub keeps all of its state in **one Postgres database**: organizations, members, findings, runs, evidence packs,
the audit log, encrypted credentials, sessions. There are no files, queues or caches besides it. The embedded database
(PGlite, no `DATABASE_URL`) is for trying the hub locally and is not covered here; copy its `HUB_DATA_DIR` with the
hub stopped if you need to.

Needed besides the database, and **not** in a backup (keep them separately, in a password manager or secret store):

- `HUB_ENCRYPTION_KEY` (and any previous keys still needed): without it, the restored Slack webhooks and Stripe
  connections cannot be decrypted (`KEY_MANAGEMENT.md`).
- The backup passphrase: without it, the backups cannot be opened.
- The other environment variables (mailer, sign-in providers), which can be re-created from their providers.

| Deployment | Database | Backups available |
|---|---|---|
| Docker Compose (`compose.yaml`) | Postgres 17 in the `db-data` volume | Only what you set up with `backup.sh`. `docker compose down -v` deletes the volume. |
| Hosted (Render + Neon, `render.yaml`) | Neon Postgres 17 | Neon's point-in-time restore window (length depends on the Neon plan: **not yet recorded**, see the tracker) plus `backup.sh` copies if the operator runs them. |
| Self-managed Postgres | Yours | Yours, plus `backup.sh`. |

## Taking a backup

```bash
DATABASE_URL=postgres://... BACKUP_PASSPHRASE_FILE=/secure/backup.pass BACKUP_RETENTION_DAYS=30 \
  scripts/backup/backup.sh /var/backups/kirbege
```

- `pg_dump` (custom format) streams straight into `gpg --symmetric` (AES-256, integrity protection forced, a strong
  passphrase-to-key function): the unencrypted dump never touches the disk. The passphrase comes from a file
  (at least 20 characters; generate one with `openssl rand -base64 32`), never from the command line.
- The database password is not on a command line either, where other users of the machine could read it: the scripts
  take it out of the address and pass it to `pg_dump`, `psql` and `pg_restore` in the environment (`PGPASSWORD`). An
  address without a password works with `~/.pgpass` or a `PGPASSWORD` of your own.
- Next to it: a **manifest** (table row counts, each organization's audit log head hash, the migrations applied; no
  row content) and a **checksum file**. Files are created with mode 600 in a directory with mode 700.
- Needs `pg_dump` of at least the server's major version, `gpg`, `node`, and the hub built (`npm run build`).
  `PG_TOOLS_IMAGE=docker.io/library/postgres:17-alpine` runs `pg_dump` from that image instead.
- With Compose: run it on the host with `DATABASE_URL` pointing at the `db` service (publish it temporarily on
  `127.0.0.1`, or run the script in a container on the compose network).
- Schedule it (cron, a systemd timer, a CI schedule) at least daily, and copy the files off the host (object storage
  with its own access control). A backup on the same disk as the database is not a backup.

### Retention and expiry

`backup.sh` deletes backups in its directory older than `BACKUP_RETENTION_DAYS` (default 30). Copies elsewhere need
their own expiry rule (an object-storage lifecycle rule with the same number of days). Until a backup expires it
still holds everything that was in the database when it was taken, including accounts and organizations deleted
since: this is why the account page and the privacy documents say deletion reaches backups only when they expire.
Neon's own restore window expires on Neon's schedule.

## Restoring, and proving the restore worked

```bash
createdb kirbege_restore          # a new, empty database (or create one in Neon)
RESTORE_DATABASE_URL=postgres://.../kirbege_restore BACKUP_PASSPHRASE_FILE=/secure/backup.pass \
HUB_ENCRYPTION_KEY=... scripts/backup/restore.sh /var/backups/kirbege/kirbege-<time>.dump.gpg
```

`restore.sh`:

1. checks the checksum file;
2. refuses a target database that already has tables (restore into a new one; never over the live one);
3. creates the `hub_app` role if the server has never had it;
4. decrypts (gpg refuses a wrong passphrase or a changed file) and runs `pg_restore --single-transaction
   --exit-on-error`, so a failure leaves the target empty;
5. runs `verify-restore --expect <manifest>`, which checks: every table's row count against the manifest; every
   organization's audit hash chain from its first entry, and its head hash against the manifest; row-level security
   and a policy on every table the tenant role can touch; the tenant role's privileges; the migrations; and, with
   `HUB_ENCRYPTION_KEY` set, that every stored credential decrypts.

It exits 0 only when all of that passed. Then point a hub at the restored database (it applies any newer migrations
at start), check `/healthz` and sign in, and only then switch `DATABASE_URL` over.

### What "tested" means here

- **Automated:** the `backup-drill` CI job (GitLab and GitHub) seeds a hub on Postgres 17 (an organization, an
  uploaded report, findings, an encrypted Slack webhook, audit entries), runs `backup.sh`, checks the file holds no
  readable table name, email or webhook, runs `restore.sh` into a new database, requires `verify-restore` to pass,
  starts the hub on the restored database and reads the old runs with the old API token. It also checks that a
  changed backup, a wrong passphrase and a non-empty target are refused and leave the target empty, and that expired
  backups are deleted. `apps/hub/test/backup-restore.test.ts` also checks, on every test run, that `verify-restore`
  detects missing rows, an altered audit entry, row-level security turned off and the wrong key.
- **Manual drill:** restore the latest real backup into a scratch database at least monthly, and record the date,
  the backup's age, the time the restore took and the result. A backup command that exits 0 is not evidence that
  the backup can be restored.
- **Not yet done:** a recorded restore of a hosted (Neon) backup or point-in-time restore.

## Recovery objectives

These are **targets for an operator to adopt**, not commitments made to customers. No service level for recovery
is offered today.

| | Self-hosted with daily `backup.sh` | Hosted (Neon) |
|---|---|---|
| Recovery point (data that can be lost) | up to 24 hours (the backup interval) | Neon's point-in-time window allows less; to be recorded once the plan is chosen |
| Recovery time | the restore drill's measured time, plus switching `DATABASE_URL` (minutes for small databases) | to be measured with a first Neon restore drill |

## Recovering from an accidental deletion

Deletions in the hub are immediate and final: there is no undo and no soft delete.

- **A finding's status, a member removed, a setting changed:** not a deletion of data; change it back in the hub.
  The audit log shows what it was.
- **An organization deleted:** restore the latest backup from before the deletion into a **scratch** database
  (`restore.sh`), run a hub against it locally (local mode, no `HUB_REMOTE_ACCESS`), and have the owner export the
  organization (Settings → Data → Export everything). Bringing the organization back into the live database is a manual
  copy of its rows by an operator; there is no import tool. Do **not** restore the whole backup over production:
  that would undo every other organization's work since the backup.
- **An account deleted:** treated as final (it is a person's erasure request). A restore is not used to bring it back.
- **Data lost from the live database (corruption, a bad migration, a provider incident):** restore the latest
  backup (or Neon point-in-time) into a new database, verify it, switch `DATABASE_URL`. Then **re-apply erasures**:
  accounts and organizations deleted after the backup was taken come back with it. The hub logs each deletion with
  the account's or organization's id (`account deleted`, `user`; `organization deleted`, `org`); delete those again
  in the restored database before opening it to users. Logs are kept only as long as the host keeps them (Render's
  log retention), which is a limit on this step.

## Credential compromise

| What may have leaked | Do at once | Then |
|---|---|---|
| The database or a backup, **without** the encryption key | Nothing stored there is usable as-is: API tokens, sessions and sign-in links are hashes; credentials are encrypted. Emails, findings and customer data are exposed: follow the operator's incident response plan. | Rotate the backup passphrase if a backup leaked. |
| `HUB_ENCRYPTION_KEY` (the environment, the host) | Treat stored Slack webhooks and Stripe connections as exposed: admins revoke and re-add each webhook in Slack, disconnect and reconnect Stripe (Settings). | Rotate the key (`KEY_MANAGEMENT.md`). Rotate every other secret in the same environment (mailer, sign-in providers, WorkOS, database password). |
| A hub API token | An admin revokes it (Settings → API access). | Create a new one for the CI that used it. |
| A session or a member's email account | The person uses "Sign out everywhere" (Account), or an admin removes them. | Organizations can require passkeys or single sign-on (Settings → Security). |
| The database password | Change it at the provider, update `DATABASE_URL`, restart. | |
| The backup passphrase | Generate a new one; new backups use it. | Old backups remain readable with the old passphrase until they expire: destroy them early if the backups themselves may have leaked. |

## Removing personal information from a retained record

Comments: an admin uses "Remove text" on the finding's page (audited, tested). Status notes: change the status with a
new note. Sign-off notes and review notes cannot be edited in the hub; an operator does it directly, in one
transaction, recording why:

```sql
begin;
update period_signoffs set note = '[removed: personal information]' where id = '<id>';
-- or: update usage_anomalies set review_note = '[removed: personal information]' where id = '<id>';
commit;
```

Note it in the organization's records (the operator's ticket). The text remains in backups until they expire.
