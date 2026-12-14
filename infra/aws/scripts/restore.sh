#!/usr/bin/env bash
# Restores a backup taken by backup.sh (#111). Runs as root on the host,
# started by `make aws-restore` (infra/scripts/host-run.sh) through SSM.
#
# DESTRUCTIVE: replaces every account, post, PLC operation, and index row on
# this host with the backup's. The host must have been deployed at least once
# (deploy.sh writes compose.yaml and .env), with the same secrets as the host
# the backup came from (infra/scripts/import-secrets.sh) and the same
# PDS_HOSTNAME, which every DID document names.
#
# Steps: download the whole backup and check it (manifest, hostname, and that
# each dump and the archive read through to the end), and only then remove
# the stack and its volumes, restore the two databases and the PDS volume,
# migrate (ADR-0003), and start everything. A missing, truncated, or foreign
# backup therefore fails before anything on the host changes. The download
# needs free disk for one copy of the backup, under RESTORE_STAGING_DIR.
#
# With BACKUP_DIR set instead of BACKUP_BUCKET, the backup is read from
# $BACKUP_DIR/$BACKUP_PREFIX/ on this machine (see backup.sh).
: "${BACKUP_PREFIX:?key prefix of the backup to restore}"
BACKUP_DIR="${BACKUP_DIR:-}"
[[ -n "$BACKUP_DIR" ]] || : "${BACKUP_BUCKET:?S3 bucket, the BackupBucket stack output}"
OPENREEL_DIR="${OPENREEL_DIR:-/srv/openreel}"
RESTORE_STAGING_DIR="${RESTORE_STAGING_DIR:-/var/tmp}"

set -euo pipefail

files=(manifest.json plc.dump postgres.dump pds.tar)

step() { printf '\n==> %s\n' "$*"; }
fail() {
  echo "error: $*" >&2
  echo "error: nothing on this host was changed." >&2
  exit 1
}

cd "$OPENREEL_DIR"
[[ -f compose.yaml && -f .env ]] || {
  echo "error: no deployment in $OPENREEL_DIR; run the deploy workflow once first" >&2
  exit 1
}
if [[ -n "$BACKUP_DIR" ]]; then
  src="$BACKUP_DIR/$BACKUP_PREFIX"
  download() { cat "$src/$1"; }
else
  src="s3://$BACKUP_BUCKET/$BACKUP_PREFIX"
  download() { aws s3 cp --only-show-errors "$src/$1" -; }
fi

step "Downloading $src/"
umask 077
stage="$(mktemp -d "$RESTORE_STAGING_DIR/openreel-restore.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
for file in "${files[@]}"; do
  download "$file" >"$stage/$file" || fail "cannot read $src/$file"
done

step "Checking the backup"
manifest="$stage/manifest.json"
jq -e '(.hostname | type == "string") and (.files | type == "array")' "$manifest" >/dev/null 2>&1 ||
  fail "$src/manifest.json is not a backup.sh manifest"
for file in "${files[@]:1}"; do
  jq -e --arg f "$file" '.files | index($f)' "$manifest" >/dev/null ||
    fail "the manifest does not list $file"
done
backup_hostname="$(jq -r .hostname "$manifest")"
hostname="$(sed -n 's/^PDS_HOSTNAME=//p' .env)"
if [[ "$backup_hostname" != "$hostname" ]]; then
  echo "error: the backup is of $backup_hostname but this host is $hostname." >&2
  echo "error: DID documents name the PDS hostname, so accounts would not resolve." >&2
  fail "refusing a backup of another host"
fi
jq . "$manifest"
# Reading each dump through to the end catches a truncated or corrupt file;
# the database image's own pg_restore reads it, and writes nothing.
for pair in plc-db:plc.dump postgres:postgres.dump; do
  docker compose run --rm --no-deps -T --entrypoint pg_restore "${pair%%:*}" --file=/dev/null \
    <"$stage/${pair#*:}" || fail "${pair#*:} is not a readable pg_dump archive"
done
tar -tf "$stage/pds.tar" >"$stage/pds.list" || fail "pds.tar is not a readable tar archive"
grep -qx './account.sqlite' "$stage/pds.list" || fail "pds.tar has no account.sqlite"

step "Removing the stack and its volumes"
docker compose --profile tools down --volumes --remove-orphans

step "Starting the databases"
docker compose up -d --wait postgres plc-db

step "Restoring the PLC database"
docker compose exec -T plc-db pg_restore -U plc -d plc --no-owner --exit-on-error <"$stage/plc.dump"

step "Restoring the AppView database"
docker compose exec -T postgres pg_restore -U openreel -d openreel --no-owner --exit-on-error \
  <"$stage/postgres.dump"

step "Restoring the PDS data volume"
docker compose run --rm --no-deps -T --entrypoint tar pds -C /pds -xpf - <"$stage/pds.tar"

step "Migrating"
docker compose run --rm migrate

step "Starting"
docker compose up -d --remove-orphans --wait --wait-timeout 300 || {
  docker compose ps
  docker compose logs --tail 50
  exit 1
}
docker compose ps
step "Restored $src/"
