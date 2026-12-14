#!/usr/bin/env bash
# Restores an encrypted backup (backup.sh) into an EMPTY database, then checks it (docs/security/BACKUP_AND_RECOVERY.md).
#
#   RESTORE_DATABASE_URL=postgres://.../scratch BACKUP_PASSPHRASE_FILE=/secure/backup.pass \
#     scripts/backup/restore.sh /backups/kirbege-20261208T030000Z.dump.gpg
#
# Refuses a database that already has tables: restore into a new one, check it, then point the hub at it. Checks the
# file's checksum, decrypts (gpg refuses a file that was changed), restores, and runs verify-restore against the
# manifest saved with the backup. With HUB_ENCRYPTION_KEY set, also checks that every stored credential decrypts.
# Exit 0 only when every check passed.
#
# The database password is taken out of RESTORE_DATABASE_URL and given to psql and pg_restore in the environment
# (PGPASSWORD), never on their command lines, which other users of the machine can read (connection.sh).
set -euo pipefail
umask 077

file=${1:?usage: restore.sh <backup.dump.gpg>}
: "${RESTORE_DATABASE_URL:?set RESTORE_DATABASE_URL to an empty database}"
: "${BACKUP_PASSPHRASE_FILE:?set BACKUP_PASSPHRASE_FILE}"
here=$(cd "$(dirname "$0")" && pwd)
hub=${HUB_DIR:-$here/../../apps/hub}
base=${file%.dump.gpg}
. "$here/connection.sh"
split_connection "$RESTORE_DATABASE_URL"

pg() {
  if [ -n "${PG_TOOLS_IMAGE:-}" ]; then docker run --rm -i --network host -e PGPASSWORD "$PG_TOOLS_IMAGE" "$@"; else "$@"; fi
}

if [ -f "$base.sha256" ]; then
  (cd "$(dirname "$file")" && sha256sum --quiet --check "$(basename "$base.sha256")") || { echo "checksum mismatch: the backup files were changed" >&2; exit 1; }
else
  echo "warning: no checksum file next to the backup" >&2
fi

tables=$(pg psql --no-psqlrc --tuples-only --no-align --dbname="$PG_ADDRESS" -c "select count(*) from pg_tables where schemaname = 'public'")
[ "$tables" = "0" ] || { echo "the target database is not empty ($tables tables): restore into a new database" >&2; exit 1; }

# The hub's tenant role belongs to the server, not the database: create it if this server has never had it.
pg psql --no-psqlrc --quiet --set ON_ERROR_STOP=1 --dbname="$PG_ADDRESS" <<'SQL'
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'hub_app') then create role hub_app nologin; end if;
end $$;
grant hub_app to current_user;
SQL

# Decrypt to a pipe; gpg exits non-zero on a wrong passphrase or a changed file, and pipefail stops the restore.
gpg --batch --quiet --decrypt --passphrase-file "$BACKUP_PASSPHRASE_FILE" "$file" \
  | pg pg_restore --no-owner --exit-on-error --single-transaction --dbname="$PG_ADDRESS"

if [ -f "$base.manifest.json" ]; then
  DATABASE_URL="$RESTORE_DATABASE_URL" node "$hub/dist/verify-restore.js" --expect "$base.manifest.json"
else
  echo "no manifest next to the backup: restored, but not verified" >&2
  exit 1
fi
