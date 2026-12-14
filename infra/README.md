# OpenReel infrastructure

The AWS CDK app for the shared dev/demo environment (ADR-0007), plus Compose
configuration for operated components (`pds/`) and the Hetzner dev server
(`dev-server/`, ADR-0005, superseded). Rules for changing anything here are in
[`AGENTS.md`](AGENTS.md).

**The shared environment is live at https://dev.openreel.social** (media at
https://media.dev.openreel.social), deployed from `main` by
`.github/workflows/deploy-aws.yml`. The iOS app uses it by default.

## Layout

| Path | Contents |
|---|---|
| `bin/openreel.ts` | CDK entrypoint (`cdk.json` runs it with `tsx`) |
| `lib/config.ts` | Environment settings, `resourceName()`, standard tags |
| `lib/app.ts` | `addStacks()`: every stack for an environment |
| `lib/certificate-stack.ts` | `OpenReel-Dev-Certificate`: ACM certificate for the media hostname |
| `lib/dev-stack.ts` | `OpenReel-Dev`: ECR, container log group, and the constructs below |
| `lib/host.ts` | VPC, security group, EC2 host, Elastic IP, host role, first-boot setup |
| `lib/media.ts` | Private S3 bucket and CloudFront distribution for HLS |
| `lib/backups.ts` | Private, versioned S3 bucket for host backups |
| `lib/deploy-access.ts` | GitHub OIDC provider and the deploy role |
| `lib/monitoring.ts` | SNS alerts, alarms, Route 53 health checks, dashboard, budget |
| `aws/scripts/deploy.sh` | Runs on the host for every deploy (see below) |
| `aws/scripts/backup.sh`, `restore.sh` | Run on the host by `make aws-backup` / `make aws-restore` |
| `aws/nginx/` | The host's nginx sites (main, `pds2`, Ozone's `mod`, read-only `plc`), and the HTTP-only site used before TLS exists |
| `scripts/init-secrets.sh` | One-time generation of the host's secrets in Parameter Store |
| `scripts/export-secrets.sh`, `import-secrets.sh` | Copy those secrets to another account |
| `scripts/host-run.sh` | Runs an `aws/scripts/` script on the host through SSM |
| `test/` | Vitest + `aws-cdk-lib/assertions` tests, run by `make test` |

Every resource is tagged `Project=openreel`, `Environment=dev`,
`ManagedBy=cdk`, and `Repository=OpenReelSocial/openreel`. Physical names
are `openreel-dev-<name>`.

## Commands

| Command | What it does | Needs AWS credentials |
|---|---|---|
| `make infra-synth` | Synthesizes CloudFormation into `infra/cdk.out/` | No |
| `pnpm --filter @openreel/infra test` | Runs the CDK assertion tests | No |
| `make infra-diff` | Compares the app with what is deployed | Yes |
| `pnpm --filter @openreel/infra cdk deploy` | Deploys (humans only) | Yes |

CI runs `make infra-synth` and the tests on every pull request.

## One-time account setup

Done once per AWS account, by a human with admin access.

1. **Secure the root user.** Turn on MFA, and don't create access keys for
   it.
2. **Create your everyday identity.** In IAM Identity Center, enable the
   service, create a user for yourself, and assign it the
   `AdministratorAccess` permission set on the account.
3. **Add a budget.** Deploying with `-c alertEmail=...` creates a $100
   monthly budget with email alerts. Until then, or if you skip the email,
   create one by hand in AWS Budgets.
4. **Install the tools.** Install the AWS CLI (`brew install awscli`) and
   the Session Manager plugin (`brew install --cask session-manager-plugin`).
   The CDK CLI comes with this package, so run it as
   `pnpm --filter @openreel/infra cdk`.
5. **Sign in from the CLI.** Run `aws configure sso` with profile name
   `openreel-dev` and region `us-east-1`. Later, `aws sso login --profile
   openreel-dev` refreshes the session.
6. **Bootstrap CDK.** Run this once per account and region:

   ```sh
   export AWS_PROFILE=openreel-dev
   pnpm --filter @openreel/infra cdk bootstrap aws://<account-id>/us-east-1
   ```

