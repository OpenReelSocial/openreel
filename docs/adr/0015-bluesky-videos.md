# ADR-0015: Showing Bluesky video posts

- **Status:** Proposed
- **Date:** 2026-12-13
- **Deciders:** (proposed; for team review)

## Context

The project plan asks OpenReel to "support existing Bluesky accounts and
compatible video records", to test onboarding with them, and to "display
clear messages for unsupported content". Testing plan row 3 expects a
Bluesky test account to sign in, a supported Bluesky video to show its
author, description and playback, and deleted, unavailable or unsupported
videos to show an error rather than a playable post. The team chose to
**show Bluesky videos**: the AppView indexes Bluesky posts that carry a video
and OpenReel shows them in its feeds, read-only. Nothing is imported into or
republished from an OpenReel repository. Signing in with a Bluesky account
already works through OAuth (ADR-0004).

What exists, and what it constrains:

- **Ingest.** The AppView reads our own Jetstream, which reads our relay,
  which crawls only our PDSs (ADR-0008). Bluesky's accounts and posts never
  reach it. Bluesky's public Jetstream instances serve the whole network;
  with no filter, `app.bsky.feed.post` alone measured about 70 events a
  second (a short read-only check on 2026-12-13), of which roughly 1 in 100
  carried a video. Jetstream filters by collection and by account
  (`wantedDids`, at most 10,000, set with an `options_update` message after
  connecting with `requireHello`), not by embed type. With a DID filter,
  identity and account events are filtered too (checked against the public
  instance).
- **Host.** Everything runs on one 8 GB, 2-vCPU host (ADR-0007), beside
  Ozone and the classifier.
- **Identity.** Our AWS stack resolves DIDs in a private PLC directory
  (ADR-0005, ADR-0007). Bluesky DIDs live in the public `plc.directory`.
  `PlcResolver` takes one directory URL.
- **Playback.** Our media pipeline transcodes each video blob into HLS
  (ADR-0006) and the AppView derives `playlist`/`thumbnail` from the author
  DID and blob CID. Bluesky already serves HLS for every video post at
  `https://video.bsky.app/watch/<did>/<cid>/playlist.m3u8` and
  `.../thumbnail.jpg` (checked: 200 with a multivariant playlist of 360p and
  720p H.264; 404 for an unknown CID; CORS open). Transcoding Bluesky's
  videos ourselves would put every followed author's uploads on the 2-vCPU
  host.
- **Data model.** `social.openreel.video.defs#postView.record` is `unknown`
  and documented as the `social.openreel.video.post` record. Likes, comments
  and watch events are OpenReel records whose `subject` is a strongRef the
  indexers accepted only when it named a `social.openreel.video.post`.
- **Moderation.** The AppView already verifies and stores labels from
  labelers listed in `LABELERS` and attaches those the client accepts
  (ADR-0009). Discovery feeds can admit only posts our baseline labeler
  labeled `safe`; the classifier (ADR-0013) issues `safe` only for videos
  our media pipeline transcoded. Bluesky's moderation service is the labeler
  `did:plc:ar7c4by46qjdydhdevvrndac`, which labels the whole network.

## Decision

Bluesky videos are an AppView feature behind `BLUESKY_VIDEOS`, **off by
default**. With it off, nothing connects to Bluesky and any Bluesky posts an
earlier run indexed are deleted at startup.

### Source and volume: followed authors only, from a public Jetstream

