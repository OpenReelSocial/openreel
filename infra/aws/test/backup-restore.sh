#!/usr/bin/env bash
# Exercises infra/aws/scripts/backup.sh and restore.sh end to end on this
# machine, without AWS: the scripts run unmodified against a throwaway
# Compose project (backup-restore.compose.yaml) with BACKUP_DIR in place of
# the S3 bucket. Needs docker (with Compose), curl, jq, and openssl.
#
#   infra/aws/test/backup-restore.sh
#
# 1. Start PLC, a PDS, and Postgres; create an account, a post with a blob,
#    and an AppView row.
# 2. Back up, and check the backup's contents and file modes.
# 3. Write more (a second post and row), so a restore has something to undo.
# 4. Try restores that must fail without changing anything: a missing
#    backup, a missing file, a truncated dump, a truncated archive, an
#    invalid manifest, and a backup of another host.
# 5. Restore for real; sign in again, and check the post, its blob, the DID,
#    and the AppView row are back and the later writes are gone.
#
# Everything it creates is removed on exit, also on failure.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
scripts="$here/../scripts"
for tool in docker curl jq openssl; do
  command -v "$tool" >/dev/null || { echo "error: $tool not found" >&2; exit 1; }
done

work="$(mktemp -d "${TMPDIR:-/tmp}/openreel-backup-test.XXXXXX")"
project="openreel-backup-test-$(basename "$work" | sed 's/.*\.//' | tr 'A-Z' 'a-z')"
host="$work/host"
backups="$work/backups"
mkdir -p "$host" "$backups"

compose() { (cd "$host" && docker compose "$@"); }
cleanup() {
  status=$?
  if [[ $status -ne 0 && -d "$host" ]]; then
    compose ps -a || true
    compose logs --tail 30 || true
  fi
  compose --profile tools down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

step() { printf '\n### %s\n' "$*"; }
pass() { printf 'ok   %s\n' "$*"; }
die() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

# --- the stand-in host ---------------------------------------------------------

cp "$here/backup-restore.compose.yaml" "$host/compose.yaml"
rotation_key="$(openssl ecparam -name secp256k1 -genkey -noout -outform DER |
  tail -c +8 | head -c 32 | od -An -tx1 | tr -d ' \n')"
cat >"$host/.env" <<EOF
COMPOSE_PROJECT_NAME=$project
PDS_HOSTNAME=localhost
IMAGE_TAG=backup-test
POSTGRES_PASSWORD=$(openssl rand -hex 16)
PLC_DB_PASSWORD=$(openssl rand -hex 16)
PDS_JWT_SECRET=$(openssl rand -hex 16)
PDS_ADMIN_PASSWORD=$(openssl rand -hex 16)
PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX=$rotation_key
EOF

step "Starting the stand-in host ($project)"
compose up -d --wait --wait-timeout 600

pds_url() { echo "http://$(compose port pds 3000)"; }
plc_url() { echo "http://$(compose port plc 8080)"; }
xrpc() { curl -fsS "$(pds_url)/xrpc/$1" "${@:2}"; }
psql_appview() { compose exec -T postgres psql -U openreel -d openreel -tAq -c "$1"; }

# --- data to protect -----------------------------------------------------------

step "Creating an account, a post with a blob, and an AppView row"
handle="alice.pds.example.com"
password="$(openssl rand -hex 12)"
session="$(xrpc com.atproto.server.createAccount -H 'content-type: application/json' \
  -d "$(jq -n --arg h "$handle" --arg p "$password" \
    '{handle: $h, email: "alice@example.com", password: $p}')")"
did="$(jq -r .did <<<"$session")"
jwt="$(jq -r .accessJwt <<<"$session")"
[[ "$did" == did:plc:* ]] || die "createAccount returned no DID"