Check access with `aws sts get-caller-identity --profile openreel-dev`.

## Deploying the environment

A human runs these, in order, with `AWS_PROFILE=openreel-dev`. Below,
`cdk` means `pnpm --filter @openreel/infra cdk`.

1. **Certificate.** Run `cdk deploy OpenReel-Dev-Certificate`. The deploy
   waits for DNS validation. While it waits, open ACM in `us-east-1`, copy
   the certificate's CNAME name and value, and add them in Cloudflare as a
   **DNS only** record. The stack finishes a few minutes after that.
2. **Everything else.** Run
   `cdk deploy OpenReel-Dev -c alertEmail=<your address>`. AWS emails a
   subscription confirmation; accept it, or the alarms go nowhere. Leaving
   out `alertEmail` deploys without the email subscription and the budget.
3. **DNS.** From the stack outputs, add two records in Cloudflare, both
   **DNS only** (grey cloud). Cloudflare's proxy would sit in front of the
   PDS's large uploads and long-lived WebSockets.

   | Type | Name | Value |
   |---|---|---|
   | A | `dev` | `HostIp` |
   | CNAME | `media.dev` | `MediaDistributionDomain` |

4. **Secrets.** Run `AWS_PROFILE=openreel-dev infra/scripts/init-secrets.sh`
   once. It generates the PDS and database secrets into Parameter Store
   under `/openreel/dev/` without printing them, and skips any that exist.
5. **GitHub.** In the repository settings, create the `aws-dev` environment
   (Settings → Environments). Add required reviewers there if every deploy
   should wait for approval. Then add these repository variables from the
   stack outputs:

   | Variable | Value |
   |---|---|
   | `AWS_DEPLOY_ROLE_ARN` | `DeployRoleArn` |
   | `AWS_INSTANCE_ID` | `InstanceId` |
   | `AWS_MEDIA_DISTRIBUTION_ID` (with S3 media) | `MediaDistributionId`; removed videos are invalidated on it |
   | `ACME_EMAIL` (optional) | address for Let's Encrypt expiry notices |

   The deploy role trusts only jobs in the `aws-dev` environment (or
   unscoped jobs on `main`); `.github/workflows/deploy-aws.yml` runs every
   job there. The workflow skips itself until `AWS_DEPLOY_ROLE_ARN` is set.

The stack outputs are shown after a deploy, or with
`aws cloudformation describe-stacks --stack-name OpenReel-Dev --query 'Stacks[0].Outputs'`.

The host's first boot installs Docker, nginx, certbot, the AWS CLI, and the
CloudWatch agent, and sends every container's logs to CloudWatch. The deploy
workflow installs the application itself.

`infra/cdk.context.json` records the availability zones CDK looked up in the
account. It is committed, so every synth picks the same subnets.

## Deploying the application

`.github/workflows/deploy-aws.yml` deploys after CI passes on `main`, or from
any branch with **Run workflow** in the Actions tab. It builds the six images,
pushes them to ECR as `openreel-dev-<image>:<sha>` (plus Ozone and the
classifier, each built only when it changes; see *Moderation*), and runs
[`aws/scripts/deploy.sh`](aws/scripts/deploy.sh) on the host through SSM Run
Command. That script, as root on the host:

1. downloads this commit's `compose.yaml` (shared with the Hetzner server,
   `dev-server/compose.yaml`), the media CDN config, and the nginx sites
   from GitHub, pinned to the commit SHA;
2. writes `/srv/openreel/.env` from Parameter Store plus non-secret settings;
3. on the first run, obtains a Let's Encrypt certificate for
   `dev.openreel.social` through a webroot challenge (needs the A record in
   place), then installs [`aws/nginx/openreel.conf`](aws/nginx/openreel.conf),
   TLS included. certbot renews it and reloads nginx on its own;
4. logs in to ECR with the instance role, pulls, migrates, and starts every
   container, failing if any is unhealthy after five minutes.

The workflow then checks the public endpoints and that the AppView reports
the deployed SHA. The host's output, truncated to its last 24,000
characters, is in the workflow log; container logs are in CloudWatch.

