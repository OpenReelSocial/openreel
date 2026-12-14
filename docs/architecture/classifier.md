# Automated classifier

`services/classifier/` scans every published video and records the outcome
in Ozone: moderation layers 1 (hash matching) and 3 (automated
classification) from the plan's §5.8.1. The decisions and alternatives are
in [ADR-0013](../adr/0013-automated-classification-pipeline.md). How the
layers fit together is in [moderation.md](moderation.md).

It is the repository's only Python service (ADR-0002): Python 3.12, managed
with uv (`pyproject.toml`, `uv.lock`), linted and formatted by Ruff, tested
with pytest.

```
media worker ── video_media.status = 'ready' ──▶ classifier (polls, cursor in sync_cursor)
                                                   │ GET playlist + smallest variant
media CDN ◀────────────────────────────────────────┘ ffmpeg: 8 frames
                                                   │ PDQ vs hash list → match? block
                                                   │ NSFW model → max score ≥ threshold? review
                                                   ▼ else safe
Ozone ◀── tools.ozone.moderation.emitEvent (takedown | report | label 'safe')
  │ subscribeLabels
  ▼
AppView label table ──▶ feedgen (FEEDGEN_SAFE_ONLY admits only 'safe')
```

## Layout

| Path | What |
|---|---|
| `src/classifier/worker.py` | The loop: cursor, retries, acting on verdicts |
| `src/classifier/db.py` | Reads `video_media` and `video_post`; writes only `sync_cursor` (`classifier`) |
| `src/classifier/frames.py` | Picks the smallest HLS variant and samples frames with ffmpeg |
| `src/classifier/hashing.py` | PDQ hashes and the known-bad list |
| `src/classifier/nsfw.py` | The ONNX NSFW model |
| `src/classifier/decide.py` | The §5.8.2 decision as a pure function |
| `src/classifier/ozone.py` | Ozone `emitEvent` and the AppView takedown |
| `src/classifier/app.py` | `GET /health`, `GET /status` |
| `scripts/export_model.py` | Build-time model download and ONNX export |

## Running it

```sh
make classifier-check                         # Ruff + pytest (needs uv)
make classifier-model                         # export the model to .models/ for the model test
COMPOSE_PROFILES=classifier make up           # with the local stack, as a dry run
curl -s localhost:3007/status | jq
docker compose logs -f classifier             # one JSON object per line
```

The local stack runs no Ozone (ADR-0009), so locally the classifier is a dry
run by default. It logs what it would do and keeps its cursor in memory
only. To exercise the Ozone calls, point `CLASSIFIER_OZONE_URL` at an Ozone
you run yourself.

`/health` has the same body as every service's (`status`, `service`,
`version`, `uptimeSeconds`) and does not check dependencies. `/status`
reports the cursor, outcome counts, `backlog` (ready videos after the
cursor), and the last error.

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `DATABASE_URL` | — | Required. The shared database |
| `CLASSIFIER_MEDIA_URL` | — | Required. The media CDN's base URL: `http://media-cdn:8080` locally |
| `CLASSIFIER_OZONE_URL` | — | Ozone's base URL, e.g. `http://ozone:3000` on the AWS host. Unset: dry run |
| `CLASSIFIER_OZONE_ADMIN_PASSWORD` | — | Required with the URL. Ozone's admin password (`PDS_ADMIN_PASSWORD` on AWS). Secret |
| `CLASSIFIER_OZONE_DID` | — | Required with the URL. Recorded as each event's `createdBy`; use Ozone's own DID |
| `CLASSIFIER_APPVIEW_URL`, `CLASSIFIER_APPVIEW_ADMIN_PASSWORD` | — | Optional. On a hash match, also take the post down on the AppView directly |
| `CLASSIFIER_TAKEDOWN_BLOBS` | `true` | Name the video blob in takedowns, so Ozone pushes a blob takedown to the PDS. Ozone 0.1.111 answers HTTP 500 to a blob takedown when it pushes to no service (`OZONE_APPVIEW_PUSH_EVENTS`, `OZONE_PDS_URL` unset); set `false` there |
| `CLASSIFIER_NSFW_THRESHOLD` | `0.5` | A video scoring at least this goes to review |
| `CLASSIFIER_FRAMES` | `8` | Frames sampled per video |
| `CLASSIFIER_HASH_LIST` | — | Path to the known-bad hash list (below). Unset: nothing matches |
| `CLASSIFIER_HASH_MAX_DISTANCE` | `31` | PDQ Hamming distance that counts as a match |
| `CLASSIFIER_HASH_MIN_QUALITY` | `50` | Frames with a lower PDQ quality are not matched |
| `CLASSIFIER_MAX_ATTEMPTS` | `3` | Tries on a failing video before it is reported as unclassifiable |
| `CLASSIFIER_POLL_INTERVAL_S` | `5` | Wait between polls when idle or after a failure |
| `CLASSIFIER_BATCH_SIZE` | `20` | Videos per poll |
| `CLASSIFIER_FFMPEG_TIMEOUT_S` | `120` | Per-video frame sampling limit |
| `CLASSIFIER_MODEL_DIR` | `/models` | Where `nsfw.onnx` and `nsfw.json` are; the image bakes them in |
| `PORT` | `3007` | HTTP port |