head -c 4096 /dev/urandom >"$work/blob.bin"
blob="$(xrpc com.atproto.repo.uploadBlob -H "authorization: Bearer $jwt" \
  -H 'content-type: video/mp4' --data-binary "@$work/blob.bin" | jq .blob)"
blob_cid="$(jq -r '.ref["$link"]' <<<"$blob")"

create_post() {
  xrpc com.atproto.repo.createRecord -H "authorization: Bearer $jwt" \
    -H 'content-type: application/json' \
    -d "$(jq -n --arg did "$did" --arg caption "$1" --argjson blob "$blob" \
      '{repo: $did, collection: "social.openreel.video.post", validate: false,
        record: {"$type": "social.openreel.video.post", caption: $caption, video: $blob,
                 createdAt: (now | todate)}}')" | jq -r .uri
}
post_rkey() { echo "${1##*/}"; }
get_post() {
  curl -sS -o /dev/null -w '%{http_code}' "$(pds_url)/xrpc/com.atproto.repo.getRecord?repo=$did&collection=social.openreel.video.post&rkey=$1"
}

kept_uri="$(create_post 'kept by the backup')"
psql_appview "create table backup_probe (note text primary key); insert into backup_probe values ('before backup');"
pass "account $did, post $kept_uri, blob $blob_cid"

# --- backup --------------------------------------------------------------------

step "Running backup.sh"
OPENREEL_DIR="$host" BACKUP_DIR="$backups" BACKUP_PREFIX=test/good bash "$scripts/backup.sh"
good="$backups/test/good"

step "Checking the backup"
for file in manifest.json plc.dump postgres.dump pds.tar; do
  [[ -s "$good/$file" ]] || die "backup has no $file"
done
jq -e '.hostname == "localhost" and .sha == "backup-test" and (.takenAt | length > 0)
  and .files == ["pds.tar", "plc.dump", "postgres.dump"]' "$good/manifest.json" >/dev/null ||
  die "unexpected manifest: $(cat "$good/manifest.json")"
