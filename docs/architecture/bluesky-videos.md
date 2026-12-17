# Bluesky videos

How OpenReel shows Bluesky posts that carry a video, read-only, beside its own
videos. The decision and its tradeoffs are in
[ADR-0015](../adr/0015-bluesky-videos.md). The feature is **off by default**
(`BLUESKY_VIDEOS=off`).

```text
Bluesky Jetstream ──app.bsky.feed.post, wantedDids=scope──▶ AppView (Bluesky source)
author's PDS ──listRecords (backfill, new authors)───────▶   indexes video posts into video_post (source 'bluesky')
Bluesky labeler ──subscribeLabels / queryLabels──────────▶   stores labels on in-scope accounts and posts
iOS ──getFeed──▶ AppView ──getFeedSkeleton──▶ feedgen (Following; discovery only if enabled)
iOS ◀── postView { record: app.bsky.feed.post, playlist: video.bsky.app/... }
iOS ──HLS──▶ Bluesky's video CDN
```

## Which posts

- **Accounts:** Bluesky accounts (`did:plc`) followed by at least one OpenReel
  account, plus `BLUESKY_AUTHORS`, capped at `BLUESKY_MAX_AUTHORS` (allow-list
  first, then most followed). The scope is recomputed every minute and kept
  in `bluesky_author`. An account that leaves it (unfollowed by everyone) has
  its Bluesky posts and stored Bluesky labels deleted.
- **Posts:** `app.bsky.feed.post` records whose `embed` is an
  `app.bsky.embed.video`, or an `app.bsky.embed.recordWithMedia` with one as
  its `media`. Replies and GIF-style videos (`presentation: "gif"`) are left
  out. Edits re-index, and an edit that drops the video, or a delete, removes
  the post.
- **History:** an account entering the scope has the video posts among its
  newest 100 posts read from its PDS (`com.atproto.repo.listRecords`, through
  the public-only HTTP client), up to 20 accounts per minute. After that,
  Jetstream carries new posts as they happen.

Only follows written on OpenReel's PDSs are indexed (ADR-0008), so an
OpenReel account on our PDS that follows a Bluesky account brings that
account's videos in. A viewer who signed in with an account hosted by
Bluesky has follows we don't see. For them, Bluesky videos arrive only
through allow-listed accounts or other people's follows.

## How they show

| Where | Bluesky video posts |
| --- | --- |
| Following | Yes, for followed accounts, newest first with everything else |
| Latest, Friends of friends, Popular, Trending, personalized | No, unless `FEEDGEN_BLUESKY_DISCOVERY=on`, and then only posts with no self-labels and no label from Bluesky's labeler |
| Safe-only discovery (`FEEDGEN_SAFE_ONLY=on`) | No: nothing labels them `safe` |
| The author's profile (`getAuthorFeed`) | Yes |

- **The view** is a normal `social.openreel.video.defs#postView`. Its `record`
  is the `app.bsky.feed.post` as written, `$type` included. `playlist` and
  `thumbnail` are Bluesky CDN URLs built from the author DID and the video
  blob CID (`BLUESKY_PLAYLIST_URL`, `BLUESKY_THUMBNAIL_URL`). `aspectRatio`
  comes from the embed. `durationMs` is absent.
- **The app** shows "From Bluesky", the post's `text` as the caption, its
  `tags` and `#tag` facets as tags, and the video's `alt` as the
  accessibility label. If the playlist fails to load it says the video
  isn't available (deleted, or Bluesky's video service is down). A post
  whose record type it doesn't know says it isn't supported, and never plays.
- **Likes, comments and views** are OpenReel records pointing at the Bluesky
  post's AT-URI. They count here and are invisible on Bluesky.
- **The author's profile** (`social.openreel.actor.getProfile`) has the
  `displayName` and avatar from their `app.bsky.actor.profile` record, read
  from their PDS when they are backfilled. The avatar is a Bluesky CDN URL
  built from the DID and the avatar blob CID (`BLUESKY_AVATAR_URL`). A
  profile changed later on Bluesky shows here only after the author leaves
  and re-enters the scope.

## Moderation