## On AWS

The `classifier` service in `infra/dev-server/compose.yaml` runs on the AWS
host whenever Ozone does (the `classifier` profile, enabled by
`infra/aws/scripts/deploy.sh`; a `CLASSIFIER=off` parameter stops it). It
has a 384 MB memory limit against the roughly 210 MB measured peak, and
publishes `/status` on the host's loopback only, at `127.0.0.1:4111`.

| Variable | Value on AWS |
|---|---|
| `CLASSIFIER_OZONE_URL` | `http://ozone:3000` (Compose network; the public hostname refuses Basic auth) |
| `CLASSIFIER_OZONE_DID` | `did:web:mod.dev.openreel.social` |
| `CLASSIFIER_OZONE_ADMIN_PASSWORD` | The `PDS_ADMIN_PASSWORD` parameter, which Ozone also uses |
| `CLASSIFIER_MEDIA_URL` | `MEDIA_PUBLIC_URL` (CloudFront, `https://media.dev.openreel.social`), or `http://media-cdn:8080` when media is on the host |
| `CLASSIFIER_NSFW_THRESHOLD`, `CLASSIFIER_HASH_LIST` | Parameter Store values when set; otherwise 0.5 and none |

`CLASSIFIER_APPVIEW_URL` is not set: Ozone pushes takedowns to the AppView
itself. The image is built by the `classifier-image` job in
`.github/workflows/deploy-aws.yml`, tagged by the git tree of
`services/classifier`, and rebuilt only when that changes. Turning it on,
checking it has labeled the existing videos, and only then turning on
`FEEDGEN_SAFE_ONLY` are steps 8 to 10 of the activation checklist in
`infra/README.md` (*Moderation*).

## Supplying a known-bad hash list

OpenReel ships no hashes and must never commit any. Lists of known child
sexual abuse material are distributed only to vetted organisations, for
example through the Tech Coalition, Meta's ThreatExchange, or NCMEC's
industry programmes, under agreements that govern storage and use. An
operator who has one:

1. Converts it to PDQ if needed. PhotoDNA and MD5 lists cannot be converted;
   they need their own matchers.
2. Writes a text file with one hash per line: 64 hex digits, optionally
   followed by a space and an identifier echoed in the takedown comment.
   Lines starting with `#` are comments. This is python-threatexchange's
   hex encoding.
3. Mounts it read-only into the container, outside the repository, and
   sets `CLASSIFIER_HASH_LIST` to its path. The worker loads it at start;
   restart to pick up changes.

A matching frame takes the post down in Ozone at once and never reaches
review. Treat the list itself as sensitive: do not log it, copy it into
images, or keep it in Parameter Store values readable by other services.

## Re-running

The cursor is the `sync_cursor` row named `classifier`. Deleting it makes
the worker backfill every ready video. Events Ozone already recorded for the
same model version and blob are refused as duplicates, so only new outcomes
are added. A new model version (`MODEL_NAME` in `scripts/export_model.py`
and the image) re-labels everything.

```sql
delete from sync_cursor where name = 'classifier';
```

## Limits

- One instance only: the cursor is not shared between workers.
- A post that reuses an already-classified blob later (the same author
  posting the same upload again) is not labelled, because the blob does not
  become `ready` again.
- `did:web` authors' videos never transcode (ADR-0006), so they are never
  classified either.
- Audio and graphic violence are not classified yet (ADR-0013, *Deferred*).
