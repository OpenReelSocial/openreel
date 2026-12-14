# Building a feed generator for OpenReel

How to write, host, and publish your own OpenReel feed so that anyone using the
app can pick it. The design behind this is
[ADR-0010](../adr/0010-third-party-feed-generators.md), and
[feeds.md](../architecture/feeds.md#other-peoples-feeds) describes how the
AppView handles other people's feeds. This guide covers the generator's side.

A working example lives in [`examples/feed-generator/`](../../examples/feed-generator/).
It is TypeScript with no dependencies and no database, and it is not part of
OpenReel's deployment.

## What a feed generator does

A feed generator picks and orders videos. It does not store or serve them.

```text
OpenReel app ──describeFeedGenerator──────────────────────────▶ your domain
OpenReel app ──getFeed(at://your.domain/…/my-feed)──▶ AppView ──getFeedSkeleton──▶ your domain
                                                        │  turns your post URIs into playable videos
```

- Your generator answers two XRPC queries over HTTPS:
  `social.openreel.feed.describeFeedGenerator` and
  `social.openreel.feed.getFeedSkeleton`. Their Lexicons are in
  `packages/lexicons/lexicons/social/openreel/feed/`.
- A skeleton is a list of `social.openreel.video.post` AT-URIs, best first.
  The AppView hydrates them from its own index. It leaves out any post it
  has not indexed, whose video is not ready to play, that is unlisted, or
  that moderation has taken down. Your generator can only choose and order
  posts. It cannot add content or get around moderation.
- You work out the ranking however you like. The example reads the AppView's
  public Latest feed. A larger generator would usually index the network
  itself (from a relay or Jetstream).

## Feed URIs

Each feed's URI uses your domain as its authority:

```text
at://feeds.example.com/social.openreel.feed.generator/short-clips
     └── your domain ─┘                                └─ record key
```

`did:web:feeds.example.com` works as the authority too. The AppView fetches
the skeleton from `https://<authority>`, so the authority must be the host
that serves the feed. `did:plc` authorities are not supported yet, because no
generator records are published (see [Not supported yet](#not-supported-yet)).

## The two methods

### `GET /xrpc/social.openreel.feed.describeFeedGenerator`

Lists your feeds. The app calls this on your domain when a viewer adds it.

```json
{
  "feeds": [
    {
      "uri": "at://feeds.example.com/social.openreel.feed.generator/short-clips",
      "displayName": "Short clips",
      "description": "Recent videos up to 15 seconds long, newest first.",
      "rankingCriteria": "chronological"
    }
  ]
}
```

Each entry is a `social.openreel.feed.defs#generatorView`:

| Field             | Required | Notes                                                                                                         |
| ----------------- | -------- | ------------------------------------------------------------------------------------------------------------- |
| `uri`             | yes      | Authority must be your domain. The app drops any feed whose authority is not the domain the viewer typed.     |
| `displayName`     | yes      | Up to 24 characters. Shown as the tab name.                                                                   |
| `rankingCriteria` | yes      | `chronological`, `heuristic`, `social`, `personalized`, `collaborative` or `hybrid`. Shown to viewers as is. |
| `description`     | no       | Up to 300 characters. Say how the feed ranks.                                                                 |
| `weights`         | no       | For a weighted sum of signals: each signal's share in basis points (see the Lexicon).                         |

Leave out `did` and `viewerRecords`. They exist for generators that are told
who is asking, and third-party generators never are (below).

### `GET /xrpc/social.openreel.feed.getFeedSkeleton`

Returns one page of a feed.

| Parameter | Notes                                                                       |
| --------- | --------------------------------------------------------------------------- |
| `feed`    | The feed's AT-URI, as listed in `describeFeedGenerator`.                    |
| `limit`   | 1-100, default 30. Return at most this many posts.                          |
| `cursor`  | Whatever your previous page returned. Absent on the first page.             |

```json
{
  "feed": [
    { "post": "at://did:plc:abc…/social.openreel.video.post/3kxyz" },
    { "post": "at://did:plc:def…/social.openreel.video.post/3kuvw" }
  ],
  "cursor": "2"
}
```

- **The cursor is yours.** The AppView and the app pass it back unchanged.
  Use an offset, a timestamp, or anything else you can decode. Return one
  only while there are more posts; a response without a cursor ends the
  feed.
- **Errors** are JSON `{ "error": "<Name>", "message": "…" }` with a 4xx or 5xx
  status. Use `UnknownFeed` for a feed you do not serve and `InvalidRequest`
  for a bad `limit` or `cursor`.

## Try the example

You need Node 22 (the version in `.nvmrc`); nothing else is installed.

```sh
cd examples/feed-generator
FEEDGEN_HOSTNAME=feeds.example.com node --experimental-strip-types server.ts
```

| Variable           | Default                               | Meaning                                               |
| ------------------ | ------------------------------------- | ----------------------------------------------------- |
| `FEEDGEN_HOSTNAME` | (required)                            | The domain you will serve the generator at.           |
| `PORT`             | `3100`                                | Port to listen on, behind your HTTPS proxy.           |
| `APPVIEW_URL`      | `https://dev.openreel.social/appview` | AppView whose public Latest feed supplies candidates. |
| `MAX_SECONDS`      | `15`                                  | Longest video the Short clips feed includes.          |

```sh
curl localhost:3100/xrpc/social.openreel.feed.describeFeedGenerator
curl 'localhost:3100/xrpc/social.openreel.feed.getFeedSkeleton?feed=at://feeds.example.com/social.openreel.feed.generator/short-clips&limit=5'
```

The files:

- `generator.ts` serves both methods for any list of feeds and pages them
  with an offset cursor. To add a feed, give it a record key, a name, a
  ranking family, and a `posts()` function that returns post URIs best first.
- `short-clips.ts` is the example feed. It reads up to 300 posts from the
  AppView's Latest, keeps those no longer than `MAX_SECONDS`, and caches the
  list for a minute.
- `server.ts` starts it.

The repository tests the example in
`services/appview/test/example-feed-generator.test.ts`. They check its
responses against the Lexicons, then have the AppView route its feeds to it
over HTTP: normal pages, then a slow host, a malformed skeleton, non-JSON,
HTTP 500, a dropped connection, and a host that is gone.

## Hosting it

The AppView fetches other people's feeds only through a public-only client
(`services/appview/src/public-http.ts`). A generator works only if:

- it is served over **HTTPS on port 443** at the feed URIs' domain, with a
  certificate that the AppView's Node runtime trusts (any public CA);
- the domain resolves **only to public addresses**. No private, loopback or
  link-local IPs, no IP literals, and no `localhost`, `.local`, `.internal`
  or similar names;
- it answers `getFeedSkeleton` **without a redirect**, **within 5 seconds**,
  with **at most 1 MB** of JSON;
- the response **validates against the Lexicon**. If it does not, the viewer
  gets an error instead of a feed. Posts beyond `limit` are cut off.

Put a TLS-terminating reverse proxy (Caddy, nginx, a managed load balancer,
or a platform that provides HTTPS) in front of `server.ts`, and point the
domain at it. `describeFeedGenerator` must be reachable at the same domain,
because the app calls it there directly.

## Getting your feed picked

There is no directory or approval step. Viewers add feeds by domain:

1. In the app, open **My feeds** (the button beside the feed tabs).
2. Type your domain (`feeds.example.com`) and look it up. The app calls
   `https://feeds.example.com/xrpc/social.openreel.feed.describeFeedGenerator`
   from the viewer's device.
3. The app lists the feeds whose URI authority is that domain, and the
   viewer adds the ones they want. Each one becomes a tab.
4. When the viewer opens the tab, the app calls the AppView's `getFeed` with
   your feed's URI, and the AppView asks your generator for the skeleton.

The choice is saved on the viewer's device, not in their repository, so it
does not follow them to another device. Tell people your domain however you
like.

## What your generator is told, and what happens when it fails

- **Requests are anonymous.** The AppView never forwards the viewer's
  service-auth token to another host
  ([ADR-0012](../adr/0012-viewer-identity-for-feed-generators.md)), so you
  cannot tell who is asking and cannot personalize. A feed that answers
  `AuthenticationRequired` will never work for anyone.
- **Failures stay in your tab.** A timeout, connection failure, HTTP 5xx,
  non-JSON body or invalid skeleton reaches the app as `UpstreamFailure`
  (HTTP 502). Your own 4xx errors (`UnknownFeed`, `InvalidRequest`, …) are
  passed on as HTTP 400 with your error name. OpenReel's own feeds are not
  affected.
- **Disclosure is on trust.** `rankingCriteria`, `weights` and `description`
  are shown to viewers as you declare them, and nothing checks them. Keep
  them accurate.
- **The AppView operator can switch third-party feeds off**
  (`EXTERNAL_FEEDS=off`); feed URIs from other domains then return
  `UnknownFeed`.

## Not supported yet

- **Generator records.** Publishing a `social.openreel.feed.generator` record
  and resolving feeds through it (as Bluesky does) is not built. Until it is,
  the feed URI's authority is the host.
- **Personalized third-party feeds.** These would need viewer identity, which
  needs its own decision (ADR-0010, ADR-0012, ADR-0014).
- **Rate limits or caching** in the AppView for external generators. Each
  `getFeed` page is one request to your generator.
