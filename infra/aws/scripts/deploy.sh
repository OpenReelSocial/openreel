#!/usr/bin/env bash
# Deploys one commit to the AWS host (ADR-0007). Runs as root on the host,
# started by .github/workflows/deploy-aws.yml through SSM Run Command, which
# downloads this file from the same commit first.
#
#   1. Fetch the commit's deployment files from GitHub (the repository is
#      public; files are pinned by commit SHA).
#   2. Render .env from SSM Parameter Store plus the non-secret settings below.
#   3. Make sure nginx serves TLS, obtaining a certificate on the first run.
#   4. Pull the commit's images from ECR, migrate (ADR-0003), restart, and wait
#      until every container is healthy.
#
# Never prints secret values. Settings come from the environment:
: "${OPENREEL_SHA:?commit to deploy}"
: "${OPENREEL_REPO:?owner/name on GitHub}"
: "${REGISTRY:?ECR registry, <account>.dkr.ecr.<region>.amazonaws.com}"
: "${IMAGE_PREFIX:?image prefix; images are <prefix>-<service>}"
: "${AWS_REGION:?region of ECR and Parameter Store}"
: "${PARAMETER_PATH:?Parameter Store path holding the secrets, e.g. /openreel/dev}"
: "${PDS_HOSTNAME:?public hostname; must match infra/aws/nginx/openreel.conf}"
: "${PDS_SERVICE_HANDLE_DOMAINS:?handle suffix, e.g. .dev.openreel.social}"
MEDIA_STORE="${MEDIA_STORE:-fs}"
MEDIA_S3_BUCKET="${MEDIA_S3_BUCKET:-}"
MEDIA_CLOUDFRONT_DISTRIBUTION_ID="${MEDIA_CLOUDFRONT_DISTRIBUTION_ID:-}"
MEDIA_PUBLIC_URL="${MEDIA_PUBLIC_URL:-}"
# Optional: hostname of the second PDS (ADR-0008), e.g. pds2.dev.openreel.social.
# Its A record must point here; without it only the first PDS runs.
PDS2_HOSTNAME="${PDS2_HOSTNAME:-}"
# Optional: Let's Encrypt expiry notices.
ACME_EMAIL="${ACME_EMAIL:-}"

set -euo pipefail

dir=/srv/openreel
secret_keys=(POSTGRES_PASSWORD PLC_DB_PASSWORD PDS_JWT_SECRET PDS_ADMIN_PASSWORD
  PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX)
[[ -n "$PDS2_HOSTNAME" ]] &&
  secret_keys+=(PDS2_JWT_SECRET PDS2_ADMIN_PASSWORD PDS2_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX)

step() { printf '\n==> %s\n' "$*"; }

install -d -m 700 "$dir"
cd "$dir"

step "Fetching deployment files for $OPENREEL_SHA"
raw="https://raw.githubusercontent.com/$OPENREEL_REPO/$OPENREEL_SHA"
fetch() { curl -fsSL --retry 3 "$raw/$1" -o "$2"; }
fetch infra/dev-server/compose.yaml compose.yaml
fetch services/media/cdn.conf media-cdn.conf
fetch infra/aws/nginx/bootstrap.conf nginx-bootstrap.conf
fetch infra/aws/nginx/openreel.conf nginx-openreel.conf
fetch infra/aws/nginx/openreel-pds2.conf nginx-openreel-pds2.conf
fetch infra/aws/nginx/openreel-mod.conf nginx-openreel-mod.conf
fetch infra/aws/nginx/openreel-plc.conf nginx-openreel-plc.conf

