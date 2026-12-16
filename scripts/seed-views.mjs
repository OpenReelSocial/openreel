#!/usr/bin/env node
// Watches, and likes, a few of the feed's newest videos from several demo
// accounts so the Trending feed has a visible order, then waits until Trending
// reflects it. Used for demos:
//
//   make seed-views                           # 10 accounts, local stack
//   VIEWERS=20 make seed-views                # more accounts, stronger signal
//
// Against the shared AWS environment (sign-up needs an invite there; see
// infra/README.md for the admin password):
//   PUBLIC_URL=https://dev.openreel.social PDS_ADMIN_PASSWORD=... make seed-views
//
// Three of the newest videos are shuffled. Every account watches all three:
// the first almost to the end and every account likes it, the second about
// halfway with half the accounts liking it, the third barely, with no likes.
// Writing a watch event publishes it, as when a viewer turns on Share Watch
// History; these accounts stand in for viewers who did. Every run creates new
// accounts (named viewer-xxxxxx; set HANDLE_PREFIX to change "viewer").

import { createRecord, endpoints, jsonRequest } from './lib/atproto.mjs'
import { demoAccounts, feedUrl, label, shuffle, waitForFeed } from './lib/seed.mjs'

const WATCH = 'social.openreel.engagement.watchEvent'
const LIKE = 'social.openreel.engagement.like'
const LATEST = 'at://openreel.social/social.openreel.feed.generator/recent'
const TRENDING = 'at://openreel.social/social.openreel.feed.generator/trending'

// [share of the video watched, share of accounts that like it], best first.
const PROFILES = [
  [0.95, 1],
  [0.55, 0.5],
  [0.2, 0],
]

const { pdsUrl, appviewUrl } = endpoints()
const viewers = Number(process.env.VIEWERS ?? 10)
if (!Number.isInteger(viewers) || viewers < 1)
  throw new Error('VIEWERS must be a whole number >= 1')

// The newest videos were posted close together, so recency barely separates them.
const { feed: latest } = await jsonRequest(feedUrl(appviewUrl, LATEST))
if (latest.length < PROFILES.length) {
  throw new Error(`the feed has ${latest.length} videos; run make seed-videos first`)
}
const order = shuffle(latest.slice(0, PROFILES.length))

const accounts = await demoAccounts(pdsUrl, viewers, 'viewer')

for (const [i, post] of order.entries()) {
  const [watched, liking] = PROFILES[i]
  const videoDurationMs = post.durationMs ?? 10_000
  const subject = { uri: post.uri, cid: post.cid }
  const likers = Math.round(viewers * liking)
  for (const [j, account] of accounts.entries()) {
    const createdAt = new Date().toISOString()
    await createRecord(pdsUrl, account, WATCH, {
      subject,
      watchDurationMs: Math.round(videoDurationMs * watched),
      videoDurationMs,
      rewatchCount: 0,
      context: 'feed',
      createdAt,
    })
    if (j < likers) await createRecord(pdsUrl, account, LIKE, { subject, createdAt })
  }
  console.log(`${Math.round(watched * 100)}% watched, ${likers}/${viewers} like  ${label(post)}`)
}

const expected = order.map((post) => post.uri)
const trending = await waitForFeed(
  appviewUrl,
  TRENDING,
  (feed) =>
    feed
      .map((post) => post.uri)
      .filter((uri) => expected.includes(uri))
      .join() === expected.join(),
  'Trending did not rank the seeded videos in order after 60 s; is the AppView indexing?',
)
console.log('\n\nTrending now starts:')
for (const post of trending.slice(0, 5)) console.log(`  ${label(post)}`)
