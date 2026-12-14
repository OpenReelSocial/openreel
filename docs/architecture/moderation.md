# Moderation

How moderation reaches the viewer, and what each part of the system owes the
others. The design is the project plan's three layers (§5.8): a baseline
labeler every client uses, any number of optional labelers on top, and an
automated classifier that proposes labels for human review. Moderation acts on
reach, not storage: a hidden post still exists on its author's PDS.

The iOS client side is built. On AWS, takedowns and reports work, Ozone is
hosted as the baseline labeler, the AppView subscribes to it, and the
classifier labels every video, once the activation checklist in
`infra/README.md` (*Moderation*) has been run; until then the client sees no
labels from labelers. Locally, no labeler runs and reports fail with a clear
message.

## Client behaviour (iOS, done)

Label interpretation lives in `OpenReelATProto/Moderation/` (`ModerationPolicy`,
unit-tested); the app's UI is under `apps/ios/Sources/OpenReel/Moderation/`.

**Where labels come from**

- `postView.labels` (`social.openreel.video.defs#postView`): an array of
  `com.atproto.label.defs#label` the AppView attaches. Labels whose `uri` is the
  post or the author's DID apply. The client resolves retractions (`neg`, by
  `cts` order) and drops expired labels (`exp`), so the AppView may send raw
  label history.
- The record's own `labels` (`com.atproto.label.defs#selfLabels`): content
  warnings the author set in the composer. These already work end to end,
  because the AppView passes the record through unchanged.

**What the values do** (viewer preferences in Account → Moderation; defaults
shown)

| Value | Category | Default | Effect |
| --- | --- | --- | --- |
| `nsfw` (also `porn`, `sexual`, `nudity`) | Adult content | Blur | Cover with "Show video"; playback paused until revealed |
| `graphic-violence` (also `graphic-media`, `gore`) | Graphic violence | Blur | Same |
| `misinformation` | Misinformation | Label | Badge on the reel |
| `spam` | Spam | Label | Badge on the reel |
| `!warn` | — | Always | Generic blur, regardless of preferences |
| `!hide`, `!takedown` | — | Always | Removed from the feed; not revealable (ignored as self-labels) |
| `safe`, anything else | — | — | Nothing shown |

Each category can be set to Show, Blur/Label, or Hide. Hide filters the post out
of the feed client-side.

**What the client sends**

- Every `getFeed` carries `atproto-accept-labelers: <baseline DID>;redact` once
  the baseline labeler's DID is set (see below). Nothing is sent while it's unset.
- Reports: the reel's action fan (hold the heart) has **Report**. It calls
  `com.atproto.moderation.createReport` on the viewer's PDS with
  `atproto-proxy: <baseline DID>#atproto_labeler`, or with no proxy header when
  no labeler is configured, in which case the PDS uses its own report service.
  Subjects are `com.atproto.repo.strongRef` (a video) or
  `com.atproto.admin.defs#repoRef` (an account); reasons are the
  `com.atproto.moderation.defs#reason*` values.
- The composer has **Content warning** toggles (Adult content, Graphic
  violence) that write self-labels `nsfw` / `graphic-violence` on the post.

## Backend to do

Roughly in the order that unlocks the most. Items 2–4 are proposed in
[ADR-0009](../adr/0009-ozone-moderation-service.md): upstream Ozone as the
baseline labeler, report service, and review UI, with the AppView changes it
needs.

1. ~~**Takedowns (#120).**~~ Done: `make takedown` (procedure in
   `infra/README.md`) calls `com.atproto.admin.updateSubjectStatus` on the PDS
   and the AppView. The AppView drops the account or record (videos, comments,
   likes) and won't index it again, and the media worker deletes the renditions
   and invalidates them on CloudFront. The client needs nothing extra: a post
   the AppView stops returning disappears from the feed.
