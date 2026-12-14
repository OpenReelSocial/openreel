# Feeds and ranking

How OpenReel decides what a feed shows, how a new feed is configured, and
where view and like counts come from. Project plan sections 4.2 and 5.5
(`docs/reference/project-plan.md`) are the background; this document describes
what is built.

## Request flow

```text
iOS app ──getSuggestedFeeds──▶ AppView ──describeFeedGenerator──▶ feedgen
iOS app ──getFeed(feed)──────▶ AppView ──getFeedSkeleton(feed)───▶ feedgen ──▶ Postgres
                                  │  hydrates the URIs into playable post views
```

The app lists feeds from `social.openreel.feed.getSuggestedFeeds` and shows
them as tabs, plus any feeds the viewer added from other generators (see
[Other people's feeds](#other-peoples-feeds)). Selecting a tab calls `getFeed`
with that feed's URI. The AppView puts its default feed (`DEFAULT_FEED_URI`)
first.

**My feeds** (the button beside the tabs) lists the tabs with each feed's
ranking family and weights. The viewer can drag to reorder them, hide feeds
they do not use, and add a feed by domain. Order, hidden feeds and added feeds
are saved on the device only (`FeedPreferences` in the app); nothing is
written to the viewer's repository.

## Configuring a feed

Feeds are declared in `services/feedgen/feeds.json`. Set
`FEEDGEN_FEEDS_FILE` to load a different file. Feedgen validates the file at
startup and refuses to start if it is invalid.

```json
{
  "id": "trending",
  "displayName": "Trending",
  "description": "Videos people watch to the end and like, favoring new ones.",
  "rankingCriteria": "heuristic",
  "ranking": {
    "type": "weighted",
    "weights": [
      { "signal": "completion", "weight": 0.4 },
      { "signal": "likeRatio", "weight": 0.3 },
      { "signal": "recency", "weight": 0.3, "halfLifeHours": 24 }
    ]
  }
}
```

- `id` becomes the feed URI's record key:
  `at://<FEEDGEN_PUBLISHER>/social.openreel.feed.generator/<id>`. The
  publisher defaults to `openreel.social`, which matches the AppView's
  default feed URI.
- `rankingCriteria` is the family the generator discloses (see
  `social.openreel.feed.generator`). The app shows it as is, so keep it
  accurate.
- `ranking` is `{ "type": "chronological" }` (newest first),
  `{ "type": "following" }` (newest first from accounts the viewer follows;
  see [Following](#following)), `{ "type": "socialDiscovery" }` (creators the
  viewer's follows follow; see [Friends of friends](#friends-of-friends)),
  `{ "type": "contentBased" }`, `{ "type": "collaborative" }` or
  `{ "type": "hybrid" }` (opt-in personalized feeds; see
  [Personalized feeds](#personalized-feeds)), or `weighted`. A weighted feed's
  weights must sum to 1.
- Each feed's `viewerRecords` (which of the viewer's own record collections
  it reads) follows from its ranking type and is not configured.

Adding a feed is a config edit and a feedgen restart. It needs no code change
and no app release.

### Signals

Each signal is normalized to 0-1 before it is weighted:

| Signal       | Value                                                                                  |
| ------------ | -------------------------------------------------------------------------------------- |
| `views`      | The post's view count divided by the highest view count of any playable post           |
| `likes`      | The post's like count divided by the highest like count of any playable post           |
| `recency`    | `0.5 ^ (hours since posted / halfLifeHours)`                                           |
| `completion` | `(avg completion × views + k × site completion) / (views + k)`                         |
| `likeRatio`  | `(likes from sharing viewers + k × site ratio) / (sharing viewers + k)`                |

Ties go to the newer post. Weighted feeds page by offset, so a post whose rank
changes between pages can repeat or be skipped. The app drops repeats.

#### Completion and like ratio

Both are averages, and an average over a handful of views is noise: one view at
100% would otherwise beat forty views at 90%. Each is smoothed toward the site's
mean as if the post had `k = 10` extra views at that mean (`PRIOR_VIEWS` in
`services/feedgen/src/feeds.ts`). A post with no views scores the site mean; at
ten views it is half its own rate and half the site's. When nothing on the site
has views, both signals are 0 for every post.

- **`completion`** is `video_post_stats.avg_completion_rate`, the mean over the
  post's watch events of watched time over video length, capped at 1 per event.
  The site completion is the mean over every watch event.
- **`likeRatio`** counts only accounts that shared a watch of the post
  (`viewer_count`), and how many of them also like it (`viewer_like_count`). A
  rewatch does not count twice.

The like ratio deliberately leaves out likes from everyone else. Likes need no
opt-in but views do (see [Consent](#consent)), so likes over views would mix two
audiences. A post whose viewers mostly do not share watch history would score a
high ratio because of who its audience is, not how they responded. Counting
both sides within the viewers who share avoids that. The cost is that the ratio
rests on fewer accounts, and until more viewers opt in, most posts sit near the
site mean.

`social.openreel.engagement.completionRate#likeRatioBps` describes a raw
likes-to-views aggregate. Nothing serves it yet, and it is not this signal.

### Shipped feeds

| Feed               | Ranking                                                                       |
| ------------------ | ----------------------------------------------------------------------------- |
| Latest             | Chronological, every playable video                                           |
| Following          | Chronological, videos by accounts the viewer follows (needs sign-in)          |
| Friends of friends | Social discovery, creators the viewer's follows follow (needs sign-in)        |
| Popular            | Weighted, 100% likes                                                          |
| Trending           | Weighted, 40% completion, 30% like ratio, 30% recency (halves every 24 h)     |
| For you            | Personalized hybrid with 20% exploration (opt-in, needs sign-in)              |
| Your interests     | Personalized, content-based: tags and creators (opt-in, needs sign-in)        |
| Similar viewers    | Personalized, item-item collaborative filtering (opt-in, needs sign-in)       |

Trending is the plan's heuristic feed (project plan 5.5.3). It uses only public
aggregates, so its `rankingCriteria` is `heuristic`.

A feed ranked by views (`{ "signal": "views", "weight": 1 }`) still works; it
is not shipped.

### Following

Following is the plan's tier-1 social feed: the newest playable videos by
accounts the viewer follows ([The follow graph](#the-follow-graph)), newest
first, paged like Latest. The viewer's own videos are not in it, nor are
[unlisted](#unlisted-posts) ones. With Bluesky videos on, it includes the
video posts of followed Bluesky accounts
([bluesky-videos.md](bluesky-videos.md), ADR-0015). It reads only the public follow graph, so
its `rankingCriteria` is `social`.

It is the first feed that depends on who is asking. The viewer's identity
reaches the generator the way it reaches Bluesky feed generators
([ADR-0012](../adr/0012-viewer-identity-for-feed-generators.md)):

```text
iOS app ──getServiceAuth(aud=<generator DID>, lxm=getFeedSkeleton)──▶ viewer's PDS
iOS app ──getFeed(feed) + Authorization: Bearer <jwt>──▶ AppView ──getFeedSkeleton + same header──▶ feedgen
                                                                         verifies the JWT, reads iss
```

1. Each feed in `describeFeedGenerator` (and so `getSuggestedFeeds`) carries
   the generator's service DID as `did` (`FEEDGEN_SERVICE_DID`, by default
   `did:web:<FEEDGEN_PUBLISHER>`).
2. A signed-in app asks its PDS for a service-auth token with that DID as the
   audience, scoped to `social.openreel.feed.getFeedSkeleton`, and sends it
   with `getFeed`. Tokens are reused for up to 30 minutes.
3. The AppView does not verify the token (it is not the audience). It passes
   the `Authorization` header to our feedgen, and never to another host:
   [Other people's feeds](#other-peoples-feeds) get anonymous requests.
4. Feedgen checks the token as `@atproto/xrpc-server` does: its audience is
   feedgen's DID, its method is `getFeedSkeleton`, it has not expired, and it
   is signed by the `#atproto` key in the issuer's DID document (resolved from
   `PLC_URL`, cached for 5 minutes, refetched once if the signature fails). The
   issuer is the viewer.

A request without a token gets `AuthenticationRequired` (HTTP 401) from
Following, Friends of friends and the [personalized feeds](#personalized-feeds),
and the app shows "Sign in to see this feed". The other feeds ignore the viewer, so they work with or without a
token, but a token that is present must be valid.

### Friends of friends

Friends of friends (feed `discover`) is the plan's tier-1 Social Discovery
feed: videos from creators in the viewer's extended follow graph. Like
Following it reads only the public follow graph, so its `rankingCriteria` is
`social`, and it learns who the viewer is the same way.

1. **Candidates** are playable posts by accounts the viewer does not follow,
   other than the viewer. Followed accounts are Following's job.
2. **Second-degree creators come first:** accounts followed by at least one
   account the viewer follows. Each post scores
   `0.6 × reach + 0.4 × recency`, where reach is how many of the viewer's
   follows follow the creator (distinct accounts) over the most any candidate
   has, and recency halves every 48 hours (`DISCOVERY_GRAPH_WEIGHT` and
   `DISCOVERY_HALF_LIFE_HOURS` in `services/feedgen/src/feeds.ts`).
3. **Then everyone else,** scored the same way, with reach as the creator's
   follower count across the indexed graph. This is the fallback when the
   viewer follows no one or their follows follow no one new, and it keeps the
   feed from ending after the second-degree posts. With no follows indexed at
   all it is newest first.

It is a discovery feed, so the [label policy](#moderation-labels) applies.
It pages by offset, like weighted feeds. Only follows the relay crawls are
indexed ([The follow graph](#the-follow-graph)), so a viewer whose follows
live on other PDSs mostly sees the fallback.

Discovery feeds share one candidate query (`discoverablePosts` in
`feeds.ts`): playable posts, narrowed by safe-only, and without Bluesky video
posts unless `FEEDGEN_BLUESKY_DISCOVERY=on` (then only unlabeled ones; see
[bluesky-videos.md](bluesky-videos.md)). A rule that keeps a post out of
discovery but not out of Following belongs there.

### Personalized feeds

For you, Your interests and Similar viewers are the plan's tier-2 opt-in
feeds, decided in
[ADR-0014](../adr/0014-opt-in-personalized-feeds.md). They rank by the
viewer's likes and shared watch history, so the app asks before using one.

**What opt-in means.** Likes and published watch events are public records,
so anyone can read them; opting in cannot hide them. What it controls is
whether a feed is told who the viewer is:

1. Sharing watch history at all is the existing global switch (Profile >
   Engagement > Share Watch History, off by default). With it off there are no
   watch events, and personalized feeds use likes alone.
2. The first time the viewer picks a personalized feed, the app shows a
   confirmation sheet (`FeedConsentView`) naming what the feed reads, from the
   feed's `viewerRecords`. Only after they agree does the app send that feed
   a service-auth token. Without one the feed answers `AuthenticationRequired`
   rather than serving something unpersonal under a personal name.
3. The answer is kept per feed on the device (`FeedConsents` in
   `OpenReelATProto`) and covers what the feed declared then; if it later
   declares more, the app asks again. **Stop** in My feeds withdraws it.
4. The app asks for any of its AppView's feeds whose `viewerRecords` lists
   anything but `app.bsky.graph.follow`, or whose `rankingCriteria` is
   `personalized`, `collaborative` or `hybrid`. Following and Friends of
   friends read only follows and do not ask. Feeds from other generators are
   never told who the viewer is, so they never ask.

**What a personalized feed reads.** Per request, from the AppView's index:

- the viewer's **interests**: posts they liked, or watched at least 80% of, in
  the last 90 days (newest 200);
- other accounts' likes and finished watches **only as counts** (how many
  accounts engaged with both of two posts).

Feedgen stores nothing: no table, no per-viewer cache, no log of who asked.
Posts the viewer liked, has any watch event for, or posted are left out.

**How each ranks.** Constants are in `services/feedgen/src/personalized.ts`.

| Feed | Score (then `0.8 × score + 0.2 × recency`, recency halving every 72 h) |
| --- | --- |
| Your interests (`contentBased`, `personalized`) | For each of the post's distinct tags, how many interests carry it, plus how many interests are by its creator |
| Similar viewers (`collaborative`, `collaborative`) | Sum over interests of `1 / sqrt(engagers(interest) × engagers(post))` per other account that liked or finished both; one such account is enough |
| For you (`hybrid`, `hybrid`) | Half each of the two above (each normalized to 0-1). Every fifth slot is exploration: posts neither matched, with fewer than 10 views, by creators the viewer has not liked or finished anything from, newest first |

Each score is normalized to 0-1 across candidates. Posts the method matched
come first, then every other post, newest first, so the feed does not end.
A viewer with no interests yet (cold start) gets Trending; each feed's
description says so. They are discovery feeds: the label policy applies, and
they page by offset like weighted feeds.

## Unlisted posts

A post's author chooses its visibility in the composer: **Public** (the
default) or **Unlisted**. The choice is the record's `visibility` field
(`social.openreel.video.post`; see "Post visibility" in
`packages/lexicons/AGENTS.md`).

| Where                                                    | Public | Unlisted |
| -------------------------------------------------------- | ------ | -------- |
| Every feed (Latest, Following, Popular, Trending, ...)   | Yes    | No       |
| The author feed (`getAuthorFeed`, the creator's profile) | Yes    | Yes      |
| By its AT-URI, read from the author's PDS                | Yes    | Yes      |

Unlisted is not private. The record and its video are public on the author's
PDS like every other record, and the app says so beside the control. It only
keeps OpenReel from recommending the post.

- **Following leaves unlisted posts out too.** Following is a feed; following
  someone is not a request to see what they chose not to list. Unlisted
  posts are reached from the author's profile or a link.
- **Unknown values count as unlisted.** Only `public`, or no field at all,
  admits a post to feeds. A value a later Lexicon adds is stored as written
  and kept out of feeds until something here understands it.
- **Where it is enforced:** the AppView indexes the field as
  `video_post.visibility` (absent stored as `public`, updated when the record
  is edited, so a post can move either way). Feedgen builds every feed on one
  query, `playablePosts` in `services/feedgen/src/feeds.ts`, which admits only
  `visibility = 'public'`; a new feed that starts there inherits the rule. The
  AppView's `getFeed` also drops non-public posts from any skeleton, so a
  generator that ignores the field, including someone else's, cannot put an
  unlisted post in a feed. `getAuthorFeed` does not filter.
- Weighted feeds normalize `views` and `likes`, and take the site means for
  `completion` and `likeRatio`, over listed posts only.
- Profiles read `getAuthorFeed`, so an unlisted post appears on its creator's
  profile grid. After posting an unlisted video, the composer waits for it on
  the author feed instead of Latest.

## Moderation labels

Discovery feeds (every feed except Following) react to labels from the
baseline labeler, read from the `label` table the AppView fills
([moderation.md](moderation.md#labels-in-the-appview)). The AppView must
subscribe to the same labeler (`LABELERS`), or there are no labels to read.

| Setting | Default | Effect |
| --- | --- | --- |
| `FEEDGEN_BASELINE_LABELER` | unset | The baseline labeler's DID. Its `spam` labels, on a post or its author, sink the post below every other post in Latest, Friends of friends, Popular, Trending and the personalized feeds (in each feed's own order among themselves). Unset: labels are ignored. |
| `FEEDGEN_SAFE_ONLY` | `off` | `on`: discovery feeds admit only posts the baseline labeler labeled `safe` (project plan 5.8.1, safe-by-default). Needs `FEEDGEN_BASELINE_LABELER`. |
| `FEEDGEN_BLUESKY_DISCOVERY` | `off` | `on`: discovery feeds also admit Bluesky video posts with no self-labels and no label from `FEEDGEN_BLUESKY_LABELER` (default Bluesky's moderation service). They never pass safe-only, since nothing labels them `safe` ([bluesky-videos.md](bluesky-videos.md)). |

- Only effective labels count: not retracted (`neg`) and not expired. A label
  pinned to an older version (`cid`) of a post does not apply to it.
- `safe` must be on the post itself; an account-level `safe` label does not
  vouch for every video an account posts.
- Leave `FEEDGEN_SAFE_ONLY` off until something issues `safe` labels (the
  classifier, layer 3 of the moderation design). Turned on before then, it
  empties every discovery feed.
- Following is left alone: the viewer chose those accounts, and the app still
  badges `spam` there.
- `!hide` and `!takedown` are not handled here. The AppView leaves them out
  for clients that ask a labeler to redact, and takedowns remove content from
  the index.
- Latest's cursor keeps its keyset form; once paging reaches the sunk spam
  posts it is prefixed with `spam::`. A post labeled or unlabeled between
  pages can repeat or be skipped, as for weighted feeds.

## Where views come from

1. When a viewer swipes away from a reel they watched for at least 2 seconds,
   the app writes a `social.openreel.engagement.watchEvent` record to the
   **viewer's own repository** on their PDS (`com.atproto.repo.createRecord`).
2. The AppView receives the record from Jetstream and stores it in
   `watch_event`. It then recounts the post's `video_post_stats` (`view_count`
   and `avg_completion_rate`) from scratch, so replays and deletes stay
   correct.
   It also counts the distinct accounts that shared a watch (`viewer_count`)
   and how many of them like the post (`viewer_like_count`), for the
   `likeRatio` signal.
3. Feedgen reads `video_post_stats` when it ranks.

The watched time comes from playback position and loop count, not wall-clock
time, so buffering and pauses do not count as watching.

### Consent

Repositories are public, so writing a watch event publishes it (see
"Private engagement data" in `packages/lexicons/AGENTS.md`). The app writes
watch events only for a signed-in viewer who has turned on **Profile >
Engagement > Share Watch History**. It is off by default. A signed-out viewer,
or one who has not opted in, adds no views.

Letting a personalized feed rank by those watches (and likes) is a second,
per-feed choice; see [Personalized feeds](#personalized-feeds).

## Where likes come from

1. Tapping the heart on a reel writes a `social.openreel.engagement.like`
   record to the **viewer's own repository**
   (`com.atproto.repo.createRecord`). Tapping again deletes it
   (`com.atproto.repo.deleteRecord`). The heart updates at once and rolls back
   if the write fails.
2. The AppView receives the record from Jetstream and stores it in
   `video_like`, then recounts `video_post_stats.like_count` as the number of
   **distinct** accounts that like the post, so a second like from the same
   account does not count twice.
   It also recounts `viewer_like_count`, the likes from accounts that shared a
   watch of the post.
3. Feedgen reads `like_count` for the `likes` signal and `viewer_like_count`
   for `likeRatio`. The AppView returns `like_count` as `likeCount` on every
   post view.

Which posts the viewer has liked comes from their own repository
(`com.atproto.repo.listRecords`), not the AppView, so the app needs no
authenticated AppView call. Until the AppView has indexed a new like, the app
adds the viewer's own change to the count it shows.

A like is an explicit, public action, so unlike watch events it needs no
opt-in. It is visible to anyone, as likes are on Bluesky.

## The follow graph

Follows are Bluesky's `app.bsky.graph.follow` records, not an OpenReel record
(see "Follows are `app.bsky.graph.follow`" in `packages/lexicons/AGENTS.md`). A
follow names a person, so it means the same thing in any AT Protocol app, and
follows an account already wrote from Bluesky count here as soon as the AppView
sees them.

1. The AppView subscribes to `app.bsky.graph.follow` on Jetstream beside the
   `social.openreel.*` collections and stores each record in `follow`
   (`actor_did` follows `subject_did`). The subject is any DID; it need not
   have posted a video, or be known to the AppView at all.
2. Counts are computed when read, over distinct accounts, so a second follow
   record of the same account does not count twice.
3. `social.openreel.actor.getProfile` returns an account's `followersCount` and
   `followsCount` (the shape of `app.bsky.actor.getProfile`'s counts).
   `social.openreel.graph.getRelationships` says whether an actor follows,
   and is followed by, each of up to 30 other accounts, with the follow
   records' URIs (the shape of `app.bsky.graph.getRelationships`). Follows are
   public, so neither needs authentication: a client passes its own DID as
   the actor to learn whom the viewer follows, and the URI is what it deletes
   to unfollow.
4. `getProfile` answers only for accounts the AppView knows: one with an
   `actor` row (it wrote a record the indexer stores, such as a post, like,
   comment, or follow, or the relay sent an identity event for it), or one an
   indexed follow names as its subject (followed, but has written nothing
   here). Anything else is `NotFound` (HTTP 404), not a profile of zeros, so a
   client can tell "no such account here" from "no followers yet". A known
   account with no posts or follows gets zero counts. The answer can change:
   a never-indexed account stops being known when its last follower unfollows.
   Handles are resolved only from the `actor` table, so an unknown handle is
   `NotFound` too. Profile records (`app.bsky.actor.profile`: display name,
   avatar, bio) are not indexed, so profiles carry only the handle.

Which follows arrive depends on what the relay crawls: today that is
OpenReel's own PDSs (ADR-0008), so follows written by accounts on other PDSs,
including Bluesky's, are not indexed. (Follows *of* Bluesky accounts by
OpenReel accounts are, and with Bluesky videos on they decide whose Bluesky
videos are shown; see [bluesky-videos.md](bluesky-videos.md).) Nor are follows older than Jetstream's
replay window: an account that moves to our PDS brings its follows in its
repository, but nothing backfills them yet.

Takedowns apply as for likes: taking down an account deletes the follows it
wrote and stops new ones being indexed, and its profile answers `NotFound`.
Follows of it are other accounts' records and stay. Taking down one follow
record removes just that follow.

## Other people's feeds

Anyone can run a feed generator for OpenReel on their own domain
([ADR-0010](../adr/0010-third-party-feed-generators.md)).

```text
iOS app ──describeFeedGenerator──────────────────────────────▶ feeds.example.com
iOS app ──getFeed(at://feeds.example.com/…/cats)──▶ AppView ──getFeedSkeleton──▶ feeds.example.com
                                                      │  hydrates from its own index
```

A generator serves `social.openreel.feed.describeFeedGenerator` and
`social.openreel.feed.getFeedSkeleton` over HTTPS at its domain.
[Building a feed generator](../guides/feed-generator.md) is the guide for
someone writing one, with a working example in `examples/feed-generator/`. Its feed URIs
use that domain, or `did:web:` plus the domain, as the authority:
`at://feeds.example.com/social.openreel.feed.generator/cats`.

- **Adding one (app):** the viewer types a domain in My feeds. The app calls
  `describeFeedGenerator` on `https://<domain>` directly and keeps only feeds
  whose URI authority is that domain, so a host cannot list feeds served by
  someone else. Added feeds are saved on the device.
- **Playing one (AppView):** `RoutingSkeletonSource` sends feeds whose
  authority our feedgen publishes under to `FEEDGEN_URL`, and any other
  domain or `did:web` authority to that host. `did:plc` authorities are
  refused (`UnknownFeed`) until generator records are published.
- **Guards:** requests to other hosts go through `public-http.ts`: HTTPS on
  443 only, no IP literals or local names, every resolved address must be
  public (checked in the socket's lookup, so DNS rebinding cannot change it),
  no redirects, 5 s and 1 MB limits. Skeletons are validated against the
  Lexicon and cut to the requested `limit`.
- **What a generator controls:** only which of the AppView's indexed, playable,
  public (not [unlisted](#unlisted-posts)), not-taken-down posts appear and in
  what order. Hydration and moderation are the same as for our feeds. Its
  ranking disclosure is self-declared.
- **Turning it off:** `EXTERNAL_FEEDS=off` on the AppView serves only our own
  feeds; other feed URIs return `UnknownFeed`.

## Not built yet

- Social discovery from what the people you follow like or watch, rather than
  whom they follow. Friends of friends reads only follows.
- Serving feedgen's `did:web` document. Nothing in our stack resolves the
  generator's DID yet, so none is published. If a PDS starts checking that
  a token's audience resolves, feedgen will need to serve one.
- Backfilling records written before the AppView subscribed or outside
  Jetstream's replay window (follows above all, since existing ones are the
  point of using Bluesky's record).
- Publishing `social.openreel.feed.generator` records. Until they exist, feedgen
  describes its own feeds and does not verify a feed URI's authority.
- Personalized feeds from third-party generators. They are never told who
  the viewer is (ADR-0010, ADR-0012); doing so would need the sheet to name
  the operator.
- An index on `watch_event.actor_did`. Personalized feeds read one viewer's
  watches by scanning the table, fine at today's size.
- Resolving third-party feeds through generator records, rate limits or
  caching for external generators, and syncing My feeds across devices.
- Stable paging for weighted feeds. They page by offset over live scores, so a
  page can repeat or skip a post.
- Precomputed scores. Every request scores every playable post, and
  personalized feeds recompute co-engagement over 90 days of likes and
  watches. At larger scale, feeds would score on a schedule (item-item
  similarities included, still nothing per viewer) and page over stored
  scores.

## Trying it locally

With the local stack running (`make up`), run `make seed-videos`, then
`make seed-likes` for Popular and `make seed-views` for Trending.
`seed-views` has demo accounts watch three of the newest videos to different
lengths, and like them at different rates. It then waits until Trending ranks
them in that order. Swipe the feed tabs, or open My feeds, to switch feeds.