- **Scope.** A Bluesky account is in scope when an OpenReel account follows
  it (the indexed follow graph, which holds only follows written on our
  PDSs), or when it is listed in `BLUESKY_AUTHORS`. The scope is capped at
  `BLUESKY_MAX_AUTHORS` (default 2,000; Jetstream's limit is 10,000), the
  allow-list first and then the most-followed accounts. OpenReel accounts
  (they follow someone or posted an OpenReel video), `did:web` accounts and
  taken-down accounts are left out. The AppView recomputes the scope every
  minute and stores it in a new table, `bluesky_author`.
- **Stream.** A second Jetstream subscription in the AppView connects to a
  public Bluesky Jetstream (`BLUESKY_JETSTREAM_URL`, default
  `wss://jetstream2.us-east.bsky.network/subscribe`, the v1 protocol our own
  Jetstream speaks) with `wantedCollections=app.bsky.feed.post` and the scope
  as `wantedDids`. Bluesky therefore sends only in-scope accounts' posts and
  identity and account events. While the scope is empty the subscription
  stays disconnected, because an empty DID filter means the whole network.
  It starts at the live tail and keeps its own cursor
  (`appview:bluesky:jetstream`). The consumer drops anything from an
  account outside the scope or for another collection, even if Jetstream
  sent it.
- **What is indexed.** A post is kept only if its `embed` is
  `app.bsky.embed.video`, or `app.bsky.embed.recordWithMedia` whose `media`
  is one, with a base32 CID video blob. Replies (which need their thread)
  and videos Bluesky presents as GIFs (`presentation: "gif"`) are skipped.
  Only this source's indexer may add Bluesky posts. The main indexer
  ignores them, apart from deletes.
- **Backfill.** When an account enters the scope, the AppView reads its
  newest 100 posts with `com.atproto.repo.listRecords` from the PDS its DID
  document names and indexes the video posts among them. The PDS is chosen
  by the author, so the request goes through the public-only client
  (`public-http.ts`: HTTPS on 443, public addresses only, no redirects, 5 s,
  1 MB). Up to 20 authors are backfilled per refresh, and a failure is
  retried behind the others. A follow added later is picked up on the next
  refresh. Neither path checks repository signatures: Jetstream's JSON and
  `listRecords` are trusted equally.
- **Leaving the scope** (no OpenReel account follows the account any more,
  it drops off the cap, or the feature is turned off) deletes its Bluesky
  posts, with their comments and stats, and the Bluesky labels stored for it.

### Identity: a second, public PLC directory for Bluesky authors only

The Bluesky source has its own indexer and resolvers built on
`BLUESKY_PLC_URL` (default `https://plc.directory`). Our accounts, labelers
in `LABELERS`, viewer service auth (feedgen) and Ozone keep using the
operator's `PLC_URL` unchanged. The public directory is an operator-chosen
URL, so it is fetched plainly, like `PLC_URL`. Handles come from the DID
document and are unverified, like every handle the AppView shows today.

### Playback: Bluesky's CDN, URLs derived by the AppView

For a Bluesky post the AppView sets `playlist` and `thumbnail` from
templates (`BLUESKY_PLAYLIST_URL`, `BLUESKY_THUMBNAIL_URL`, defaulting to
the `video.bsky.app/watch/{did}/{cid}/...` URLs above) filled with the
author DID and the embed's blob CID. This keeps ADR-0006's rule: media URLs
are derived by the AppView from the blob, not taken from record fields. Our
media pipeline does not fetch or transcode Bluesky videos, and there is no
`video_media` row for them, so the classifier never sees them either. The
aspect ratio comes from the embed. `durationMs` is omitted, because nothing
measured it.

A Bluesky post is considered playable as soon as it is indexed. Whether
Bluesky's CDN can still serve it is found out by the client.

### Data model and Lexicons

- `video_post` gains `source` (`openreel` | `bluesky`; migration
  `0010_bluesky_videos`). Bluesky posts are rows in the same table, with
  AT-URIs in `app.bsky.feed.post`, the post's `text` as `caption`, the
  embed's blob CID and aspect ratio, `visibility` `public`, and the record
  stored as written. Feeds, the author feed, stats, comments and takedowns
  therefore work on them unchanged.
- **`postView`:** no new field. The view's `record` is the original
  `app.bsky.feed.post`, `$type` included. That is the source marker, and it
  is the truth, where a separate field could disagree with it. The
  descriptions of `postView`, `record`, `playlist` and `labels` now say so,
  and that clients should show a record `$type` they do not recognize as
  unsupported.
- **Likes, comments and watch events** on a Bluesky post are OpenReel
  records (`social.openreel.engagement.like`, `social.openreel.video.comment`,
  `social.openreel.engagement.watchEvent`) with the Bluesky post's AT-URI
  and CID as `subject`. They count in OpenReel and are invisible to Bluesky,
  which is what an OpenReel like of an OpenReel video already is. The three
  `subject` descriptions widen from "the `social.openreel.video.post`" to
  "the video post: a `social.openreel.video.post`, or an `app.bsky.feed.post`
  with a video embed that an OpenReel AppView shows". This is a semantic
  widening of published fields: additive for writers, but a strict
  third-party reader that assumed the old meaning would skip such records.
  It is flagged for review.
- **iOS** reads `$type`. For an `app.bsky.feed.post` the caption is `text`,
  the tags are `tags` plus `#tag` facets, the alt text is the video embed's
  `alt`, and self-labels are read as before. The reel says "From Bluesky".
  A record with an unknown `$type` is shown as "This post isn't supported in
  this version of OpenReel." and never played. A Bluesky video whose
  playlist fails to load (deleted, removed, CDN down) shows "This Bluesky
  video isn't available. It may have been deleted, or Bluesky's video
  service may be down."

### Feeds

- **Following** shows Bluesky posts by followed authors, newest first like
  any other post. The viewer chose those accounts.
- **Discovery feeds** (Latest, Friends of friends, Popular, Trending, the
  personalized feeds) leave Bluesky posts out by default. They share
  `discoverablePosts`, which applies the rule. `FEEDGEN_BLUESKY_DISCOVERY=on`
  admits them, but only those with no self-labels and no current label from
  `FEEDGEN_BLUESKY_LABELER` (default Bluesky's moderation service) on the
  post or its author.
- **Safe-only** (`FEEDGEN_SAFE_ONLY=on`) admits only posts our baseline
  labeler labeled `safe`. Nothing labels Bluesky posts `safe`, so they stay
  out unless a moderator labels one by hand.
- `spam` from the baseline labeler and the unlisted rule apply as for any
  post. `playablePosts` treats a Bluesky post as playable without a
  `video_media` row.

### Moderation

- **Bluesky's labels.** With the feature on, the AppView subscribes to
  `BLUESKY_LABELER` (default `did:plc:ar7c4by46qjdydhdevvrndac`; `off` for
  none), resolved in the public PLC directory. To stay small on a shared
  host it starts at the stream's live position rather than replaying
  Bluesky's whole label history. It drops labels whose subject is not an
  in-scope account or one of its records before checking their signatures,
  and saves its cursor at most every 10 s while nothing matches. When an
  account enters the scope, the labels Bluesky already has on it are
  fetched with `com.atproto.label.queryLabels` and verified the same way.
  The labeler may not also be listed in `LABELERS`.
- **Applying them.** Hydration applies Bluesky's labeler to every Bluesky
  post as if the client had asked for it with `;redact`: Bluesky's
  `!takedown` or `!hide` removes the post, and its other labels (`porn`,
  `graphic-media`, ...) are attached for the client's existing moderation
  preferences to blur or badge. Self-labels on the record work as they
  already do for OpenReel posts. Labels from our baseline labeler apply too,
  so a moderator can label or report a Bluesky post in Ozone. The AppView's
  `com.atproto.repo.getRecord` for Ozone returns indexed Bluesky posts, so
  moderators see the record even though Ozone cannot resolve the author in
  our PLC.
- **Our classifier** does not scan Bluesky videos. It would have to fetch
  Bluesky's HLS, and every followed author's uploads would compete with our
  own for the host's CPU. That is why Bluesky posts are kept out of safe-only
  and, by default, all discovery feeds.
- **Takedowns** work as for any record or account: `make takedown` or Ozone
  on a Bluesky post's AT-URI or a Bluesky DID removes it from the index and
  refuses it from then on (the scope also skips taken-down accounts).
  Bluesky's own account takedowns and deletions arrive as Jetstream account
  events and purge the account here.

### Deletes and edits

A delete from Jetstream removes the post. An update re-indexes it, and an
update that removes the video (or makes it a reply) removes it.

## Alternatives considered

| Option | Why not |
|---|---|
| The whole Bluesky firehose filtered to video embeds | About 70 events a second to decode for about 1 useful in 100, and every Bluesky video becomes something to moderate. With no one here following its author, nobody asked for it. |
| Crawl Bluesky's PDSs with our relay | The same volume through more machinery, and the relay's per-host account limits and trust settings would need a policy for hosts we don't run (ADR-0008, "Revisit if"). |
| Transcode Bluesky videos with our media pipeline | Every followed author's uploads on the shared 2-vCPU host, and a duplicate of HLS Bluesky already serves. It would remove the CDN dependency and let the classifier scan them, so it is the path if Bluesky's CDN becomes unreliable. |
| Point `playlist` at the author's PDS blob | `getBlob` serves the original MP4, not HLS, and PDSs are not CDNs. |
| A new `source` field on `postView` | Redundant with the record's `$type`, and could disagree with it. |
| A separate `bluesky_post` table | Feeds would need unions, and likes, comments and stats would each need a second path. |
| Import (republish) Bluesky videos as `social.openreel.video.post` records | Rejected by the team: it copies other people's content into new repositories. |
| Disable likes and comments on Bluesky posts | Honest, but makes them second-class for no protocol reason: OpenReel likes are already OpenReel-only. |
| Replay Bluesky's label history from cursor 0 | Millions of labels to decode and verify on a shared host, nearly all about accounts we never show. |
| Treat the public PLC as a fallback for every DID | Would change how our own accounts and service-auth tokens resolve. Keeping it to the Bluesky source changes nothing else. |

## Consequences

- With the feature on, Following shows the videos of Bluesky accounts that
  OpenReel accounts follow, and anything allow-listed, with captions, tags,
  handles and Bluesky's moderation. Discovery stays OpenReel-only unless
  turned on.
- **Availability depends on Bluesky.** Playback and posters come from
  Bluesky's CDN, and new posts from its Jetstream and its PLC directory. If
  any of them is down, Bluesky reels fail to play (the client says so) or
  stop arriving, and OpenReel's own videos are unaffected. Bluesky's URL
  scheme can change. It is configurable, but a change breaks playback until
  someone updates it. Using Bluesky's CDN also tells Bluesky which videos a
  viewer watches, as the Bluesky app does.
- **Accounts on Bluesky's PDS still can't use OpenReel fully.** Their
  follows, likes and OpenReel posts live on Bluesky's PDS, which our relay
  doesn't crawl, so a viewer who signed in with a Bluesky account has an
  empty Following feed, and Bluesky videos reach them only through
  allow-listed authors or other people's follows (and discovery, if on).
  Feedgen also can't verify their service-auth tokens on AWS (private PLC).
  This ADR doesn't fix that.
- Volume is bounded by the scope: one WebSocket that carries only in-scope
  accounts' posts, at most 20 backfills a minute, and a label stream we
  decode but mostly discard. Bluesky's label stream is the busiest part.
  Its rate wasn't measured.
- Labels Bluesky issued before an account entered the scope come from one
  `queryLabels` call (up to 1,000 labels). A label issued while the
  AppView's label stream was down for longer than Bluesky retains is
  missed.
- Posts deleted while the Bluesky source was disconnected for longer than
  Jetstream's lookback stay indexed until the author leaves the scope or the
  video stops playing. The client then shows the unavailable message.
- `actor.handle` is unique, so a Bluesky handle that collides with a stale
  handle in the index makes that author's posts fail to index until an
  identity event fixes it, as for any account today.
- Reversal is cheap: `BLUESKY_VIDEOS=off` deletes every Bluesky post at the
  next AppView start. The migration's `down` drops them as well. Likes and
  comments already written stay in their authors' repositories, pointing at
  posts the AppView no longer shows.

## Revisit if

- Bluesky's CDN or Jetstream proves unreliable, or its URL scheme changes:
  transcode in our pipeline instead (and classify).
- Viewers on Bluesky's PDS should get their own follows: index
  `app.bsky.graph.follow` (and OpenReel records) for signed-in accounts from
  the Bluesky Jetstream, and resolve their service auth in the public PLC.
- The scope approaches Jetstream's 10,000-DID limit, or Bluesky's label
  stream costs too much: switch to `queryLabels` polling for in-scope
  accounts, or move to Jetstream v2.
- Moderators want Bluesky videos in discovery by default: classify them
  first.