step "Rendering .env from $PARAMETER_PATH"
umask 077
env_tmp="$(mktemp "$dir/.env.XXXXXX")"
# Optional Compose services to run (pds2, ozone), written once below.
profiles=()
trap 'rm -f "$env_tmp"' EXIT
{
  echo "# Written by infra/aws/scripts/deploy.sh on every deploy; edits are lost."
  echo "# Secrets come from SSM Parameter Store under $PARAMETER_PATH."
  echo "PDS_HOSTNAME=$PDS_HOSTNAME"
  echo "PDS_SERVICE_HANDLE_DOMAINS=$PDS_SERVICE_HANDLE_DOMAINS"
  echo "PDS_INVITE_REQUIRED=true"
  echo "IMAGE_PREFIX=$IMAGE_PREFIX"
  echo "IMAGE_TAG=$OPENREEL_SHA"
  echo "AWS_REGION=$AWS_REGION"
  echo "MEDIA_STORE=$MEDIA_STORE"
  echo "MEDIA_S3_BUCKET=$MEDIA_S3_BUCKET"
  echo "MEDIA_CLOUDFRONT_DISTRIBUTION_ID=$MEDIA_CLOUDFRONT_DISTRIBUTION_ID"
  [[ -n "$MEDIA_PUBLIC_URL" ]] && echo "MEDIA_PUBLIC_URL=$MEDIA_PUBLIC_URL"
  if [[ -n "$PDS2_HOSTNAME" ]]; then
    echo "PDS2_HOSTNAME=$PDS2_HOSTNAME"
    profiles+=(pds2)
    echo "PDS_ALIASES=https://$PDS_HOSTNAME=http://pds:3000,https://$PDS2_HOSTNAME=http://pds2:3000"
  fi
  # Values are hex (infra/scripts/init-secrets.sh), so they need no quoting.
  aws ssm get-parameters-by-path --path "$PARAMETER_PATH" --with-decryption \
    --region "$AWS_REGION" --query 'Parameters[].[Name,Value]' --output text |
    while IFS=$'\t' read -r name value; do
      printf '%s=%s\n' "${name##*/}" "$value"
    done
} >"$env_tmp"
for key in "${secret_keys[@]}"; do
  grep -qE "^${key}=.+" "$env_tmp" || {
    echo "error: $PARAMETER_PATH/$key is missing; run infra/scripts/init-secrets.sh" >&2
    exit 1
  }
done
# Ozone (ADR-0009) runs once its signing key exists; the PDS then forwards
# reports to it. Until then reports are refused, as before.
if grep -qE '^OZONE_SIGNING_KEY_HEX=.+' "$env_tmp"; then
  profiles+=(ozone)
  # The classifier (ADR-0013) records its outcomes in Ozone, so it runs with
  # it. A CLASSIFIER=off parameter stops it (it fails closed: unscanned videos
  # get no 'safe').
  if grep -qE '^CLASSIFIER=off$' "$env_tmp"; then
    echo "warning: CLASSIFIER=off; new videos are not scanned." >&2
  else
    profiles+=(classifier)
  fi
  {
    echo "PDS_REPORT_SERVICE_URL=http://ozone:3000"
    echo "PDS_REPORT_SERVICE_DID=did:web:mod.$PDS_HOSTNAME"
  } >>"$env_tmp"
else
  echo "warning: no $PARAMETER_PATH/OZONE_SIGNING_KEY_HEX; reports stay off (infra/scripts/init-secrets.sh)." >&2
