// A minimal OpenReel feed generator: the two XRPC methods an AppView and the
// app call, on Node's own HTTP server, with no dependencies. Copy this
// directory to start your own; docs/guides/feed-generator.md walks through it.

import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'

const DESCRIBE = 'social.openreel.feed.describeFeedGenerator'
const SKELETON = 'social.openreel.feed.getFeedSkeleton'
const GENERATOR_COLLECTION = 'social.openreel.feed.generator'

/** `social.openreel.feed.getFeedSkeleton` limits: 1-100, 30 when absent. */
const MIN_LIMIT = 1
const MAX_LIMIT = 100
const DEFAULT_LIMIT = 30

/** One feed this generator serves. */
export interface ExampleFeed {
  /** Record key: the last segment of the feed's AT-URI. Letters, digits, hyphens. */
  rkey: string
  /** At most 24 characters; the app shows it as the tab name. */
  displayName: string
  description?: string
  /**
   * Your ranking family, shown to viewers as is: one of `chronological`,
   * `heuristic`, `social`, `personalized`, `collaborative`, `hybrid`
   * (`social.openreel.feed.defs#generatorView`).
   */
  rankingCriteria: string
  /**
   * Every post the feed shows, best first, as `at://` URIs of
   * `social.openreel.video.post` records. The AppView hydrates them and
   * leaves out any it has not indexed, cannot play, or will not show.
   */
  posts(): Promise<string[]>
}

export interface GeneratorOptions {
  /**
   * The domain this generator is served at over HTTPS, e.g.
   * `feeds.example.com`. Feed URIs use it as their authority, which is how
   * the AppView finds the host and how the app checks that a domain only
   * lists its own feeds.
   */
  hostname: string
  feeds: ExampleFeed[]
}

/** `at://<hostname>/social.openreel.feed.generator/<rkey>`. */
export function feedUri(hostname: string, rkey: string): string {
  return `at://${hostname}/${GENERATOR_COLLECTION}/${rkey}`
}

/** Builds the request handler; pass it to `http.createServer`. */
export function createFeedGenerator(options: GeneratorOptions): RequestListener {
  const byUri = new Map(options.feeds.map((feed) => [feedUri(options.hostname, feed.rkey), feed]))
  const views = options.feeds.map((feed) => ({
    uri: feedUri(options.hostname, feed.rkey),
    displayName: feed.displayName,
    ...(feed.description === undefined ? {} : { description: feed.description }),
    rankingCriteria: feed.rankingCriteria,
  }))

  return (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://generator.invalid')
    if (req.method !== 'GET') {
      send(res, 405, { error: 'InvalidRequest', message: 'only GET is supported' })
      return
    }
    if (url.pathname === `/xrpc/${DESCRIBE}`) {
      send(res, 200, { feeds: views })
      return
    }
    if (url.pathname === `/xrpc/${SKELETON}`) {
      getFeedSkeleton(byUri, url.searchParams).then(
        ({ status, body }) => send(res, status, body),
        (error: unknown) => {
          console.error('[feed-generator] getFeedSkeleton failed:', error)
          send(res, 500, { error: 'InternalServerError', message: 'failed to build feed' })
        },
      )
      return
    }
    send(res, 404, { error: 'MethodNotImplemented', message: `no method at ${url.pathname}` })
  }
}

async function getFeedSkeleton(
  feeds: Map<string, ExampleFeed>,
  params: URLSearchParams,
): Promise<{ status: number; body: unknown }> {
  const uri = params.get('feed')
  if (uri === null) return invalid('feed is required')
  const feed = feeds.get(uri)
  if (feed === undefined) {
    return { status: 400, body: { error: 'UnknownFeed', message: `unknown feed: ${uri}` } }
  }

  const rawLimit = params.get('limit')
  const limit = rawLimit === null ? DEFAULT_LIMIT : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < MIN_LIMIT || limit > MAX_LIMIT) {
    return invalid(`limit must be an integer from ${MIN_LIMIT} to ${MAX_LIMIT}`)
  }

  // The cursor is opaque to the AppView and the app: they hand back whatever
  // the previous page returned. Here it is the offset of the next post.
  const rawCursor = params.get('cursor')
  const offset = rawCursor === null ? 0 : /^\d{1,6}$/.test(rawCursor) ? Number(rawCursor) : NaN
  if (Number.isNaN(offset)) return invalid('malformed cursor')

  const posts = await feed.posts()
  const page = posts.slice(offset, offset + limit)
  const next = offset + page.length
  return {
    status: 200,
    body: {
      feed: page.map((post) => ({ post })),
      // Return a cursor only while there is more; no cursor ends the feed.
      ...(next < posts.length ? { cursor: String(next) } : {}),
    },
  }
}

function invalid(message: string) {
  return { status: 400, body: { error: 'InvalidRequest', message } }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}