pass "manifest names the host, commit, time, and files"
tar -tf "$good/pds.tar" >"$work/pds.list"
grep -qx './account.sqlite' "$work/pds.list" || die "pds.tar has no account.sqlite"
grep -q "^./blocks/$did/" "$work/pds.list" || die "pds.tar has no blobs for $did"
pass "pds.tar holds the account database and the account's blobs"
dump_list() { compose run --rm --no-deps -T --entrypoint pg_restore postgres --list <"$good/$1"; }
dump_list postgres.dump | grep -q 'TABLE DATA public backup_probe' || die "postgres.dump lacks backup_probe"
dump_list plc.dump | grep -q 'TABLE DATA' || die "plc.dump holds no data"
pass "both dumps are readable pg_dump archives with data"
[[ "$(stat -c %a "$good")" == 700 ]] || die "backup directory is not owner-only"
for file in "$good"/*; do
  [[ "$(stat -c %a "$file")" == 600 ]] || die "$(basename "$file") is not owner-only"
done
pass "backup files are owner-only (they hold account signing keys)"
running="$(compose ps --status running --services | sort | tr '\n' ' ')"
for service in pds plc appview feedgen media admin event-consumer; do
  [[ " $running " == *" $service "* ]] || die "$service did not restart after the backup"
done
pass "every writer runs again after the backup"
if OPENREEL_DIR="$host" BACKUP_DIR="$backups" BACKUP_PREFIX=test/good \
  bash "$scripts/backup.sh" >/dev/null 2>&1; then
  die "backup.sh overwrote an existing backup"
fi
pass "backup.sh refuses to overwrite an existing backup"

# --- later writes, which a restore must undo ---------------------------------------

later_uri="$(create_post 'written after the backup')"
psql_appview "insert into backup_probe values ('after backup');"
[[ "$(get_post "$(post_rkey "$later_uri")")" == 200 ]] || die "later post not readable"

unchanged() {
  [[ "$(get_post "$(post_rkey "$later_uri")")" == 200 ]] || die "$1: the later post is gone"
  [[ "$(psql_appview "select count(*) from backup_probe")" == 2 ]] || die "$1: AppView rows changed"
}

# --- restores that must fail ---------------------------------------------------

make_variant() {
  rm -rf "$backups/test/$1"
  cp -a "$good" "$backups/test/$1"
  echo "$backups/test/$1"
}
refused() {
  local name=$1
  if OPENREEL_DIR="$host" BACKUP_DIR="$backups" BACKUP_PREFIX="test/$name" \
    RESTORE_STAGING_DIR="$work" bash "$scripts/restore.sh" >"$work/restore-$name.log" 2>&1; then
    die "restore.sh accepted the $name backup"
  fi
  grep -q 'nothing on this host was changed' "$work/restore-$name.log" ||
    die "restore.sh failed on the $name backup without saying nothing changed: $(tail -5 "$work/restore-$name.log")"
  unchanged "$name"
  pass "refuses the $name backup and leaves the data alone"
}

step "Restores that must fail without changing anything"
refused does-not-exist
rm "$(make_variant missing-file)/pds.tar"
refused missing-file
dir="$(make_variant truncated-dump)"
head -c "$(($(stat -c %s "$good/postgres.dump") / 2))" "$good/postgres.dump" >"$dir/postgres.dump"
refused truncated-dump
dir="$(make_variant truncated-archive)"
head -c "$(($(stat -c %s "$good/pds.tar") / 2))" "$good/pds.tar" >"$dir/pds.tar"
refused truncated-archive
dir="$(make_variant invalid-manifest)"
echo 'not json' >"$dir/manifest.json"
refused invalid-manifest
dir="$(make_variant other-host)"
jq '.hostname = "elsewhere.example.com"' "$good/manifest.json" >"$dir/manifest.json"
refused other-host
if find "$work" -maxdepth 1 -name 'openreel-restore.*' | grep -q .; then
  die "restore.sh left a staging directory behind"
fi
pass "restore.sh removes its staging directory"

# --- the real restore --------------------------------------------------------------

step "Running restore.sh"
OPENREEL_DIR="$host" BACKUP_DIR="$backups" BACKUP_PREFIX=test/good RESTORE_STAGING_DIR="$work" \
  bash "$scripts/restore.sh"

step "Checking the restored data"
signed_in="$(xrpc com.atproto.server.createSession -H 'content-type: application/json' \
  -d "$(jq -n --arg h "$handle" --arg p "$password" '{identifier: $h, password: $p}')")"
[[ "$(jq -r .did <<<"$signed_in")" == "$did" ]] || die "cannot sign in after the restore"
pass "the account signs in with its password"
caption="$(curl -fsS "$(pds_url)/xrpc/com.atproto.repo.getRecord?repo=$did&collection=social.openreel.video.post&rkey=$(post_rkey "$kept_uri")" | jq -r .value.caption)"
[[ "$caption" == 'kept by the backup' ]] || die "the backed-up post is missing"
pass "the backed-up post is back"
[[ "$(get_post "$(post_rkey "$later_uri")")" != 200 ]] || die "the post written after the backup survived"
pass "the post written after the backup is gone"
curl -fsS "$(pds_url)/xrpc/com.atproto.sync.getBlob?did=$did&cid=$blob_cid" -o "$work/blob.out"
cmp -s "$work/blob.bin" "$work/blob.out" || die "the blob differs after the restore"
pass "the post's blob is back, byte for byte"
[[ "$(curl -fsS "$(plc_url)/$did" | jq -r .id)" == "$did" ]] || die "PLC does not resolve $did"
pass "the PLC directory resolves the DID"
[[ "$(psql_appview "select string_agg(note, ',') from backup_probe")" == 'before backup' ]] ||
  die "the AppView database does not match the backup"
pass "the AppView database matches the backup"

step "Backup and restore verified"