fi
if ((${#profiles[@]})); then
  (IFS=,; echo "COMPOSE_PROFILES=${profiles[*]}") >>"$env_tmp"
fi
mv "$env_tmp" .env
trap - EXIT
umask 022

step "Configuring nginx for $PDS_HOSTNAME"
site=/etc/nginx/sites-available/openreel
install -d /var/www/certbot
ln -sf "$site" /etc/nginx/sites-enabled/openreel
rm -f /etc/nginx/sites-enabled/default
tls_ready=true
contact=(--register-unsafely-without-email)
[[ -n "$ACME_EMAIL" ]] && contact=(-m "$ACME_EMAIL")
if [[ ! -f "/etc/letsencrypt/live/$PDS_HOSTNAME/fullchain.pem" ]]; then
  install -m 644 nginx-bootstrap.conf "$site"
  nginx -t
  systemctl reload-or-restart nginx
  # Fails until the A record for $PDS_HOSTNAME points at this host.
  if certbot certonly --webroot -w /var/www/certbot -d "$PDS_HOSTNAME" \
    --non-interactive --agree-tos "${contact[@]}"; then
    # certbot's timer renews through the same webroot; reload to pick it up.
    install -d /etc/letsencrypt/renewal-hooks/deploy
    printf '#!/bin/sh\nsystemctl reload nginx\n' >/etc/letsencrypt/renewal-hooks/deploy/reload-nginx
    chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
  else
    tls_ready=false
    echo "warning: no certificate for $PDS_HOSTNAME yet (is DNS pointing here?)." >&2
    echo "warning: serving only the ACME challenge; redeploy once DNS resolves." >&2
  fi
fi
if [[ "$tls_ready" == true ]]; then
  install -m 644 nginx-openreel.conf "$site"
  nginx -t
  systemctl reload-or-restart nginx
fi

if [[ -n "$PDS2_HOSTNAME" && "$tls_ready" == true ]]; then
  step "Configuring nginx for $PDS2_HOSTNAME"
  site2=/etc/nginx/sites-available/openreel-pds2
  if [[ ! -f "/etc/letsencrypt/live/$PDS2_HOSTNAME/fullchain.pem" ]]; then
    # Port 80 (the ACME webroot) is the default server, so this works before
    # the pds2 site exists. Fails until the A record points at this host.
    certbot certonly --webroot -w /var/www/certbot -d "$PDS2_HOSTNAME" \
      --non-interactive --agree-tos "${contact[@]}" ||
      echo "warning: no certificate for $PDS2_HOSTNAME yet (is DNS pointing here?)." >&2
  fi
  if [[ -f "/etc/letsencrypt/live/$PDS2_HOSTNAME/fullchain.pem" ]]; then
    sed "s/PDS2_HOSTNAME/$PDS2_HOSTNAME/g" nginx-openreel-pds2.conf >"$site2"
    chmod 644 "$site2"
    ln -sf "$site2" /etc/nginx/sites-enabled/openreel-pds2
    nginx -t
    systemctl reload nginx
  fi
fi

# Ozone's public hostnames (ADR-0009): mod.<host> serves its did:web document,
# label stream, and UI; plc.<host> serves the PLC read-only at an origin root.
# Each needs a DNS record (infra/README.md). Until one resolves it is skipped
# without asking Let's Encrypt, so a missing record costs no failed
# validations. Settings that depend on them are appended to .env below.
mod_ready=false
plc_ready=false
# enable_site <hostname> <site name> <template> <placeholder>: obtains the
# hostname's certificate if needed, then installs and enables its site.
enable_site() {
  local host=$1 name=$2 template=$3 placeholder=$4
  step "Configuring nginx for $host"
  if [[ ! -f "/etc/letsencrypt/live/$host/fullchain.pem" ]]; then
    if ! getent hosts "$host" >/dev/null; then
      echo "warning: $host does not resolve yet; add its DNS record (infra/README.md)." >&2
      return 1
    fi
    certbot certonly --webroot -w /var/www/certbot -d "$host" \
      --non-interactive --agree-tos "${contact[@]}" || {
      echo "warning: no certificate for $host yet (is DNS pointing here?)." >&2
      return 1
    }
  fi
  sed "s/$placeholder/$host/g" "$template" >"/etc/nginx/sites-available/$name"
  chmod 644 "/etc/nginx/sites-available/$name"
  ln -sf "/etc/nginx/sites-available/$name" "/etc/nginx/sites-enabled/$name"
  # Called in an && list, so errexit is off here: check each step.
  if ! nginx -t; then
    rm -f "/etc/nginx/sites-enabled/$name"
    echo "warning: the $name site does not load; left disabled." >&2
    return 1
  fi
  systemctl reload nginx
}
labelers_param=false
grep -qE '^LABELERS=' .env && labelers_param=true
if [[ "$tls_ready" == true && " ${profiles[*]} " == *" ozone "* ]]; then
  enable_site "plc.$PDS_HOSTNAME" openreel-plc nginx-openreel-plc.conf PLC_HOSTNAME &&
    plc_ready=true
  enable_site "mod.$PDS_HOSTNAME" openreel-mod nginx-openreel-mod.conf MOD_HOSTNAME &&
    mod_ready=true
fi
{
  if [[ "$plc_ready" == true ]]; then
    # Ozone resolves DIDs over public HTTPS, hairpinning through this host's
    # address as the relay does (ADR-0008), with its SSRF guard back on.
    echo "OZONE_DID_PLC_URL=https://plc.$PDS_HOSTNAME"
    echo "OZONE_DEV_MODE=false"
  fi
  if [[ "$mod_ready" == true ]]; then
    # The PDS accepts Ozone's service-auth takedowns once it can resolve
    # did:web:mod.<host> to Ozone's signing key.
    echo "PDS_MOD_SERVICE_URL=http://ozone:3000"
    echo "PDS_MOD_SERVICE_DID=did:web:mod.$PDS_HOSTNAME"
    # The AppView subscribes to Ozone's labels (ADR-0009). The key comes from
    # the public did:web document; the stream itself stays on the Compose
    # network. A LABELERS parameter replaces this.
    [[ "$labelers_param" == true ]] ||
      echo "LABELERS=did:web:mod.$PDS_HOSTNAME=http://ozone:3000"
  fi
} >>.env

step "Pulling images from $REGISTRY"
aws ecr get-login-password --region "$AWS_REGION" |
  docker login --username AWS --password-stdin "$REGISTRY" >/dev/null
trap 'docker logout "$REGISTRY" >/dev/null' EXIT
# --profile replaces COMPOSE_PROFILES from .env, so name the enabled ones too.
pull_profiles=(--profile tools)
for profile in "${profiles[@]}"; do pull_profiles+=(--profile "$profile"); done
docker compose "${pull_profiles[@]}" pull --quiet

step "Migrating"
docker compose run --rm migrate

step "Starting"
docker compose up -d --remove-orphans --wait --wait-timeout 300 || {
  docker compose ps
  docker compose logs --tail 50
  exit 1
}
docker image prune -f >/dev/null
docker compose ps

step "Asking the relay to crawl our PDSs"
# Idempotent: the relay ignores hosts it already subscribes to. Hosts go out
# over their public HTTPS names, as the relay's host check requires (ADR-0008).
# The admin password reaches curl through stdin, not its arguments.
relay_hosts=("$PDS_HOSTNAME")
[[ -n "$PDS2_HOSTNAME" && -f "/etc/letsencrypt/live/$PDS2_HOSTNAME/fullchain.pem" ]] &&
  relay_hosts+=("$PDS2_HOSTNAME")
admin_password="$(sed -n 's/^PDS_ADMIN_PASSWORD=//p' .env)"
for host in "${relay_hosts[@]}"; do
  for attempt in 1 2 3 4 5 6; do
    if printf 'user = "admin:%s"\n' "$admin_password" | curl -fsS -K - \
      -H 'content-type: application/json' -d "{\"hostname\":\"$host\"}" \
      http://127.0.0.1:4109/admin/pds/requestCrawl >/dev/null; then
      echo "relay crawls $host"
      break
    fi
    # The relay may still be starting.
    [[ $attempt == 6 ]] && echo "warning: the relay did not accept $host; ingest from it is off." >&2
    sleep 5
  done
done

step "Deployed $OPENREEL_SHA"
[[ "$tls_ready" == true ]] || echo "warning: running without TLS; public HTTPS checks will fail." >&2