2. ~~**Reports reach someone.**~~ Done on AWS (ADR-0009, phase 1): the PDS
   forwards reports to Ozone, and `make aws-reports` lists them. Until the
   `OZONE_SIGNING_KEY_HEX` parameter exists, and locally, Report still shows
   "Reporting isn't set up on this server yet."
   - ~~**Ozone talks to the AppView.**~~ Done (ADR-0009, AppView changes 1
     and 2); see [Ozone and the AppView](#ozone-and-the-appview) below.
3. **Baseline labeler.** Hosted on AWS (ADR-0009, phase 2): upstream Ozone at
   `https://mod.dev.openreel.social`, identity
   `did:web:mod.dev.openreel.social`. Ozone serves that DID's document (an
   `#atproto_labeler` service and an `#atproto_label` key), signs labels with
   the `OZONE_SIGNING_KEY_HEX` parameter, and serves
   `com.atproto.label.subscribeLabels` / `queryLabels` and the moderators'
   review UI. Moderators are accounts on our first PDS listed in the
   `OZONE_ADMIN_DIDS` / `OZONE_MODERATOR_DIDS` / `OZONE_TRIAGE_DIDS`
   parameters. The UI resolves DIDs in the private PLC at
   `https://plc.dev.openreel.social` (read-only). Turning it on needs DNS
   records and parameters; the steps are the activation checklist in
   `infra/README.md` (*Moderation*).

   What it relies on from the rest of the backend:

   | Ozone calls | On | Auth | Status |
   | --- | --- | --- | --- |
   | `com.atproto.admin.getAccountInfos`, `com.atproto.repo.getRecord` (subject details in the UI) | AppView, `http://appview:3001` | Ozone service auth, `aud` = `OZONE_APPVIEW_DID` (default `did:web:dev.openreel.social`) | Done (AppView change 1) |
   | `com.atproto.admin.updateSubjectStatus` (takedown push) | AppView | Same | Done (AppView change 2) |
   | `com.atproto.admin.updateSubjectStatus` | First PDS, `http://pds:3000` | Service auth, `aud` = `did:web:dev.openreel.social`; the PDS trusts it through `PDS_MOD_SERVICE_DID` | Works once `mod.` is live |
   | DID resolution (reporters, moderators, subjects) | `https://plc.dev.openreel.social` | None | Works once `plc.` is live; before that, dev mode against `http://plc:8080` |

   To verify Ozone's tokens, a service resolves `did:web:mod.dev.openreel.social`
   at `https://mod.dev.openreel.social/.well-known/did.json` and checks the
   `#atproto_label` key. Labels arrive on
   `wss://mod.dev.openreel.social/xrpc/com.atproto.label.subscribeLabels`.