Media is written to S3 and served by CloudFront: the repository variables
`MEDIA_STORE=s3`, `AWS_MEDIA_BUCKET` (the `MediaBucket` output), and
`MEDIA_PUBLIC_URL=https://media.dev.openreel.social` are set. Without them the
host falls back to `MEDIA_STORE=fs`, serving renditions itself at `/media/`;
videos transcoded under one setting are not visible under the other and need
re-seeding.

To check the environment from outside, and to seed demo content:

```sh
PUBLIC_URL=https://dev.openreel.social make smoke
PUBLIC_URL=https://dev.openreel.social PDS_ADMIN_PASSWORD=... make seed-videos
PUBLIC_URL=https://dev.openreel.social PDS_ADMIN_PASSWORD=... make seed-likes
PUBLIC_URL=https://dev.openreel.social PDS_ADMIN_PASSWORD=... make seed-views
PUBLIC_URL=https://dev.openreel.social PDS_ADMIN_PASSWORD=... make e2e-upload
```

`PDS_ADMIN_PASSWORD` is the `/openreel/dev/PDS_ADMIN_PASSWORD` parameter. To
use it without printing it:
`PDS_ADMIN_PASSWORD="$(AWS_PROFILE=openreel-dev aws ssm get-parameter --region us-east-1 --name /openreel/dev/PDS_ADMIN_PASSWORD --with-decryption --query Parameter.Value --output text)"`.

To create an account (sign-up needs an invite), open a shell with
`aws ssm start-session` and run:

```sh
sudo -i
cd /srv/openreel && set -a && . ./.env && set +a
curl -s -u "admin:$PDS_ADMIN_PASSWORD" -H 'content-type: application/json' \
  -d '{"useCount":1}' http://127.0.0.1:4100/xrpc/com.atproto.server.createInviteCode
```

Until DNS points at the host and the application is running, the PDS and
AppView health alarms are in `ALARM`. That is expected.

## Operating

```sh
# Shell on the host (no SSH; needs the Session Manager plugin)
aws ssm start-session --target <InstanceId>

# The admin page, which listens only on the host's loopback.
aws ssm start-session --target <InstanceId> \
  --document-name AWS-StartPortForwardingSession \
  --parameters portNumber=4104,localPortNumber=4104

# Follow one container's logs
aws logs tail /openreel/dev/containers --follow --log-stream-name-prefix openreel-appview
```

**Debug system map:** https://dev.openreel.social/debug replays each request,
firehose event, and transcode job live, with every call and query it made. It has no password; only `/debug` is public,
and the rest of the admin service stays on loopback. To require one, set
`DEBUG_PASSWORD` on the admin service in `dev-server/compose.yaml` (Basic auth,
user `admin`).

The services report traces to the debug system map (`DEBUG_QUERY_TAP`, on by
default; it costs one extra Postgres round trip per query or call). To turn it off,
add a `DEBUG_QUERY_TAP` parameter with value `0` under the Parameter Store path
and redeploy: `deploy.sh` copies every parameter there into `.env`.

The `openreel-dev-overview` dashboard (the `DashboardUrl` output) shows
endpoint health, host CPU, disk, and memory, CloudFront traffic and errors,
and recent error lines from all containers.

**Stopping to save money.**
`aws ec2 stop-instances --instance-ids <InstanceId>` stops the host but keeps
its disk, Elastic IP, and data; `start-instances` brings it back, and Compose
restarts the containers. While it is stopped, the health alarms fire.

**Cost.** About $65–80 a month while running: the instance, a 60 GB gp3
volume, a public IPv4 address, two Route 53 health checks, and logs. S3 (media
and backups) and CloudFront cost cents at demo traffic. A stopped instance leaves roughly
$10 a month.

**Changing the host.** The AMI is pinned in `lib/config.ts`. Changing it, or
anything else that replaces the instance, destroys every Compose volume on
it: PDS accounts, Postgres, and PLC. The PR should say so, and whoever deploys
it takes a backup first and restores it afterwards (below). First-boot setup
in `lib/host.ts` runs only on a new instance, so editing it does not change
the running host.

