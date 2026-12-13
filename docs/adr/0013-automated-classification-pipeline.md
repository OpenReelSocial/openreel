# ADR-0013: Automated classification pipeline

- **Status:** Proposed
- **Date:** 2026-12-13
- **Deciders:** (proposed; for team review)

## Context

The plan's moderation design (§5.8.1) has an automated layer under the
human one. Layer 1 blocks known illegal content by perceptual hash matching.
Layer 3 classifies frames and audio and proposes labels for a human to
confirm "via an Ozone-compatible interface". Discovery feeds are meant to be
safe by default: a video enters them only after it passes the scan. The
decision table (§5.8.2) gives the scan three outcomes: a hash match is
blocked at once, a score above a threshold is flagged for review, and
anything else is labelled `safe`. §6.4 warns that classification must not
become a bottleneck in the upload flow.

What exists:

- ADR-0002 confines Python to `services/classifier/`, linted by Ruff and
  tested with pytest, and keeps CPU-bound inference out of the Node services.
- The media worker (ADR-0006) claims `video_media` rows with
  `FOR UPDATE SKIP LOCKED`, publishes HLS renditions (H.264 720p and 360p, no
  upscaling, plus a poster) and sets the row `ready` with `ready_at` and
  `duration_ms`. Renditions are served by the media CDN (local nginx,
  CloudFront on AWS) at `/<did>/<cid>/playlist.m3u8`.
- Ozone is the baseline labeler at `did:web:mod.dev.openreel.social`
  (ADR-0009). It signs labels created by moderation events and serves them
  on `subscribeLabels`. It runs on the AWS host's Compose network as
  `http://ozone:3000`, with the operator's admin password for Basic auth.
