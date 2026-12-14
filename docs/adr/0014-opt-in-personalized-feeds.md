# ADR-0014: Opt-in personalized feeds

- **Status:** Proposed
- **Date:** 2026-12-13
- **Deciders:** (proposed; for team review)

## Context

The plan's tier-2 feeds (§4.2.4.2, §5.5.3) are "opt-in personalized feeds":
content-based, collaborative filtering, and a hybrid with an exploration
component for new creators. §5.6.1 adds that "if the user picks a
personalized feed, a confirmation sheet explains what engagement data gets
shared with that specific generator", and that "without an opt-in, watch
behavior stays on the user's PDS". §5.7.1 says the feed generator "stores
anonymized aggregate engagement signals … No individual behavioral data."
`docs/architecture/feeds.md` deferred tier 2 until this decision, because it
changes what data a generator sees.

The plan assumed a mechanism the protocol does not have. What is built:

- **Watch events are public once written.** The app writes a
  `social.openreel.engagement.watchEvent` to the viewer's own repository only
  when the viewer has turned on Profile > Engagement > Share Watch History
  (off by default; `WatchEventRecorder.swift`). Repositories are public, so a
  written watch event is readable by anyone, and the AppView indexes every
  one into `watch_event` (one row per event, per viewer). There is no
  per-generator sharing: "behavior stays on the user's PDS" is true only of
  watches the viewer never chose to publish ("Private engagement data" in
  `packages/lexicons/AGENTS.md`).
- **Likes and follows are public too,** need no opt-in, and are indexed
  (`video_like`, `follow`).
- **A generator learns who is asking only through service auth**
  (ADR-0012): the app asks its PDS for a token addressed to the generator
  and sends it with `getFeed`. The AppView forwards it only to our own
  generator (ADR-0010 external generators stay anonymous). The token names
  the generator and the method, not a feed.
- **Feedgen reads the AppView's Postgres** (one shared database) and runs on
  a shared 2-vCPU / 8 GB host. There is no ML infrastructure, queue, or
  second database, and the stack has no reason to add one yet.
- **Posts carry tags** (`social.openreel.video.post#tags`), stored in
  `video_post.record`.

## Decision

### What "opt-in" means

Opt-in is consent to **be identified to a personalized feed and have it use
your public records to rank for you**. It is a use control, not an access
control, and the app says so.

1. **Publishing watch history stays a separate, global choice** (Share Watch
   History). Turning it on publishes watch events to everyone, as today.
   Nothing in this ADR publishes more data.
2. **Per-feed consent gates identification.** The app does not send a
   service-auth token with a request for a personalized feed until the viewer
   has agreed on that feed's confirmation sheet. Without a token the
   generator cannot tell whose feed to build. Following and Friends of
   friends (tier 1, follow graph only) keep identifying the viewer without a
   sheet, as ADR-0012 decided.
3. **Consent is per feed, kept on the device, revocable,** and covers the
   collections the feed declared when the viewer agreed. If a feed later
   declares more, the app asks again.
4. **It cannot stop anyone from reading public records.** Any operator can
   index likes and published watch events and build a profile without
   asking. The sheet says the records are already public and that agreeing
   only lets this feed use them for the viewer.

A feed needs consent when it declares any viewer collection other than
`app.bsky.graph.follow` in `viewerRecords` (below), or when its
`rankingCriteria` is `personalized`, `collaborative`, or `hybrid`.

### Disclosing what a feed reads (Lexicon, additive)

`social.openreel.feed.defs#generatorView` gains an optional `viewerRecords`:
an array of NSIDs naming the collections of the **requesting viewer's own
records** the generator reads to rank the feed for them. It is self-declared
like `rankingCriteria` and `weights`. Absent or empty means the feed is the
same for everyone. Our feedgen derives it from the ranking type, so it cannot
drift from the code:

| Feeds | `viewerRecords` |
|---|---|
| Latest, Popular, Trending | absent |
| Following, Friends of friends | `app.bsky.graph.follow` |
| Your interests, Similar viewers, For you | `social.openreel.engagement.like`, `social.openreel.engagement.watchEvent` |

The confirmation sheet lists exactly these. The existing `rankingCriteria`
known values (`personalized`, `collaborative`, `hybrid`) already mark the
family; no new value is needed. The field is not added to the
`social.openreel.feed.generator` record yet: no generator records are
published, and it can be mirrored there when they are.

### What a personalized generator reads, and what it stores

At request time, from the shared index:

- **The viewer's interest set:** posts the viewer liked, or watched at least
  80% of (a published watch event with `completion_rate >= 0.8`), in the
  last 90 days, newest 200. Posts the viewer liked or has any published
  watch of are not recommended again, nor are the viewer's own.
- **Other accounts' records only as counts:** how many accounts liked or
  finished both of two posts. Never another account's history as such.

Feedgen **stores nothing**: no tables, no per-viewer profile or cache, and
viewer DIDs are not logged (the local-only debug query tap,
`DEBUG_QUERY_TAP`, shows bound parameters on the admin system map, as it
does for every service). The plan's §5.7.1 row ("Feed Generator
(PostgreSQL): stores anonymized aggregate engagement signals … No individual
behavioral data") is superseded for the current design: feedgen keeps no
data of its own. It reads the AppView's index, which holds individual public
records (including each published watch event) because that is what
indexing public records means, and computes aggregates and per-viewer
rankings on the fly.