## Federation: the relay and a second PDS

Jetstream reads the upstream relay rather than the PDS (ADR-0008). The relay
subscribes to every PDS it has been asked to crawl, keeps an event only if it
comes from the PDS the account's DID document names, and serves them all as
one firehose. `deploy.sh` asks it to crawl our PDS hostnames on every deploy.
It is reachable only on the host's loopback (port 4109, admin user `admin`
with the PDS admin password); `GET /admin/pds/list` shows what it crawls.

**Turning on the second PDS** (`pds2.dev.openreel.social`), once:

1. In Cloudflare, add an A record for `pds2.dev.openreel.social` pointing at
   the host's Elastic IP (DNS only, not proxied), like `dev.openreel.social`.
2. `AWS_PROFILE=openreel-dev infra/scripts/init-secrets.sh` creates the
   `PDS2_*` parameters (existing ones are left alone).
3. Set the repository variable `PDS2_HOSTNAME=pds2.dev.openreel.social` and
   rerun the deploy workflow. `deploy.sh` obtains its certificate, enables its
   nginx site, starts it, and adds it to the relay.

Accounts on it are created like any other (`make seed-videos` with
`PUBLIC_URL=https://pds2.dev.openreel.social APPVIEW_URL=https://dev.openreel.social/appview`
and `PDS_ADMIN_PASSWORD` set to the `PDS2_ADMIN_PASSWORD` parameter), and their
videos appear in the same feeds.

**Migrating an account** between the two PDSs uses the protocol's own flow:

```sh
export OLD_PDS_URL=https://dev.openreel.social NEW_PDS_URL=https://pds2.dev.openreel.social
export MIGRATE_HANDLE=alice.dev.openreel.social MIGRATE_PASSWORD=...
export NEW_PDS_ADMIN_PASSWORD=...   # PDS2_ADMIN_PASSWORD, for the invite
make migrate-account                # requests a PLC token
AWS_PROFILE=openreel-dev make aws-plc-token DID=did:plc:...
PLC_TOKEN=... make migrate-account  # moves the account
```

Our PDSs send no mail, so the token is read from the old PDS's database
(`SERVICE=pds2` when moving off the second PDS). After the move the DID, its
posts' AT-URIs, and its renditions are unchanged; the relay starts taking the
account's events from the new PDS, and new posts appear as before.

`make aws-backup` covers the first PDS only; the second one's volume
(`pds2-data`) is not backed up yet.

## Moderation (Ozone)

Ozone, Bluesky's moderation service, is the baseline labeler, report queue,
and moderators' web UI (ADR-0009). User reports (the iOS Report action) go to
the PDS, which forwards them to Ozone over the Compose network. Ozone keeps
them, with labels and moderation history, in the `ozone` schema of the
AppView's Postgres database, so backups include it. It runs as two containers,
`ozone` (API and UI, 768 MB limit) and `ozone-daemon` (takedown push retries,
scheduled actions, 256 MB). The classifier (ADR-0013,
[classifier.md](../docs/architecture/classifier.md)) runs beside them as
`classifier` (384 MB) and records a verdict on every video in Ozone.

| Hostname | What it serves |
|---|---|
| `https://mod.dev.openreel.social` | Ozone: its `did:web` document, `com.atproto.label.subscribeLabels` / `queryLabels`, and the web UI |
| `https://plc.dev.openreel.social` | The private PLC, read-only (GET and HEAD), as at `/plc/` |

Ozone's identity is `did:web:mod.dev.openreel.social`, which Ozone serves
itself; its label signing key is the `OZONE_SIGNING_KEY_HEX` parameter. The
image is built by the deploy workflow's `ozone-image` job from
`bluesky-social/ozone` at the commit pinned there (`OZONE_COMMIT`), with the
UI pointed at our PLC and PDS. Changing the pin or those settings builds a new
image on the next deploy; otherwise the existing one is reused. The
`classifier-image` job does the same for `services/classifier`, keyed by that
directory's git tree: the image, whose build runs PyTorch to export the
model, is rebuilt only when something under it changes.

