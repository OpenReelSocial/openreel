# OpenReel
Open-source short-form video on the AT Protocol. Own your account, pick your algorithm.



https://github.com/user-attachments/assets/bbb6b7eb-41ea-43a1-b2c8-3fa1b04969aa


**Team Morpheus:** Zack Murry, Gabe Edwards, Andrew Hellman, Hamza Farah, Jersey Schunk, and
Hao Ouyang. Mentored by Dr. Alicia Esquivel Morel.

## Local development

Prerequisites: Node 22 (see `.nvmrc`), Corepack (ships with Node), Docker with
Compose. `make check-tools` verifies them and says how to fix what is missing.

```sh
make bootstrap   # check tools, install dependencies, create .env files
make up          # build and start the full app, data, PDS, and event stack
make status      # service status; also served at http://localhost:3003
make demo-pds-event # write a sample profile to the PDS and observe the backend event
make seed-videos # post generated demo clips and wait until they play in the feed
make seed-likes  # like those clips from demo accounts so Popular has an order
make seed-views  # watch and like a few from demo accounts so Trending has an order
make smoke       # black-box check: health, feed, and playback of the first post
make e2e-upload  # post one clip and time upload -> in feed -> playable
make check       # pre-PR gate: format, lint, typecheck, test
make down        # stop everything, keep volumes
```

**Debug system map:** http://localhost:3003/debug draws the servers and
replays each request, firehose event, and transcode job live: every call
between services and every query, labelled with its purpose, the tables it
reads or writes, and its row count. Services report traces over Postgres
`NOTIFY` when `DEBUG_QUERY_TAP=1`, which the local Compose stack sets by
default; set it to `0` in `.env` to turn it off.

`make up` also generates local PDS secrets into the git-ignored
`infra/pds/.env`. If a local Postgres or Redis already owns port 5432 or 6379,
change `POSTGRES_PORT` or `REDIS_PORT` in `.env` before `make up`. Run `make`
alone to list every target, and see
[docs/architecture/repository-structure.md](docs/architecture/repository-structure.md)
for the layout and command conventions. Agent and contributor rules live in
[AGENTS.md](AGENTS.md).

The full stack also runs a private development PLC directory, pinned upstream
Jetstream, and the OpenReel event consumer. `make demo-pds-event` creates a
disposable local account, writes its `app.bsky.actor.profile` record to the PDS,
then waits until the same record appears at the consumer's loopback-only API on
port 3004. No local identity is published to the public PLC directory.

## Shared dev environment

The shared dev/demo backend runs on AWS at **https://dev.openreel.social**
(ADR-0007), with media on CloudFront at https://media.dev.openreel.social. A
merge to `main` deploys it once CI passes (`.github/workflows/deploy-aws.yml`);
the infrastructure is the CDK app in `infra/`. The iOS app uses it by default.
[infra/README.md](infra/README.md) covers deploying, operating, accounts, and
monitoring.

## Checking a deployment

`make smoke` and `make e2e-upload` test a running stack from outside, the way a
client sees it. Both default to the local stack:

```sh
make up && make seed-videos && make smoke
make e2e-upload
```

Point them at a deployed host with `PUBLIC_URL` (the PDS origin). The AppView
and PLC then default to `$PUBLIC_URL/appview` and `$PUBLIC_URL/plc`; override
with `APPVIEW_URL` and `PLC_URL`. Media URLs are taken from the feed, so a CDN
host is followed as-is.

```sh
PUBLIC_URL=https://dev.openreel.social make smoke
PUBLIC_URL=https://dev.openreel.social EXPECT_SHA=$(git rev-parse HEAD) make smoke
PUBLIC_URL=https://dev.openreel.social PDS_ADMIN_PASSWORD=... make e2e-upload
```

`make smoke` checks PDS health and `describeServer`, PLC health, AppView health
(and, with `EXPECT_SHA`, that it runs that commit), that `getFeed` has a post,
and that the first post's playlist, a variant playlist, a media segment, and
the thumbnail all return 200. It prints one pass/fail line per check with its
timing, plus `cache-control` and any CloudFront `x-cache`, and exits non-zero
on any failure. `ALLOW_EMPTY_FEED=1` turns an empty feed into a warning, for a
freshly created environment.

`make e2e-upload` is the demo's upload-to-playback path: it creates an account
(an invite via `PDS_ADMIN_PASSWORD` if the PDS needs one, or signs in as
`SEED_HANDLE`/`SEED_PASSWORD`), posts a generated 3-second clip (or
`VIDEO_FILE`), waits for it in `getFeed`, fetches its playlist and a segment,
and prints how long each stage took. It fails after `E2E_TIMEOUT_SECONDS`
(default 300). Both need Node 22; `e2e-upload` also needs ffmpeg.