### Algorithms that ship

All three are SQL over existing tables at request time, with constants in
`services/feedgen/src/personalized.ts`, disclosed in each feed's
`description`:

- **Content-based** (`contentBased`, "Your interests", `personalized`): each
  candidate scores the sum, over its distinct tags, of how many interest
  posts carry that tag, plus how many interest posts are by its creator.
  Normalized to 0-1, then `0.8 × match + 0.2 × recency` (72 h half-life).
- **Item-item collaborative filtering** (`collaborative`, "Similar viewers",
  `collaborative`): for each candidate, the sum over interest posts of
  co-engagement normalized like cosine similarity:
  `Σ 1 / sqrt(engagers(interest post) × engagers(candidate))` over every
  other account that liked or finished both. One such account is enough to
  recommend a candidate; more co-engagers raise its score. (Amended
  2026-12-13: this first required two, which left the feed with almost
  nothing to rank at OpenReel's size and contradicted the testing plan's
  scenario that one similar viewer's finished watch makes a clip
  recommended.)
  Normalized to 0-1, then `0.8 × similarity + 0.2 × recency`.
- **Hybrid** (`hybrid`, "For you", `hybrid`): `0.4 × content + 0.4 ×
  collaborative + 0.2 × recency`, with **every fifth slot (20%) for
  exploration**: posts with fewer than 10 views by creators the viewer has
  not liked or finished anything from, that neither method matched, newest
  first.

Matched posts (score above zero from the feed's method) come first; then
every other candidate, newest first, so a feed does not end early. They are
discovery feeds: the label policy (spam sinks, safe-only) applies and they
use the shared candidate query (`discoverablePosts`). They page by offset,
like weighted feeds.

### Cold start, no consent, no watch history

- **No token** (signed out, or the app has no consent): the feed answers
  `AuthenticationRequired`, like Following. It does not silently serve an
  unpersonalized feed under a personalized name. The app never requests a
  personalized feed without consent, so in practice only signed-out viewers
  see "Sign in to see this feed".
- **Consent, but Share Watch History off:** no watch events exist, so the
  feed uses likes only. The sheet says so.
- **Cold start** (no likes or finished watches in the window): the feed
  serves the Trending ranking (40% completion, 30% like ratio, 30% recency).
  Its description says "until you like or finish a video, shows Trending".
  A skeleton has no field for a message, so the description is where this is
  said.

## Alternatives considered

| Option | Why not |
|---|---|
| Per-generator encrypted or access-controlled sharing of watch events | No such mechanism exists in AT Protocol yet; building one is a protocol project, not a feed. |
| Treat Share Watch History as the opt-in and personalize every signed-in viewer | Makes a tier-2 feed identify the viewer with no feed-specific choice, against plan §5.6.1, and likes (no opt-in) would be used without asking. |
| Personalized feed serves Trending to anonymous requests | Looks personalized but is not; a 401 is honest and matches Following. |
| A per-viewer profile table or precomputed item-item matrix in feedgen | Contradicts "feedgen stores nothing about viewers", needs a scheduler, and is unnecessary at this size. Revisit for scale. |
| Matrix factorization / embeddings (Monolith-style) | ML infrastructure on a shared 2-vCPU host for a handful of users; not explainable in a sentence. |
| User-user collaborative filtering (plan §5.5.4 pseudocode) | Needs a similarity per viewer pair; item-item over the viewer's own interest set is cheaper, as explainable, and uses others' records only as counts. |
| New `rankingCriteria` value such as `optIn` | The existing values already name the families; what the sheet needs is which records are read, which `viewerRecords` says per feed. |
| Infer the sheet's contents from `rankingCriteria` alone | Cannot say which records a given generator reads; the disclosure would be a guess. |

## Consequences

- Personalized feeds work with no new database, table, queue, or service.
  Each request runs a few aggregate queries over likes and watch events in
  the last 90 days; fine at today's size, the first thing to precompute as it
  grows.
- `watch_event` has no index on `actor_did`, so reading one viewer's watches
  scans the table. Acceptable now; add the index in a later migration.
- The consent is enforced by the client deciding when to identify the
  viewer. A token is scoped to the generator, not a feed, so a viewer who
  uses Following has given our generator a token it could, in principle,
  use for any feed. Our generator only personalizes the feed the token
  arrives with and keeps nothing; the sheet does not claim more.
- Third-party generators still get no token (ADR-0010, ADR-0012), so they
  cannot personalize, and the sheet is never shown for them.
- `viewerRecords` is self-declared and unverified, like the rest of the
  disclosure.
- Reversing is cheap: remove the feeds from `feeds.json`; the Lexicon field
  is optional and can be left unused.

## Revisit if

- AT Protocol gains private or permissioned records: watch events could then
  be shared with a chosen generator instead of published.
- Third-party generators get the viewer's identity: the sheet must then name
  the operator, not just the feed.
- Request-time scoring gets slow: precompute item-item similarities or
  per-post content vectors on a schedule (still no per-viewer storage).
- Generator records are published: mirror `viewerRecords` into the record.