What runs, and what turns it on:

| Piece | Runs when | Set by |
|---|---|---|
| `ozone`, `ozone-daemon`; the PDSs send reports to Ozone | `OZONE_SIGNING_KEY_HEX` exists | `deploy.sh` (`ozone` profile) |
| `classifier` | With Ozone, unless a `CLASSIFIER` parameter is `off` | `deploy.sh` (`classifier` profile) |
| Ozone resolves DIDs over HTTPS, dev mode off | `plc.dev` has its certificate | `deploy.sh` (`OZONE_DID_PLC_URL`, `OZONE_DEV_MODE`) |
| The PDS accepts Ozone's takedowns | `mod.dev` has its certificate | `deploy.sh` (`PDS_MOD_SERVICE_*`) |
| The AppView ingests and attaches Ozone's labels | `mod.dev` has its certificate | `deploy.sh` (`LABELERS=did:web:mod.dev.openreel.social=http://ozone:3000`; a `LABELERS` parameter replaces it) |
| The feed generator sinks `spam` | Always; there are no labels until the AppView has them | `compose.yaml` (`FEEDGEN_BASELINE_LABELER`, default Ozone's DID) |
| Discovery feeds admit only `safe` posts | A `FEEDGEN_SAFE_ONLY` parameter is `on` | Off by default; step 10 below |
| iOS sends `atproto-accept-labelers` and proxies reports to Ozone | Builds with `Backend.baselineLabelerDID` set for `.aws` | `apps/ios/Sources/OpenReel/Backend.swift` |

### Activation checklist

Once, in this order. Steps 1 to 6 host Ozone (ADR-0009 phase 2); steps 7 to
10 turn on labels, the classifier, and safe-only discovery. Local commands
run with `AWS_PROFILE=openreel-dev`. Host commands run as root in
`/srv/openreel`, in a shell from `aws ssm start-session --target <InstanceId>`.

1. **ECR repositories.** `cdk deploy OpenReel-Dev` creates
   `openreel-dev-ozone` and `openreel-dev-classifier`. Do this before the
   changes that add the `ozone-image` and `classifier-image` jobs reach
   `main`, or that deploy fails.
2. **Signing key.** `infra/scripts/init-secrets.sh` creates
   `OZONE_SIGNING_KEY_HEX` if it does not exist yet (it skips existing
   parameters). Never copy the key anywhere else: labels are verified against
   it, and rotating it is a deliberate `put-parameter --overwrite` plus a
   redeploy.
3. **DNS.** In Cloudflare, add two A records pointing at the host's Elastic
   IP (`HostIp`), both **DNS only**, like `dev`: `mod.dev` and `plc.dev`.
   Cloudflare's proxy would break the label WebSocket.
4. **Moderators.** Choose accounts on our first PDS
   (`*.dev.openreel.social` handles). Store their DIDs, comma-separated with
   no spaces, as plain parameters; `deploy.sh` copies every parameter under
   the path into `.env`:

   ```sh
   aws ssm put-parameter --region us-east-1 --type String \
     --name /openreel/dev/OZONE_ADMIN_DIDS --value 'did:plc:...,did:plc:...'
   # Optional, same format: OZONE_MODERATOR_DIDS, OZONE_TRIAGE_DIDS
   ```

5. **Memory headroom.** Ozone and the classifier add up to 1.4 GB of limits
   (768 + 256 + 384 MB) on the 8 GB host; measured, they use about 460 MB.
   On the host, before the deploy that starts them:

   ```sh
   free -m
   docker stats --no-stream --format '{{.Name}} {{.MemUsage}}'
   ```

   With less than about 2 GB available, stop and raise it first (ADR-0009's
   fallback is a separate instance). The dashboard's memory graph and the
   `Memory` alarm watch it afterwards.
6. **Deploy** (rerun the deploy workflow, or merge). Once a hostname
   resolves, `deploy.sh` obtains its certificate and enables its nginx site;
   deploys before that warn and skip it without asking Let's Encrypt. The
   workflow's last step warns about whichever hostname is not reachable, and
   if the AppView does not apply Ozone's labels. Check:

   ```sh
   curl -s https://mod.dev.openreel.social/.well-known/did.json | jq
   #   an #atproto_label key and an #atproto_labeler service
   curl -s https://mod.dev.openreel.social/xrpc/_health
   curl -sI https://plc.dev.openreel.social/_health
   ```

   `https://mod.dev.openreel.social` offers a sign-in; a moderator signs in
   with their handle and PDS password.
7. **Labels reach the AppView.** The deploy that finds `mod.` live also sets
   `LABELERS`. On the host:

   ```sh
   grep -E '^(LABELERS|PDS_MOD_SERVICE_DID|COMPOSE_PROFILES)=' .env
   docker compose logs appview | grep -i label | tail
   ```

   From anywhere, the AppView names Ozone in `atproto-content-labelers`:

   ```sh
   curl -s -o /dev/null -D - \
     -H 'atproto-accept-labelers: did:web:mod.dev.openreel.social;redact' \
     https://dev.openreel.social/appview/xrpc/social.openreel.feed.getFeed |
     grep -i atproto-content-labelers
   ```

8. **The classifier labels the existing videos.** It starts with no cursor,
   so it scans every ready video, about 2.5 s each. On the host:

   ```sh
   curl -s 127.0.0.1:4111/status | jq
   #   dryRun false, backlog falling to 0, outcomes counting up, lastError null
   docker compose logs --tail 20 classifier
   ```

   Ozone serves its labels publicly, and the AppView attaches them:

   ```sh
   curl -s 'https://mod.dev.openreel.social/xrpc/com.atproto.label.queryLabels?uriPatterns=at://*&limit=5' |
     jq '.labels[] | {uri, val}'
   curl -s -H 'atproto-accept-labelers: did:web:mod.dev.openreel.social' \
     https://dev.openreel.social/appview/xrpc/social.openreel.feed.getFeed |
     jq '[.feed[] | {uri, labels: [.labels[]?.val]}] | .[:5]'
   #   'safe' on scanned posts
   ```

   Videos it scored as possibly adult are in Ozone's review queue instead,
   with no `safe`; a moderator confirms `nsfw` or labels them `safe`.
9. **A report and a label, end to end.** Install an iOS build that includes
   `Backend.baselineLabelerDID` for `.aws` (TestFlight or Xcode). Account →
   Moderation shows the labeler as "Always on". Report a test video (hold the
   heart, **Report**): it appears in the Ozone UI's queue and in
   `make aws-reports`. In the UI, label that video `spam`: after a refresh
   the reel shows a badge, and the `getFeed` call in step 8 lists `spam` on
   it. Remove the label afterwards.
10. **Safe-only discovery** (plan §5.8.1), only once step 8 shows `backlog`
    0 with no `lastError`, and the review queue has been worked through.
    Videos without `safe`, which includes every Bluesky video, then leave
    Latest, Popular, Trending, Friends of friends, and the personalized
    feeds; Following is unchanged.

    ```sh
    aws ssm put-parameter --region us-east-1 --type String \
      --name /openreel/dev/FEEDGEN_SAFE_ONLY --value on
    ```

    Redeploy, then check that the default feed (Latest) still returns posts:

    ```sh
    curl -s https://dev.openreel.social/appview/xrpc/social.openreel.feed.getFeed |
      jq '.feed | length'
    ```

    To undo, set the parameter to `off` (or delete it) and redeploy. While
    the classifier is down or behind, new videos stay out of discovery until
    it catches up.

The admin password (Basic auth) is refused on the public hostname. To list
reports from the command line instead of the UI:

```sh
AWS_PROFILE=openreel-dev make aws-reports           # LIMIT=50 for more
```

A takedown in the UI is pushed to the AppView and the first PDS with Ozone's
service auth (see *Takedowns*). Accounts on `pds2` can report, but Ozone's
takedowns reach only the first PDS.

Without the `OZONE_SIGNING_KEY_HEX` parameter, deploys print a warning,
neither Ozone nor the classifier runs, and reports are refused as before.

**The classifier's credential.** It calls Ozone's `emitEvent` with the admin
password (`PDS_ADMIN_PASSWORD`, rendered from Parameter Store into `.env`
like every secret, and never logged), only over the Compose network. A
dedicated moderator account with service auth is ADR-0013's follow-up: Ozone
accepts it, but the classifier would need code to sign in to the PDS and
mint service-auth tokens, so it is not done yet. To stop the classifier, set
a `CLASSIFIER` parameter to `off` and redeploy.

**Bluesky videos (ADR-0015)** are off. To show them, add parameters and
redeploy:

```sh
aws ssm put-parameter --region us-east-1 --type String \
  --name /openreel/dev/BLUESKY_VIDEOS --value on
# Optional: BLUESKY_AUTHORS (comma-separated did:plc, always in scope) and
# FEEDGEN_BLUESKY_DISCOVERY=on (unlabeled Bluesky posts in discovery feeds)
```

The AppView then subscribes to Bluesky's labeler
(`did:plc:ar7c4by46qjdydhdevvrndac`, the `BLUESKY_LABELER` default) on its
own and applies it to every Bluesky post. Nothing else needs subscribing, and
it must not be added to `LABELERS` (the AppView refuses to start). The
classifier does not scan Bluesky videos, so with `FEEDGEN_SAFE_ONLY=on` they
never reach discovery feeds. See
[bluesky-videos.md](../docs/architecture/bluesky-videos.md).

## Takedowns

To take down an account or a single record (a video, a comment), for
example for content that breaks the rules (#120):

```sh
AWS_PROFILE=openreel-dev PUBLIC_URL=https://dev.openreel.social \
  SUBJECT=at://did:plc:.../social.openreel.video.post/3k... make takedown
AWS_PROFILE=openreel-dev PUBLIC_URL=https://dev.openreel.social \
  SUBJECT=did:plc:... make takedown
```

`make takedown` reads the admin password from Parameter Store without
printing it (or takes `PDS_ADMIN_PASSWORD`). It then calls
`com.atproto.admin.updateSubjectStatus` on the PDS and on the AppView, which
accepts the same password:

- **PDS:** the PDS stops serving the record, or the account's repository. A
  taken-down account cannot sign in or write.
- **AppView:** the subject is deleted from the index at once, so `getFeed`
  and `getComments` stop returning it. A post's comments go with it, and an
  account's posts, comments, likes, and views go with the account. The
  takedown is recorded in `moderation_takedown`, so a firehose replay does
  not index the subject again.
- **Media:** renditions of a video no remaining post uses are deleted from S3
  (or the media volume), then invalidated on CloudFront. The media worker
  does this before any queued transcodes, usually within seconds. The
  invalidation takes a few minutes to reach every edge. Renditions shared
  with another post by the same author stay until that post goes too.

A moderator's takedown in Ozone reaches the AppView the same way, with Ozone's
service auth instead of the password, and has the same effects. That needs
Ozone to push events (`OZONE_APPVIEW_PUSH_EVENTS`) and its `did:web` document
to be served at `https://mod.<PDS_HOSTNAME>`; until then the AppView refuses
its calls. The AppView accepts it from the DIDs in
`MOD_SERVICE_DIDS`, addressed to `APPVIEW_DID`, both set in
`dev-server/compose.yaml`; see `docs/architecture/moderation.md`. The AppView
logs who applied each takedown.

`REF=...` records why, for example a report ID. `REVERSE=1` lifts a takedown
on both servers. It does not restore what the AppView removed: a record
comes back once its author writes it again, and an account's content once
the AppView re-reads it, which nothing does automatically yet.

## Backups

The stack's `BackupBucket` is private, encrypted, and versioned, and keeps each
backup (and any version replaced or deleted since) for 30 days. Only the host
role can write to it, and nothing can delete from it but the lifecycle rule and
an account administrator. Backups are taken by hand; nothing schedules them.

```sh
export AWS_PROFILE=openreel-dev
make aws-backup                              # prints the prefix, dev/<timestamp>
aws s3 ls s3://<BackupBucket>/dev/           # every backup
make aws-restore BACKUP=dev/<timestamp>      # asks you to type the prefix
```

`make aws-backup` runs [`aws/scripts/backup.sh`](aws/scripts/backup.sh) on the
host through SSM. It stops the PDS, PLC, and every service that writes to
Postgres, uploads a PLC dump, an AppView dump, and a tar of the PDS data volume
(accounts, repositories, blobs), and starts them again, also if the backup
fails. The PDS is down for as long as the upload takes, about a minute at demo
size. Redis and Jetstream are caches and are not copied. Media renditions stay
in their own bucket.

`make aws-restore` runs [`aws/scripts/restore.sh`](aws/scripts/restore.sh). It
is destructive: it removes every container and volume on the host, restores the
two databases and the PDS volume, migrates, and starts everything. Before any
of that it downloads the whole backup to `/var/tmp` (so the root volume needs
room for one copy) and checks it: a missing file, a dump or archive that does
not read through to the end, an invalid manifest, or a backup whose hostname
differs from the host's `PDS_HOSTNAME` (every DID document names it) stops the
restore with nothing changed. The host needs the secrets the backup was taken
with: the PDS's PLC rotation key signs every DID update, and its JWT secret
signs every session. The second PDS's volume (`pds2-data`) is not in the
backup, yet a restore removes it along with the others while that PDS runs.

[`aws/test/backup-restore.sh`](aws/test/backup-restore.sh) runs both scripts,
unmodified, on a developer machine against throwaway containers (PLC, a PDS,
Postgres), with `BACKUP_DIR` standing in for the bucket. It creates an account
and a post with a blob, backs up, checks the backup's contents and file modes,
tries restores that must fail without changing anything, then restores and
checks sign-in, the post, its blob, the DID, and the AppView data. It needs
Docker, `curl`, `jq`, and `openssl`, and takes a few minutes. What it cannot
cover is the S3 transfer and the SSM run itself; the bucket's access rules are
CDK assertions in `test/security.test.ts`.

## Moving accounts

To move the environment to another AWS account (for example one with
credits), the data, the secrets, and the hostname `dev.openreel.social` move
together. Run the old-account steps with its profile and the rest with the new
one's.

1. **Old account.** `make aws-backup`, then export the secrets to a file
   outside the repository:
   `infra/scripts/export-secrets.sh ~/openreel-dev-secrets.json`.
   The file holds the PLC rotation key, which controls every DID the PDS
   created; keep it private and delete it once imported.
2. **Copy the backup** to a bucket the new account can read, once step 3 has
   created it: `aws s3 sync s3://<old BackupBucket>/dev/<timestamp>/
   s3://<new BackupBucket>/dev/<timestamp>/`, with credentials that can read
   one and write the other (or download with one profile and upload with the
   other).
3. **New account.** Do the one-time account setup, then the certificate and
   stack deploys (steps 1 and 2 of *Deploying the environment*). Add the new
   ACM validation record in Cloudflare.
4. **Secrets.** `infra/scripts/import-secrets.sh ~/openreel-dev-secrets.json`
   instead of `init-secrets.sh`. If `init-secrets.sh` already ran there, add
   `--overwrite`.
5. **DNS.** Point the `dev` A record at the new `HostIp` and the `media.dev`
   CNAME at the new `MediaDistributionDomain`, both still DNS only.
6. **GitHub.** Update `AWS_DEPLOY_ROLE_ARN`, `AWS_INSTANCE_ID`, and
   `AWS_MEDIA_BUCKET` from the new outputs, and run the deploy workflow once.
   It obtains a new TLS certificate for the host.
7. **Restore.** `make aws-restore BACKUP=dev/<timestamp>`.
8. **Media.** Copy renditions with
   `aws s3 sync s3://<old MediaBucket> s3://<new MediaBucket>`, or let the
   media worker regenerate them from PDS blobs:
   `update video_media set status = 'pending', attempts = 0` in the AppView
   database.
9. **Check.** `PUBLIC_URL=https://dev.openreel.social make smoke`, then sign
   in on the iPhone with an existing account and confirm its posts are there.
   Stop or destroy the old stack once you are satisfied; its buckets are
   retained either way.
