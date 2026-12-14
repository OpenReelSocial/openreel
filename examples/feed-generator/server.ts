// Runs the example feed generator:
//
//   FEEDGEN_HOSTNAME=feeds.example.com node --experimental-strip-types server.ts
//
// Put it behind HTTPS on that hostname (port 443); see
// docs/guides/feed-generator.md.

import { createServer } from 'node:http'

import { createFeedGenerator, feedUri } from './generator.ts'
import { shortClipsFeed } from './short-clips.ts'

const hostname = process.env['FEEDGEN_HOSTNAME']?.trim()
if (hostname === undefined || hostname === '') {
  throw new Error('FEEDGEN_HOSTNAME is not set: the domain this generator is served at')
}
const port = Number(process.env['PORT'] ?? 3100)

const feed = shortClipsFeed({
  appviewUrl: process.env['APPVIEW_URL']?.trim() || 'https://dev.openreel.social/appview',
  maxDurationMs: Number(process.env['MAX_SECONDS'] ?? 15) * 1000,
})

createServer(createFeedGenerator({ hostname, feeds: [feed] })).listen(port, () => {
  console.log(`[feed-generator] listening on :${port}`)
  console.log(`[feed-generator] serving ${feedUri(hostname, feed.rkey)}`)
})