- The AppView consumes the baseline labeler's labels, and the feed generator
  can admit only posts labelled `safe` by it (`FEEDGEN_SAFE_ONLY`, default
  off; PR #153). Nothing issues `safe` yet.
- The shared AWS host is a `t3a.large`: 2 vCPUs and 8 GB for every service,
  with no GPU. Ozone alone takes about 1 GB.
- OpenReel has no access to NCMEC, PhotoDNA, or any other known-bad hash
  list.

## Decision

Add `services/classifier/`, a Python worker that classifies each video once
its renditions are ready and records the outcome in Ozone.

**Trigger: follow `video_media` with a cursor.** The worker polls for rows
with `status = 'ready'` and `ready_at` after its cursor, oldest first, and
stores the cursor in the existing `sync_cursor` table under the name
`classifier`. The cursor passes a video only after every post using it has
been acted on, and rows sharing a `ready_at` pass together. There is no new
table, migration, or queue. The media worker is unchanged and the upload
path never waits for classification: transcoding finishes as before, and the
video is playable, but stays out of safe-only feeds until it is scanned.

**Input: frames from the smallest rendition.** The worker fetches the
multivariant playlist from the media CDN over HTTP, picks the
lowest-bandwidth variant, and decodes it once with single-threaded ffmpeg,
keeping 8 frames spread evenly over the video. Reading through the CDN means
the same code works against local nginx and CloudFront without access to the
media store. ffmpeg accepts network protocols only, so a playlist cannot
read local files.

**Hash matching (layer 1).** Each frame is hashed with PDQ, Meta's open
perceptual hash. PDQ is the format industry hash-sharing programs
(ThreatExchange, the Tech Coalition) exchange, so an operator who joins one
can load its list unchanged. Hashes come from a text file named by
`CLASSIFIER_HASH_LIST`, one 64-digit hex hash per line, and a frame matches
when it is within 31 bits (Meta's recommended distance) of a listed hash.
Frames with a PDQ quality below 50, such as black frames, are ignored. The
default list is empty, so nothing matches. OpenReel ships no list and keeps
none in the repository.

**Frame classifier (layer 3).** `Marqo/nsfw-image-detection-384`, a ViT-Tiny
fine-tuned to tell NSFW from SFW images, under Apache-2.0. It is 22 MB with
5.7 M parameters, and its authors report 98.6 % accuracy on their test set.
It runs on ONNX Runtime with one thread. A Docker build stage downloads the
weights at a pinned revision, checks their SHA-256, converts them to ONNX
with PyTorch, and checks that ONNX Runtime agrees with PyTorch. The runtime
image contains no PyTorch, and the repository contains no weights. Vertical
frames are scored as overlapping square crops (two for 9:16) because the
model sees a center square. A video's score is its highest frame score.
Only `nsfw` is proposed in this first cut.

| Model | License | Size | Why |
|---|---|---|---|
| **Marqo/nsfw-image-detection-384** (chosen) | Apache-2.0 | 22 MB, ViT-Tiny | Smallest. Its authors report the best accuracy of the three on their test set. About 150 ms per crop on one CPU thread |
| AdamCodd/vit-base-nsfw-detector | Apache-2.0 | 344 MB (88 MB int8 ONNX), ViT-Base | Ships ONNX, but ViT-Base at 384 px needs about 15 times the compute |
| Falconsai/nsfw_image_detection | Apache-2.0 | 343 MB, ViT-Base at 224 px | Larger, and less accurate in Marqo's comparison |
| GantMan nsfw_model, Bumble private-detector | MIT, Apache-2.0 | 17–200 MB | TensorFlow/Keras: a second ML runtime to ship |

**Outcomes go through Ozone's `tools.ozone.moderation.emitEvent`,** with
the admin password as Basic auth and a configured DID as `createdBy`:

| Scan result | Event | Effect |
|---|---|---|
| Hash match | `modEventTakedown`, with the video blob | Ozone records the takedown and applies `!takedown`. Its daemon pushes it to the AppView and PDS where configured. If `CLASSIFIER_APPVIEW_URL` is set, the classifier also calls the AppView's `updateSubjectStatus` itself, so the post leaves feeds and its renditions are deleted at once |
| Score ≥ `CLASSIFIER_NSFW_THRESHOLD` (default 0.5) | `modEventReport`, reason `reasonSexual` | The post opens in Ozone's review queue. The comment names the candidate label and the score. A moderator applies the label or labels the post `safe` |
| Otherwise | `modEventLabel` creating `safe` | Ozone signs `safe` as the baseline labeler. The AppView ingests it, and safe-only feeds admit the post |

Each event is applied to every indexed post using the blob, as a strongRef
to the post's URI and CID. This matches the feed generator, which accepts
labels pinned to the served CID. Each event also carries an `externalId`
built from the outcome, the model version, and the blob CID. Ozone refuses a
repeat as `DuplicateExternalId`, and the worker treats that as success, so
replays and retries do not create duplicate reports. Events are used rather
than `com.atproto.moderation.createReport` because creating labels needs a
moderator credential anyway, and `createReport` would also need an account
signing in through a PDS. One credential covers all three outcomes.

**Failure behaviour.** Classification can only withhold `safe`, never grant
it by default.

- **Classifier down or behind:** posts are playable but have no `safe`
  label, so safe-only feeds leave them out. On restart the worker resumes
  from its cursor and catches up. Without a stored cursor it backfills every
  ready video.
- **Ozone, the AppView, or the media CDN unreachable or returning 5xx:**
  the worker retries the same video every poll interval, indefinitely,
  without spending an attempt. Nothing behind it is labelled meanwhile.
- **One video failing for good** (ffmpeg, the model, or a 4xx from Ozone,
  three attempts): the worker reports it to Ozone as unclassifiable, reason
  `reasonOther`, so a human looks at it, and moves on. It never gets `safe`.
- **No Ozone configured** (local Compose by default): dry run. Verdicts are
  logged and the cursor is kept only in memory, so turning Ozone on later
  classifies everything for real.

**Deferred.** Audio transcripts are not classified in this cut. Speech
recognition (Whisper tiny or base, 75–150 MB) plus a text classifier would
roughly triple the CPU cost per video on a 2-vCPU host that also
transcodes. The plan's main safety case, explicit and graphic imagery, is
visual. Spoken hate speech and misinformation need a text-moderation model
we have not evaluated, and their labels (`misinformation`) are judgement
calls a human makes anyway. Graphic violence is also deferred: no small,
openly licensed classifier for it was found, and CLIP zero-shot needs a
model 25 times larger. Federated learning (plan §5.8.1) is out of scope.

## Alternatives considered

| Option | Why not |
|---|---|
| Trigger with a Redis list or a new queue | A new infrastructure primitive. Polling a cursor over the table the media worker already maintains costs one indexed query every 5 s. |
| A `video_classification` table (new migration) | Would record per-video results in our database, but Ozone already keeps every event and label, with history. The migration would also collide with concurrent `packages/db` work. Revisit if feeds need scores rather than labels. |
| Classify in the media worker, before `ready` | Couples transcoding to inference and puts Python ML in a Node service (ADR-0002), and a slow model would delay playback (§6.4). |
| Classify the PDS blob instead of a rendition | Downloads and decodes the full-resolution original. The 360p rendition is a fraction of the size and is what viewers see. |
| `com.atproto.moderation.createReport` for flags | Needs an account and PDS session or service auth, and still cannot create `safe`. |
| A dedicated moderator account with service auth instead of the admin password | Better least privilege, but it needs a PDS account, its signing key or an app password in the classifier, and an entry in `OZONE_MODERATOR_DIDS`. A follow-up once Ozone's moderator roles are set up on AWS. |
| pHash or dHash (`imagehash`) | Hashes no shared list uses. PDQ has the same cost and is interoperable. |
| PyTorch at runtime | About 700 MB more image and 200–300 MB more RAM than ONNX Runtime for the same model. |
| A `safe`/review gray zone (two thresholds) | A video between them would get neither `safe` nor review, staying out of discovery with nobody looking. One threshold sends every non-safe video to a person. |

## Consequences

- A second runtime (Python 3.12, uv) is in the repository and CI, as
  ADR-0002 anticipated. Its checks are a separate `make classifier-check`
  and CI job, not part of `make check`.
- Turning on `FEEDGEN_SAFE_ONLY` now has something to admit. Until the
  classifier runs against Ozone, turning it on empties discovery feeds.
- Every new video produces one Ozone event per post, which adds to Ozone's
  event log and label stream. At current volume this is negligible.
- False positives land in the review queue. A video with one ambiguous frame
  goes to review, because the score is a maximum. False negatives get `safe`
  with no human check. Raising the frame count or lowering the threshold
  trades queue load for recall.
- The classifier holds Ozone's admin password, the strongest moderation
  credential. It runs only on the Compose network and never logs the
  password. Moving to a scoped moderator identity is a follow-up.
- Measured locally: about 2.5 s per 9:16 video (8 frames, two crops each)
  on one thread. The process peaks at about 200 MB resident (see the PR). It
  fits on the shared host beside Ozone, but the AWS deploy is a follow-up.
- Against a real Ozone 0.1.111 (the published image) all four events were
  accepted. `safe` and `!takedown` came back from `queryLabels` signed and
  pinned to the post CID, the report opened the subject for review, and
  repeats were refused as duplicates. Two findings shaped the code. Ozone
  rejects floats, which the AT Protocol data model does not allow, so scores
  in event metadata are strings. And Ozone fails (HTTP 500) on a takedown that
  names a blob when it pushes takedowns to no service, so naming the blob can
  be turned off (`CLASSIFIER_TAKEDOWN_BLOBS`). With the pushes that the AWS
  Ozone configures, the blob is named and the PDS stops serving it.
- The hash list mechanism is real, but it is only as good as the list an
  operator supplies. With the default empty list, layer 1 does nothing.
- Reversal is cheap: stop the service. Labels already issued stay in Ozone
  and can be negated in bulk.

## Revisit if

- Classification lags uploads persistently (a backlog in `/status`). Then
  run more workers, which needs row claiming instead of a single cursor,
  or move the classifier to its own instance.
- The review queue fills with false positives at the default threshold.
- A suitable open model for graphic violence or spoken content appears, or
  the host gains the headroom for Whisper.
- OpenReel joins a hash-sharing program whose format is not PDQ (for
  example video-level TMK+PDQF), or gains PhotoDNA access.
- Feeds need classifier scores rather than labels, which would justify a
  results table.
