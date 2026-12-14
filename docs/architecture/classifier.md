# Automated classifier

`services/classifier/` scans every published video and records the outcome
in Ozone: moderation layers 1 (hash matching) and 3 (automated
classification) from the plan's §5.8.1. The decisions and alternatives are
in [ADR-0013](../adr/0013-automated-classification-pipeline.md) and its
2026-12-13 amendment (screening states, audio). How the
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
                                                   │ (CLASSIFIER_AUDIO=on) speech → word list hit? review
                                                   ▼ else safe
Ozone ◀── tools.ozone.moderation.emitEvent (takedown | report | label 'safe')
  │ subscribeLabels
  ▼
AppView label table ──▶ feedgen (FEEDGEN_SAFE_ONLY admits only 'safe')
     + video_media.screening (the classifier's outcome) ──▶ the author's moderationState
```

## Layout

| Path | What |
|---|---|
| `src/classifier/worker.py` | The loop: cursor, retries, acting on verdicts |
| `src/classifier/db.py` | Reads `video_media` and `video_post`; writes `sync_cursor` (`classifier`) and `video_media.screening` |
| `src/classifier/frames.py` | Picks the smallest HLS variant and samples frames with ffmpeg |
| `src/classifier/hashing.py` | PDQ hashes and the known-bad list |
| `src/classifier/nsfw.py` | The ONNX NSFW model |
| `src/classifier/audio.py` | Speech screening: audio from the rendition, Whisper, the word list |
| `src/classifier/audio_assets.py` | Pinned, digest-checked downloads of the speech model and list |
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
| `CLASSIFIER_AUDIO` | `off` | `on` adds speech screening (below). Off changes nothing |
| `CLASSIFIER_AUDIO_MODEL` | `tiny` | `tiny` or `base` (faster-whisper) |
| `CLASSIFIER_AUDIO_DIR` | `/models/audio` | Where the model and default list are downloaded on first start; mount a volume to keep them |
| `CLASSIFIER_AUDIO_LEXICON` | — | Your own word list instead of the default |
| `CLASSIFIER_AUDIO_LANGUAGE` | `en` | Spoken language given to Whisper |
| `CLASSIFIER_AUDIO_MAX_S` | `180` | Seconds of audio transcribed, from the start |
| `PORT` | `3007` | HTTP port |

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

## What the author sees

After acting on a video, the classifier stores its outcome on the video's
row: `video_media.screening` is `safe`, `review`, `block`, or `failed`
(unclassifiable), with `screened_at`. A dry run stores nothing. The AppView
combines it with the baseline labeler's labels and takedowns into the
author-only `moderationState` (pending, approved, review, labeled, blocked,
failed); see [moderation.md](moderation.md#screening-states-author-only).

## Audio screening (off by default)

With `CLASSIFIER_AUDIO=on`, each video not already blocked by a hash match
also has its speech screened: the first `CLASSIFIER_AUDIO_MAX_S` seconds of
the smallest rendition's audio, decoded to 16 kHz mono by single-threaded
ffmpeg, are transcribed by faster-whisper (`tiny`, int8, one thread, VAD on)
and matched against a word list as whole words and phrases. Any match sends
the video to review (`reasonRude`, with the terms and a transcript excerpt)
instead of `safe`; it never blocks, and a clean transcript changes nothing.
A transcription error is retried, then reported as unclassifiable. Costs and
the reasoning are in the ADR-0013 amendment.

On the first start with audio on, the worker downloads the model (75 MB for
`tiny`) and the default list from pinned revisions, checks each file's
SHA-256, and keeps them in `CLASSIFIER_AUDIO_DIR`. If it cannot, it exits
instead of running without the screen. To fetch ahead of time, or for the
real-model test:

```sh
cd services/classifier && uv run python -m classifier.audio_assets .models/audio tiny
```

**The word list.** The default is the English list from
[List of Dirty, Naughty, Obscene, and Otherwise Bad Words](https://github.com/LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words)
(Shutterstock and contributors, CC-BY-4.0), downloaded, not copied into the
repository. It is mostly profanity, so expect videos that merely swear in
the review queue; for real traffic, supply a narrower list with
`CLASSIFIER_AUDIO_LEXICON`: one term per line, `#` for comments, and
optionally a tab and the label a moderator should consider
(`<term>	<label>`). Like the hash list, keep it out of the repository.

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
- Graphic violence is not classified yet (ADR-0013, *Deferred*). Audio is
  screened only with `CLASSIFIER_AUDIO=on`, by a word list, in one language.
