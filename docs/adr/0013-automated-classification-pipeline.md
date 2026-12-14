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

**Deferred.** Audio transcripts are not classified in this cut (the
2026-12-13 amendment below adds them, off by default). Speech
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

## Amendment (2026-12-13): screening states for authors, and audio screening

The plan's row 31 asks for "automated frame and audio screening before feed
discovery, with pending, blocked, failed, and approved processing states".
The cut above screened frames and acted through Ozone, but nobody could see
where a video stood, and audio was deferred. This amendment adds both. It
changes nothing above unless stated.

### Screening states, shown to the author only

**States.** `social.openreel.video.defs#moderationState`, a string with
`knownValues` (clients read an unknown value as `pending`, never as approved):

| State | Meaning | Wording in the app |
|---|---|---|
| `pending` | Processing, or not screened yet | "Screening…" |
| `approved` | The baseline labeler labelled it `safe` | (nothing) |
| `review` | The classifier reported it; no moderator decision yet | "In review" |
| `labeled` | The baseline labeler put another label on it (a moderator confirmed `nsfw`) | "Has a content label" |
| `blocked` | Taken down here, or `!takedown`/`!hide` from the baseline labeler | "Not shown in feeds" |
| `failed` | Transcoding failed, or the classifier could not process it | "Couldn't be checked" |

`labeled` is not in the plan's list. Without it, a post a moderator reviewed
and labelled would stay "in review" forever, or be called approved when
safe-only feeds still leave it out.

**Derived on read, from data the AppView already has.** Nothing stores the
state itself. In order: a takedown (`moderation_takedown`, on the post or its
author) or a blocking baseline label wins; then `video_media.status`
(`failed`, or not yet `ready`); then baseline labels on the post (any label
but `safe`, then `safe`); then the classifier's own outcome; else `pending`.
Labels come first because they follow moderators' later decisions; the
classifier's verdict is only its first word.

**One small migration.** Labels cannot say "reported, awaiting a moderator"
or "unclassifiable", and Ozone's review queue is not readable without a
moderator credential the AppView should not hold. So the classifier records
its outcome per blob in two new nullable columns, `video_media.screening`
(`safe`, `review`, `block`, `failed`) and `screened_at` (migration
`0011_video_screening`). This revisits the "no results table" alternative
above in the smallest form: two columns on the row the classifier already
follows, written only by the classifier, only after Ozone accepted the
events, and never in a dry run. Ozone keeps the authoritative history. A
database error while recording holds the cursor; the next poll re-sends the
events, which Ozone refuses as duplicates, and records them.

**Exposure: the author only, with service auth to the AppView.** A post in
review is a sensitive fact (it says the classifier thought it might be
sexual), so the state must never reach anyone else. The AppView learns who
is asking the way a feed generator does (ADR-0012): the app asks its PDS for
a service-auth token (`com.atproto.server.getServiceAuth`) with `aud` the
AppView's DID (`APPVIEW_DID`, already configured for Ozone, ADR-0009) and
`lxm` the method, and the AppView verifies it with the same
`verifyServiceAuth` (`did:plc` issuers, signature against the account's
`#atproto` key from our PLC directory). Then:

- `social.openreel.feed.getAuthorFeed` adds `moderationState` to each view
  when the verified issuer is the actor whose feed it is. Anyone else,
  including a signed-in viewer of someone else's profile, gets exactly what
  they got before. A present but invalid token is refused (401), as feed
  generators do; responses carrying states are `Cache-Control: private,
  no-store`, and every response varies on `Authorization`.
- `social.openreel.video.getModerationStates` (new, auth required) answers
  for up to 25 of the requester's own post URIs, including posts that never
  play (still transcoding, failed, or taken down: a takedown's row is gone
  but `moderation_takedown` still names it). Other accounts' URIs and unseen
  URIs are left out silently, so the method confirms nothing about posts
  that are not yours. The app polls it after posting.
- The baseline labeler is `BASELINE_LABELER`, default the first of
  `LABELERS`; `off`, or no labelers, turns states off. Without
  `APPVIEW_DID` or a baseline labeler, `getAuthorFeed` ignores the header as
  before and `getModerationStates` answers 501.

The app derives the AppView's DID as `did:web:<AppView host>`
(`did:web:dev.openreel.social` on AWS, matching `APPVIEW_DID`), overridable
in `AppViewClient`. Alternatives considered:

| Option | Why not |
|---|---|
| A `viewer` parameter, or an unauthenticated field | Anyone could read anyone's review state |
| Proxy through the author's PDS (`atproto-proxy`) | Needs the AppView's DID document resolvable by the PDS; the token is the same either way. Possible later (ADR-0012, *Revisit if*) |
| Show the state on every view, to everyone | Leaks review state; viewers already see the labels that matter to them |
| Query Ozone's subject status from the AppView | Needs a moderator credential in the AppView, and couples reads to Ozone's availability |
| A separate results table | Two columns on `video_media` say the same thing without a new table to join or clean up; they go when the renditions go |

Consequences: a signed-in author's own-profile load costs one cached token
fetch (per 30 minutes) and three indexed queries per page. The AppView now
resolves account keys from PLC for these two methods, as feedgen does.
Tokens are bearer tokens for up to 30 minutes; a captured one reveals that
author's own states and nothing more.

### Audio screening, off by default

**Decision.** `CLASSIFIER_AUDIO=on` adds a speech screen. Off (the
default), the classifier behaves exactly as before: nothing is downloaded,
loaded, or decoded, and the speech libraries are never imported.

