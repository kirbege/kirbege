#!/usr/bin/env bash
# Encrypted backup of the hub's Postgres database (docs/security/BACKUP_AND_RECOVERY.md).
#
#   DATABASE_URL=postgres://... BACKUP_PASSPHRASE_FILE=/secure/backup.pass scripts/backup/backup.sh /backups
#
# Writes, in the output directory (created with mode 700):
#   kirbege-<UTC time>.dump.gpg       pg_dump custom format, encrypted with gpg (AES-256, integrity-protected),
#                                         streamed: the unencrypted dump never touches the disk;
#   kirbege-<UTC time>.manifest.json  table row counts and audit log heads, for verify-restore (no row content);
#   kirbege-<UTC time>.sha256         checksums of both.
# Then deletes backups older than BACKUP_RETENTION_DAYS (default 30) from that directory.
#
# The database password is taken out of DATABASE_URL and given to pg_dump in the environment (PGPASSWORD), never on
# its command line, which other users of the machine can read (connection.sh).
#
# A backup is not tested until it has been restored: run restore.sh into a scratch database and verify-restore
# (restore-drill in the docs) on a schedule.
#
# Optional: PG_TOOLS_IMAGE=docker.io/library/postgres:17-alpine runs pg_dump from that image (with --network host)
# when pg_dump is not installed; its major version must be at least the server's. HUB_DIR: the hub's directory
# (default: apps/hub next to this script), for the manifest.
set -euo pipefail
umask 077

out=${1:?usage: backup.sh <output-directory>}
: "${DATABASE_URL:?set DATABASE_URL}"
: "${BACKUP_PASSPHRASE_FILE:?set BACKUP_PASSPHRASE_FILE to a file holding the backup passphrase}"
[ -r "$BACKUP_PASSPHRASE_FILE" ] || { echo "cannot read BACKUP_PASSPHRASE_FILE" >&2; exit 2; }
[ "$(wc -c < "$BACKUP_PASSPHRASE_FILE")" -ge 20 ] || { echo "the backup passphrase must be at least 20 characters" >&2; exit 2; }
retention=${BACKUP_RETENTION_DAYS:-30}
[[ "$retention" =~ ^[0-9]+$ ]] && [ "$retention" -ge 1 ] || { echo "BACKUP_RETENTION_DAYS must be a whole number of days, at least 1" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
hub=${HUB_DIR:-$here/../../apps/hub}
. "$here/connection.sh"
split_connection "$DATABASE_URL"

pg() {
  if [ -n "${PG_TOOLS_IMAGE:-}" ]; then docker run --rm -i --network host -e PGPASSWORD "$PG_TOOLS_IMAGE" "$@"; else "$@"; fi
}

mkdir -p "$out"
chmod 700 "$out"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
base="$out/kirbege-$stamp"

# The manifest first: a backup taken while uploads arrive may hold a few more rows than it (verify-restore reports
# the difference). Take backups from a replica or in a quiet moment for an exact match.
DATABASE_URL="$DATABASE_URL" node "$hub/dist/verify-restore.js" --manifest "$base.manifest.json" >/dev/null

# --no-owner: the restoring role owns the tables, as the hub's own role does. Privileges (hub_app grants) are kept.
pg pg_dump --format=custom --no-owner --dbname="$PG_ADDRESS" \
  | gpg --batch --yes --quiet --symmetric --cipher-algo AES256 --s2k-digest-algo SHA512 --s2k-count 65011712 \
        --force-mdc --passphrase-file "$BACKUP_PASSPHRASE_FILE" --output "$base.dump.gpg"
[ -s "$base.dump.gpg" ] || { echo "backup is empty" >&2; exit 1; }

(cd "$out" && sha256sum "$(basename "$base.dump.gpg")" "$(basename "$base.manifest.json")" > "$(basename "$base.sha256")")
echo "backup written: $base.dump.gpg ($(wc -c < "$base.dump.gpg") bytes)"

# Retention: backups past it are deleted (all three files of each).
find "$out" -maxdepth 1 -type f -name 'kirbege-*' -mtime +"$retention" -print -delete | sed 's/^/expired: /'