4. ~~**AppView attaches labels.**~~ Built; see
   [Labels in the AppView](#labels-in-the-appview). On AWS, `deploy.sh` sets
   `LABELERS=did:web:mod.dev.openreel.social=http://ozone:3000` once Ozone's
   hostname serves its `did:web` document: the key comes from that public
   document, the label stream from Ozone over the Compose network. Echoing
   self-labels into `labels` is not done; the client reads them from the
   record.
5. **Feed generators.** Done, apart from switching safe-only on: `spam` from
   the baseline labeler sinks posts to the end of discovery feeds
   (`FEEDGEN_BASELINE_LABELER`, Ozone's DID on AWS), and `FEEDGEN_SAFE_ONLY=on`
   admits only `safe` posts (safe-by-default, plan §5.8.1). On AWS it is a
   Parameter Store value, off until the classifier has labeled the existing
   videos (checklist step 10 in `infra/README.md`). See "Moderation labels" in
   [feeds.md](feeds.md#moderation-labels).
6. ~~**Turn it on in the client.**~~ Done for AWS:
   `Backend.baselineLabelerDID` in `apps/ios/Sources/OpenReel/Backend.swift`
   is `did:web:mod.dev.openreel.social` there, which enables the header,
   report routing, and the labeler's name in the UI. The Hetzner and local
   backends have no labeler and keep `nil`. Reports from a build with it set
   need `mod.` live, because the PDS resolves Ozone's `did:web` to proxy
   them.
7. **Automated classification.** Deployed on AWS beside Ozone (below and
   [classifier.md](classifier.md#on-aws)). Follow-ups: a moderator identity
   with service auth instead of the admin password (ADR-0013), graphic
   violence, audio.

Bluesky video posts (ADR-0015, off by default) are moderated by Bluesky's
own labeler, which the AppView always applies to them (its `!takedown` and
`!hide` remove them), as well as by everything above. The classifier does
not scan them, so they never pass safe-only discovery. See
[bluesky-videos.md](bluesky-videos.md#moderation).

## Ozone and the AppView

Ozone reads the accounts and records it shows moderators from the AppView,
and pushes moderators' takedowns to it, as Bluesky's AppView serves them
(ADR-0009). The AppView offers three `com.atproto.*` methods to it:

| Method | Answers |
| --- | --- |
| `com.atproto.admin.getAccountInfos` | `accountView`s (`did`, `handle`, `indexedAt`) for the DIDs the index knows. Unknown DIDs are left out; a handle that is missing or malformed is `handle.invalid`. |
| `com.atproto.repo.getRecord` | An indexed post or comment as indexed (`uri`, `cid`, `value`). Anything else, including other collections, another `cid`, and taken-down records, is `RecordNotFound` (400), so Ozone fetches it from the author's PDS. |
| `com.atproto.admin.updateSubjectStatus` | Applies or lifts a takedown exactly as `make takedown` does (see `infra/README.md`). Blob subjects (`repoBlobRef`) are refused with 400; taking down the record removes its renditions. |

**Authentication** is AT Protocol service auth, verified by
`verifyServiceAuth` in `packages/service-core` (shared with feedgen, which
verifies viewers with it; ADR-0012):

- The issuer must be listed in `MOD_SERVICE_DIDS`. Ozone signs as
  `<its DID>#atproto_labeler` with its `#atproto_label` key; a bare DID is
  checked against `#atproto`. Unlisted issuers are refused before any DID
  document is fetched.
- `aud` must be `APPVIEW_DID` (Ozone's `OZONE_APPVIEW_DID`), `lxm` the method
  called, and the token unexpired (no leeway, as upstream). Unlike Bluesky's
  AppView, a labeler token without `lxm` is refused.
- `did:web` issuers are resolved only if listed, only from
  `https://<host>/.well-known/did.json`, without redirects, with a timeout and
  a 64 KB limit. Ports, paths, IP literals, and single-label hosts are refused.
  Keys are cached for five minutes; a failed signature refetches the document
  at most every 30 seconds.
- On `updateSubjectStatus`, a Bearer token is only checked as service auth and
  anything else only as the Basic admin password, which keeps working. The
  read methods do not accept the admin password. With `MOD_SERVICE_DIDS`
  empty, the read methods answer 501.

The AppView logs each takedown with its caller (`admin` or the issuer).

## Labels in the AppView

Code: `services/appview/src/labels/`. Storage: the `label` table
(`packages/db/src/migrations/0008_labels.ts`).

**Ingestion.** `LABELERS` lists the labeler DIDs to subscribe to
(`did:plc` or `did:web`); empty turns labels off. For each, the AppView:

1. Resolves the DID document (`did:plc` from `PLC_URL`, `did:web` from
   `https://<host>/.well-known/did.json`) and takes the `#atproto_label`
   key and the `#atproto_labeler` endpoint. An entry may add `=<base URL>` to
   connect elsewhere (a private address), but the key always comes from the
   document.
2. Connects to `com.atproto.label.subscribeLabels` with its saved cursor
   (`sync_cursor`, `appview:labels:<did>`; 0 the first time, which replays
   every label) and reads `#labels` frames (DAG-CBOR header and body).
3. Verifies every label: it matches `com.atproto.label.defs#label`, its `src`
   is the labeler, its subject is an AT-URI or DID, and `sig` verifies with
   the labeler's key over the DAG-CBOR encoding of the label without `sig`
   (`@atproto/crypto`, `@atproto/lex-cbor`). Unsigned, badly signed, and
   foreign labels are logged and dropped. If a signature fails, the key is
   looked up again (at most once a minute) in case the labeler rotated it.
4. Stores a frame's accepted labels and its `seq` in one transaction, so a
   restart resumes exactly after the last stored frame. On an error frame, a
   frame it cannot parse, or a dropped connection, it reconnects with backoff
   (1 s doubling to 60 s).

The table keeps the newest label (by `cts`) per labeler, subject, subject
version (`cid`, or none) and value, negations included, so a replayed older
label cannot undo a retraction. Effective labels are the rows that are not
negations and have not expired.

**Attaching.** `getFeed`, `getAuthorFeed`, and `getComments` read
`atproto-accept-labelers` (comma-separated DIDs, each optionally `;redact`;
at most 20). Only labelers in `LABELERS` count; others are ignored, since the
AppView has no labels from them. Each `postView`/`commentView` gets the
effective labels from those labelers on its record (unpinned, or pinned to the
CID served) and on its author's DID. Labels are served without `sig`. For a
`;redact` labeler, a post or comment it labeled `!hide` or `!takedown`
(directly or through its author) is left out, and `getComments` on a video it
hides answers `NotFound`. Redaction happens after paging, so a page can be
short without being the last. The response names the labelers applied in
`atproto-content-labelers` (with `;redact` where it applied) and sends
`Vary: atproto-accept-labelers`. Without the header, nothing is attached.

## Automated classification (layers 1 and 3)

Proposed in [ADR-0013](../adr/0013-automated-classification-pipeline.md);
operating details are in [classifier.md](classifier.md). `services/classifier`
(Python) scans each video once the media worker marks its renditions
`ready`. It samples 8 frames from the smallest rendition and acts through
Ozone, so every automated decision lands in the same queue and event history
as human ones:

| Scan | Ozone event | Result |
| --- | --- | --- |
| A frame's PDQ hash matches the operator's known-bad list (layer 1) | `modEventTakedown` | Blocked at once; Ozone applies `!takedown` |
| NSFW score ≥ threshold (layer 3) | `modEventReport` | In the review queue with the candidate label `nsfw`; a moderator confirms it or labels the post `safe` |
| Otherwise | `modEventLabel` `safe` | Discovery feeds with `FEEDGEN_SAFE_ONLY` admit it |

It fails closed. While the classifier is down, behind, or cannot reach
Ozone, new posts are playable but get no `safe` label, so safe-only feeds
leave them out. On restart it resumes from its cursor. A video it cannot
process is reported for review instead of being passed. The hash list is
empty unless an operator supplies one. Audio transcripts and graphic
violence are not classified yet.

## Testing the client before the backend exists

- **Self-labels, on a real backend:** post a video with a content warning
  toggled on. It plays in the feed behind a blur cover.
- **A labeler of your own:** launch a Debug build from Xcode with
  `OPENREEL_LABELER_DID=did:plc:…` in the scheme's environment to send the
  header and proxy reports to that labeler.
- **Previews:** `MockReelProvider` includes a reel labeled `nsfw` and one labeled
  `misinformation` from a mock labeler.