- **Input:** the audio track of the same smallest rendition the frames come
  from (every rendition carries the same AAC track), the first
  `CLASSIFIER_AUDIO_MAX_S` (180) seconds, decoded once by single-threaded
  ffmpeg to 16 kHz mono with the same network-only protocol whitelist. A
  video without audio is empty, not an error.
- **Speech to text:** faster-whisper (MIT) on CTranslate2 (MIT), Whisper
  `tiny` (MIT; `base` selectable with `CLASSIFIER_AUDIO_MODEL`) as converted
  by Systran (MIT), int8 on one CPU thread, greedy decoding, its bundled
  Silero VAD (MIT) skipping non-speech, and the language fixed
  (`CLASSIFIER_AUDIO_LANGUAGE`, default `en`) to skip detection.
- **Text check:** a word list, matched as whole words and phrases. The
  default is the English "List of Dirty, Naughty, Obscene, and Otherwise Bad
  Words" (LDNOOBW, CC-BY-4.0, 402 terms), pinned to a commit. Operators can
  point `CLASSIFIER_AUDIO_LEXICON` at their own list, where a term may name a
  candidate label (`term<TAB>label`).
- **Outcome:** a match turns what would have been `safe` into review:
  `modEventReport` with `reasonRude`, the matched terms, a transcript excerpt
  (300 characters around the first match), and the candidate label if the
  list names one. On a video the frames already sent to review, the audio
  finding is added to that report. Audio never blocks, and never approves
  anything the frames would not: a clean transcript leaves the frames'
  verdict as it was. A decoding or transcription error is a failure like any
  other (retried, then reported as unclassifiable), never `safe`.
- **Weights and list** are downloaded on first start with audio on, from
  pinned revisions, each file checked against its SHA-256, into
  `CLASSIFIER_AUDIO_DIR` (mount a volume to keep them). If they cannot be
  fetched, the worker exits rather than run without the screen it was asked
  for. `python -m classifier.audio_assets DIR` fetches them ahead of time.
  None are in the image or the repository.

**Why not auto-approve or auto-block on audio.** The two stages compound
errors. Whisper `tiny` mishears and, on music or noise, can invent words; a
word list cannot tell a slur from a quotation, a reclaimed word, a lyric, or
a news report, and misses everything not on it. A match is a reason for a
person to listen, which is how the plan frames layer 3 ("proposes labels for
human review"). Blocking on it would take speech down on a guess; approving
because no listed word was heard would claim more than a list knows.

**Why a word list rather than a text classifier.** The small open toxicity
classifiers we looked at (Detoxify, `unitary/toxic-bert`: Apache-2.0, BERT
base, about 440 MB) are larger than Whisper `tiny` and would add a second
inference path for a signal a human checks anyway. A list costs no CPU, is
auditable line by line, and explains itself in the report. Its coverage of
hate speech specifically is weak (LDNOOBW is mostly sexual and profane
vocabulary, with some slurs). A curated list is the operator's job, and a
real classifier is a follow-up once there is review data to judge one by.

**Measured** on an AMD Ryzen 5 4600H laptop, the process pinned to one core,
faster-whisper 1.2.1, CTranslate2 4.9.3, int8, beam 1. Input: a 60 s
synthetic clip (15 s of a 440 Hz tone, 15 s of silence, 15 s of pink noise,
15 s of a 220 Hz tone; AAC 128 kb/s stereo, as the renditions carry). No
speech recordings or synthesis were used, so decoder cost on real speech is
not measured.

| Model | Disk | Load | Transcribe 60 s, VAD off | Transcribe 60 s, VAD on | Peak RSS |
|---|---|---|---|---|---|
| **tiny** (default) | 75 MB | 0.19 s | 2.84 s wall, 1.83 s CPU | 0.52 s | 279 MB (253 MB with VAD) |
| base | 142 MB | 0.39 s | 4.69 s wall, 4.63 s CPU | 0.33 s | 355 MB |

Decoding the audio from the rendition took 0.21 s. Importing the libraries
alone peaks at 71 MB, so `tiny` adds roughly 180–210 MB resident on top of
the ~200 MB the frame classifier uses. The VAD column is a floor (the VAD
discards tones and noise as non-speech). The VAD-off column is the encoder
cost of audio that is speech throughout, about 0.05× real time for `tiny`,
plus decoding the words, which we estimate at no more than that again.

**Latency and CPU impact.** Against about 2.5 s of frame work per video, a
30 s clip full of speech adds roughly 1.5–3 s, a 60 s clip 3–6 s, and the
180 s cap at most about 9–18 s, all on one thread. Silent and music-only
clips add well under a second. Classification stays off the upload path:
playback is never delayed, only the `safe` label. On the shared 2-vCPU host
this is the cost the *Deferred* paragraph worried about, which is why it
stays off by default; turning it on wants the host's transcoding load
checked first. The image grows by about 210 MB of libraries (PyAV 105 MB,
CTranslate2 83 MB, tokenizers 12 MB) whether audio is on or not, so that
turning it on takes one variable rather than a rebuild.

**False positives.** Casual speech is full of profanity and LDNOOBW lists a
lot of it, so with the default list the review queue will fill with videos
that only swear. Operators should replace the default with a narrower list
before turning audio on for real traffic; the default exists so the
pipeline works end to end. Forcing English also means other languages are
transcribed poorly and rarely match.

Revisit audio if the review queue fills with audio-only reports (narrow the
list, or evaluate a text classifier on the reviewed reports), the host gains
CPU headroom (`base`, or language detection), or a small, openly licensed
hate-speech model appears.