- Bluesky's labeler (`BLUESKY_LABELER`, default
  `did:plc:ar7c4by46qjdydhdevvrndac`) is always applied to Bluesky posts:
  `!takedown` and `!hide` remove them, and its other labels are attached for
  the app's content filters. Its stream starts live and keeps only labels
  about in-scope accounts. Earlier labels are fetched with `queryLabels`
  when an account enters the scope, for the account and the posts just
  backfilled, named exactly (Bluesky's labeler refuses wildcard patterns)
  and 50 to a request. Every label is signature-checked.
- Self-labels on the record (content warnings set in Bluesky) are honored
  by the app as for OpenReel posts.
- Our baseline labeler and takedowns (`make takedown`, Ozone) work on
  Bluesky posts and accounts as on any other.
- The classifier does not scan them (ADR-0013 covers our renditions only).

## Settings

AppView (`services/appview`):

| Setting | Default | Meaning |
| --- | --- | --- |
| `BLUESKY_VIDEOS` | `off` | `on` turns the feature on. `off` deletes any Bluesky posts at startup |
| `BLUESKY_AUTHORS` | empty | Comma-separated `did:plc`s always in scope |
| `BLUESKY_MAX_AUTHORS` | `2000` | Most accounts in scope (1-10000) |
| `BLUESKY_LABELER` | `did:plc:ar7c4by46qjdydhdevvrndac` | Bluesky's labeler; `off` for none. Must not also be in `LABELERS` |
| `BLUESKY_JETSTREAM_URL` | `wss://jetstream2.us-east.bsky.network/subscribe` | A Jetstream (v1 protocol) carrying Bluesky |
| `BLUESKY_PLC_URL` | `https://plc.directory` | Where Bluesky DIDs (and its labeler) resolve |
| `BLUESKY_PLAYLIST_URL` | `https://video.bsky.app/watch/{did}/{cid}/playlist.m3u8` | HLS playlist template |
| `BLUESKY_THUMBNAIL_URL` | `https://video.bsky.app/watch/{did}/{cid}/thumbnail.jpg` | Poster template |
| `BLUESKY_AVATAR_URL` | `https://cdn.bsky.app/img/avatar/plain/{did}/{cid}@jpeg` | Author avatar template |

Feedgen (`services/feedgen`):

| Setting | Default | Meaning |
| --- | --- | --- |
| `FEEDGEN_BLUESKY_DISCOVERY` | `off` | `on` admits unlabeled Bluesky posts to discovery feeds |
| `FEEDGEN_BLUESKY_LABELER` | `did:plc:ar7c4by46qjdydhdevvrndac` | Labels from it keep a Bluesky post out of discovery; `off` for none |

`compose.yaml` passes `BLUESKY_VIDEOS`, `BLUESKY_AUTHORS`,
`BLUESKY_MAX_AUTHORS`, `BLUESKY_LABELER`, `FEEDGEN_BLUESKY_DISCOVERY` and
`FEEDGEN_BLUESKY_LABELER` from `.env`. The AWS compose file passes
`BLUESKY_VIDEOS`, `BLUESKY_AUTHORS` and `FEEDGEN_BLUESKY_DISCOVERY`.

## Trying it

1. Set `BLUESKY_VIDEOS=on` in `.env`, and optionally `BLUESKY_AUTHORS` to a
   Bluesky account the team owns that has posted a video. Restart the
   stack (`make up`).
2. Follow a Bluesky account from an OpenReel account on the local PDS (the
   follow button on a profile, or any client writing `app.bsky.graph.follow`),
   or rely on the allow-list.
3. Within a minute the AppView logs `[bluesky] backfilled <did>: N videos`.
   The account's videos appear in that OpenReel account's Following feed,
   and its new video posts arrive live.
4. Delete one of the videos on Bluesky: it leaves the feed. A reel already
   loaded on a device says it isn't available once its playlist stops
   loading.

## Code

- `services/appview/src/bluesky/`: scope (`scope.ts`), backfill of posts and
  labels (`backfill.ts`), and the source that ties the Jetstream
  subscription, label stream and refresh loop together (`source.ts`).
- `services/appview/src/indexer/bluesky-post.ts`: which posts count, and
  which subjects likes, comments and watch events may name.
- `services/appview/src/hydrate.ts`: CDN URLs and Bluesky's labels on views.
- `services/feedgen/src/feeds.ts`: `playablePosts` and `discoverablePosts`.
- `apps/ios/Packages/OpenReelATProto/Sources/OpenReelATProto/Feed/PostSource.swift`
  and `VideoFeed.swift`: reading Bluesky records, and the messages.
