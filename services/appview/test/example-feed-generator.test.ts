import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { createDb, type Database } from '@openreel/db'
import {
  ids,
  lexicons,
  type SocialOpenreelFeedDescribeFeedGenerator,
  type SocialOpenreelFeedGetFeed,
} from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createFeedGenerator,
  feedUri,
  type ExampleFeed,
} from '../../../examples/feed-generator/generator.ts'
import { shortClipsFeed } from '../../../examples/feed-generator/short-clips.ts'
import { createApp } from '../src/app.ts'
import { feedAuthority, RoutingSkeletonSource } from '../src/feed-routing.ts'
import type { JetstreamEvent } from '../src/indexer/events.ts'
import { Indexer, VIDEO_POST_COLLECTION } from '../src/indexer/indexer.ts'
import { PublicFetchError, type PublicJsonFetch } from '../src/public-http.ts'
import type { SkeletonSource } from '../src/skeleton.ts'
import { freshDatabase, hasDb } from './db.ts'

/*
 * The example third-party feed generator (examples/feed-generator/, see
 * docs/guides/feed-generator.md) run over real HTTP: its responses against the
 * Lexicons, and the AppView routing a feed URI on its domain to it, including
 * when it is slow, malformed, failing, or gone.
 *
 * The AppView reaches external generators through the public-only client
 * (public-http.ts: HTTPS on 443 to public addresses), which a test on
 * loopback cannot satisfy. `viaLoopback` stands in for it, sending what the
 * AppView asked of https://<domain> to the example on 127.0.0.1 and failing
 * the way that client fails. The client's own guards are tested in
 * external-feeds.test.ts.
 */

const DOMAIN = 'feeds.example.test'
const OURS = 'at://openreel.social/social.openreel.feed.generator/recent'
const ALICE = 'did:plc:alice000000000000000000000'
const post = (rkey: string) => `at://${ALICE}/${VIDEO_POST_COLLECTION}/${rkey}`

afterEach(() => {
  vi.restoreAllMocks()
})

/** Starts `handler` on a loopback port. */
async function listen(handler: RequestListener): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { server, origin: `http://127.0.0.1:${port}` }
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

/** A feed whose posts the test sets; `fail` makes building it throw. */
function fixedFeed(rkey: string): ExampleFeed & { uris: string[]; fail: boolean } {
  const feed = {
    rkey,
    displayName: 'Fixed',
    description: 'Whatever the test says, in that order.',
    rankingCriteria: 'heuristic',
    uris: [] as string[],
    fail: false,
    posts: () =>
      feed.fail ? Promise.reject(new Error('ranking broke')) : Promise.resolve([...feed.uris]),
  }
  return feed
}

/** How the generator under test answers; `normal` is the example itself. */
type Mode = 'normal' | 'slow' | 'malformed' | 'not-json' | 'error' | 'drop'

/**
 * Wraps the example so a test can make it misbehave, and records what it
 * was asked (path, query, Authorization header).
 */
function controllable(example: RequestListener) {
  const state = {
    mode: 'normal' as Mode,
    requests: [] as { url: URL; authorization: string | undefined }[],
  }
  const handler: RequestListener = (req, res) => {
    state.requests.push({
      url: new URL(req.url ?? '/', 'http://x'),
      authorization: req.headers.authorization,
    })
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    switch (state.mode) {
      case 'normal':
        return example(req, res)
      case 'slow':
        setTimeout(() => example(req, res), 1_000).unref()
        return
      case 'malformed':
        return json(200, { feed: [{ post: 'https://example.com/not-an-at-uri' }], cursor: 7 })
      case 'not-json':
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<html>maintenance</html>')
        return
      case 'error':
        return json(500, { error: 'InternalServerError', message: 'boom' })
      case 'drop':
        req.socket.destroy()
        return
    }
  }
  return { state, handler }
}

/**
 * Stands in for the AppView's public-only client: `https://<DOMAIN>/…` goes to
 * `origin` instead, with a deadline. Failures surface as the client's
 * `PublicFetchError('unreachable')` and non-JSON bodies as `undefined`, as
 * `createPublicJsonFetch` reports them.
 */
function viaLoopback(origin: string, asked: URL[], timeoutMs = 300): PublicJsonFetch {
  return async (url) => {
    asked.push(url)
    if (url.protocol !== 'https:' || url.hostname !== DOMAIN) {
      throw new PublicFetchError('blocked', `unexpected ${url.origin}`)
    }
    let res: Response
    let text: string
    try {
      res = await fetch(new URL(url.pathname + url.search, origin), {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })
      text = await res.text()
    } catch (error) {
      throw new PublicFetchError('unreachable', (error as Error).message)
    }
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      body = undefined
    }
    return { status: res.status, body }
  }
}

/** Our own generator's Latest, standing in for feedgen. */
function ourFeedgen(uris: () => string[]): SkeletonSource {
  return {
    getFeedSkeleton: () => Promise.resolve({ feed: uris().map((uri) => ({ post: uri })) }),
    describeFeeds: () =>
      Promise.resolve([{ uri: OURS, displayName: 'Latest', rankingCriteria: 'chronological' }]),
  }
}

describe('example feed generator, against the Lexicons', () => {
  const fixed = fixedFeed('fixed')
  let server: Server
  let origin: string

  beforeAll(async () => {
    ;({ server, origin } = await listen(createFeedGenerator({ hostname: DOMAIN, feeds: [fixed] })))
  })

  afterAll(() => close(server))

  beforeEach(() => {
    fixed.uris = Array.from({ length: 7 }, (_, i) => post(`3k${i}`))
    fixed.fail = false
  })

  async function get(method: string, query: Record<string, string> = {}) {
    const url = new URL(`/xrpc/${method}`, origin)
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value)
    const res = await fetch(url)
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }

  it('describes its feeds under its own domain', async () => {
    const res = await get(ids.SocialOpenreelFeedDescribeFeedGenerator)
    expect(res.status).toBe(200)
    lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedDescribeFeedGenerator, res.body)
    const body = res.body as unknown as SocialOpenreelFeedDescribeFeedGenerator.OutputSchema
    expect(body.feeds).toEqual([
      {
        uri: `at://${DOMAIN}/social.openreel.feed.generator/fixed`,
        displayName: 'Fixed',
        description: 'Whatever the test says, in that order.',
        rankingCriteria: 'heuristic',
      },
    ])
    // The app keeps only feeds whose authority is the domain it was given.
    for (const feed of body.feeds) expect(feedAuthority(feed.uri)).toBe(DOMAIN)
  })

  it('pages a skeleton that validates, ending without a cursor', async () => {
    const feed = feedUri(DOMAIN, 'fixed')
    const seen: string[] = []
    const sizes: number[] = []
    let cursor: string | undefined
    for (let i = 0; i < 5; i++) {
      const res = await get(ids.SocialOpenreelFeedGetFeedSkeleton, {
        feed,
        limit: '3',
        ...(cursor === undefined ? {} : { cursor }),
      })
      expect(res.status).toBe(200)
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetFeedSkeleton, res.body)
      const page = res.body as { feed: { post: string }[]; cursor?: string }
      sizes.push(page.feed.length)
      seen.push(...page.feed.map((item) => item.post))
      cursor = page.cursor
      if (cursor === undefined) break
    }
    expect(sizes).toEqual([3, 3, 1])
    expect(seen).toEqual(fixed.uris)
  })

  it('serves 30 by default and an empty feed with no cursor', async () => {
    fixed.uris = Array.from({ length: 40 }, (_, i) => post(`3k${i}`))
    const full = await get(ids.SocialOpenreelFeedGetFeedSkeleton, {
      feed: feedUri(DOMAIN, 'fixed'),
    })
    expect((full.body['feed'] as unknown[]).length).toBe(30)
    expect(full.body['cursor']).toBe('30')

    fixed.uris = []
    const empty = await get(ids.SocialOpenreelFeedGetFeedSkeleton, {
      feed: feedUri(DOMAIN, 'fixed'),
    })
    expect(empty).toEqual({ status: 200, body: { feed: [] } })
  })

  it.each([
    ['an unknown feed', { feed: feedUri(DOMAIN, 'nope') }, 'UnknownFeed'],
    ['a feed on another domain', { feed: feedUri('elsewhere.test', 'fixed') }, 'UnknownFeed'],
    ['no feed', {}, 'InvalidRequest'],
    ['limit 0', { feed: feedUri(DOMAIN, 'fixed'), limit: '0' }, 'InvalidRequest'],
    ['limit 101', { feed: feedUri(DOMAIN, 'fixed'), limit: '101' }, 'InvalidRequest'],
    ['a non-numeric limit', { feed: feedUri(DOMAIN, 'fixed'), limit: 'ten' }, 'InvalidRequest'],
    [
      'a cursor it did not issue',
      { feed: feedUri(DOMAIN, 'fixed'), cursor: 'x' },
      'InvalidRequest',
    ],
  ])('answers %s with an XRPC error', async (_name, query: Record<string, string>, error) => {
    const res = await get(ids.SocialOpenreelFeedGetFeedSkeleton, query)
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ error, message: expect.any(String) as unknown })
  })

  it('reports its own failure as a 500', async () => {
    fixed.fail = true
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const res = await get(ids.SocialOpenreelFeedGetFeedSkeleton, { feed: feedUri(DOMAIN, 'fixed') })
    expect(res).toEqual({
      status: 500,
      body: { error: 'InternalServerError', message: 'failed to build feed' },
    })
  })
})

describe('AppView routing a feed to the example generator over HTTP', () => {
  const fixed = fixedFeed('fixed')
  const generator = controllable(createFeedGenerator({ hostname: DOMAIN, feeds: [fixed] }))
  const asked: URL[] = []
  let server: Server
  let origin: string
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    ;({ server, origin } = await listen(generator.handler))
    app = createApp({
      // Never reached: every skeleton here is empty, so nothing is hydrated.
      db: createDb('postgres://nobody:nothing@203.0.113.1:1/none'),
      skeleton: new RoutingSkeletonSource(
        ourFeedgen(() => []),
        { localAuthorities: ['openreel.social'], external: viaLoopback(origin, asked) },
      ),
      defaultFeedUri: OURS,
      mediaPublicUrl: 'https://media.test',
    })
  })

  afterAll(() => close(server))

  beforeEach(() => {
    generator.state.mode = 'normal'
    generator.state.requests.length = 0
    asked.length = 0
    fixed.uris = []
    fixed.fail = false
  })

  const getFeed = async (query: Record<string, string>, authorization?: string) => {
    let req = request(app).get(`/xrpc/${ids.SocialOpenreelFeedGetFeed}`).query(query)
    if (authorization !== undefined) req = req.set('Authorization', authorization)
    const res = await req
    return { status: res.status, body: res.body as Record<string, unknown> }
  }
  const theirs = feedUri(DOMAIN, 'fixed')

  it("asks the feed's own domain for the skeleton, with the viewer's paging", async () => {
    const res = await getFeed({ feed: theirs, limit: '5', cursor: '0' })
    expect(res).toEqual({ status: 200, body: { feed: [] } })
    expect(asked.map((url) => url.origin)).toEqual([`https://${DOMAIN}`])
    const [reached] = generator.state.requests
    expect(reached?.url.pathname).toBe(`/xrpc/${ids.SocialOpenreelFeedGetFeedSkeleton}`)
    expect(Object.fromEntries(reached?.url.searchParams ?? [])).toEqual({
      feed: theirs,
      limit: '5',
      cursor: '0',
    })
  })

  it("never sends the viewer's service-auth token to it", async () => {
    const res = await getFeed({ feed: theirs }, 'Bearer header.payload.signature')
    expect(res.status).toBe(200)
    expect(generator.state.requests).toHaveLength(1)
    expect(generator.state.requests[0]?.authorization).toBeUndefined()
  })

  it("relays the generator's own XRPC errors", async () => {
    const res = await getFeed({ feed: feedUri(DOMAIN, 'retired') })
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ error: 'UnknownFeed' })

    const bad = await getFeed({ feed: theirs, cursor: 'not-ours' })
    expect(bad.status).toBe(400)
    expect(bad.body).toMatchObject({ error: 'InvalidRequest' })
  })

  it.each([
    ['times out', 'slow'],
    ['returns a skeleton that breaks the Lexicon', 'malformed'],
    ['returns something other than JSON', 'not-json'],
    ['fails with HTTP 500', 'error'],
    ['drops the connection', 'drop'],
  ] as const)(
    'reports a generator that %s as UpstreamFailure, and our feeds keep working',
    async (_name, mode) => {
      generator.state.mode = mode
      const res = await getFeed({ feed: theirs })
      expect(res.status).toBe(502)
      expect(res.body).toMatchObject({ error: 'UpstreamFailure' })
      expect(typeof res.body['message']).toBe('string')

      // Built-in feeds are unaffected, and the generator recovers once it does.
      expect((await getFeed({ feed: OURS })).status).toBe(200)
      expect((await getFeed({})).status).toBe(200)
      generator.state.mode = 'normal'
      expect((await getFeed({ feed: theirs })).status).toBe(200)
    },
  )

  it("reports the generator's own failure to build a feed as UpstreamFailure", async () => {
    fixed.fail = true
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const res = await getFeed({ feed: theirs })
    expect(res.status).toBe(502)
    expect(res.body).toMatchObject({ error: 'UpstreamFailure' })
  })

  it('reports a generator that has gone away as UpstreamFailure', async () => {
    const gone = createApp({
      db: createDb('postgres://nobody:nothing@203.0.113.1:1/none'),
      skeleton: new RoutingSkeletonSource(
        ourFeedgen(() => []),
        // Nothing listens on port 9 (discard) on loopback.
        { localAuthorities: ['openreel.social'], external: viaLoopback('http://127.0.0.1:9', []) },
      ),
      defaultFeedUri: OURS,
      mediaPublicUrl: 'https://media.test',
    })
    const res = await request(gone).get(`/xrpc/${ids.SocialOpenreelFeedGetFeed}`).query({
      feed: theirs,
    })
    expect(res.status).toBe(502)
    expect(res.body).toMatchObject({ error: 'UpstreamFailure' })
    expect(
      (await request(gone).get(`/xrpc/${ids.SocialOpenreelFeedGetFeed}`).query({ feed: OURS }))
        .status,
    ).toBe(200)
  })
})

/** Valid raw CIDs, one per uploaded blob. */
const BLOB = {
  newest: 'bafkreihvl7yw6zxugnqcm24v3nxy73ab25qdcbkda2xeuszyawmpnt6rcq',
  long: 'bafkreibmhjbetv3qoacymso33arnzl3zk5mg7tscrt5szkelsr2b5wula4',
  older: 'bafkreihunxjiuvez3dx66c4pxdxb5qofuxsapsjyc5a5k5v2rxvu6wpmh4',
  pending: 'bafkreicfhhsljceqphbkacx6vyf7yfbzqqhpen42d64bzc5conq22r3nnm',
  unlisted: 'bafkreid5zfxxo3eeepsxuj4fjcnd7hcd7nxhk2dw22wzvhfmjksoolwbsm',
}
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'

let time = 1_000
function createPost(rkey: keyof typeof BLOB, createdAt: string, visibility?: string) {
  const event: JetstreamEvent = {
    kind: 'commit',
    did: ALICE,
    time_us: time++,
    commit: {
      operation: 'create',
      collection: VIDEO_POST_COLLECTION,
      rkey,
      cid: CID,
      record: {
        $type: VIDEO_POST_COLLECTION,
        video: { $type: 'blob', ref: { $link: BLOB[rkey] }, mimeType: 'video/mp4', size: 1000 },
        durationMs: 5000,
        createdAt,
        ...(visibility === undefined ? {} : { visibility }),
      },
    },
  }
  return event
}

/**
 * The whole loop against a real Postgres: the example reads the AppView's
 * Latest over HTTP, and the AppView routes the example's feeds to it and
 * hydrates the answer. Runs when TEST_DATABASE_URL is set (see ./db.ts).
 */
describe.skipIf(!hasDb)('example generator end to end against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let appServer: Server
  let generatorServer: Server
  let app: ReturnType<typeof createApp>
  const fixed = fixedFeed('fixed')
  // Newest first, as feedgen's Latest would list them.
  const latest = ['newest', 'long', 'older', 'pending', 'unlisted'].map(post)

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_appview_example_generator_test'))
    const indexer = new Indexer(db, {
      resolve: (did) => Promise.resolve({ did, handle: 'alice.test' }),
    })
    await sql`truncate actor, video_post, video_media, video_post_stats cascade`.execute(db)
    await indexer.handle(createPost('unlisted', '2026-11-01T00:00:00Z', 'unlisted'))
    await indexer.handle(createPost('pending', '2026-11-02T00:00:00Z'))
    await indexer.handle(createPost('older', '2026-11-03T00:00:00Z'))
    await indexer.handle(createPost('long', '2026-11-04T00:00:00Z'))
    await indexer.handle(createPost('newest', '2026-11-05T00:00:00Z'))
    await db
      .updateTable('video_media')
      .set({ status: 'ready', duration_ms: 8_000 })
      .where('video_cid', '!=', BLOB.pending)
      .execute()
    await db
      .updateTable('video_media')
      .set({ duration_ms: 60_000 })
      .where('video_cid', '=', BLOB.long)
      .execute()

    // Started first so the example can be pointed at it; it learns where the
    // example lives through `external`, which reads `generatorOrigin` late.
    let generatorOrigin = ''
    const asked: URL[] = []
    const external: PublicJsonFetch = (url) => viaLoopback(generatorOrigin, asked)(url)
    app = createApp({
      db,
      skeleton: new RoutingSkeletonSource(
        ourFeedgen(() => latest),
        { localAuthorities: ['openreel.social'], external },
      ),
      defaultFeedUri: OURS,
      mediaPublicUrl: 'https://media.test',
    })
    let appOrigin: string
    ;({ server: appServer, origin: appOrigin } = await listen(app))
    const shortClips = shortClipsFeed({ appviewUrl: appOrigin, maxDurationMs: 15_000, cacheMs: 0 })
    ;({ server: generatorServer, origin: generatorOrigin } = await listen(
      createFeedGenerator({ hostname: DOMAIN, feeds: [shortClips, fixed] }),
    ))
  })

  afterAll(async () => {
    await close(generatorServer)
    await close(appServer)
    await drop()
  })

  async function getFeed(query: Record<string, string>) {
    const res = await request(app).get(`/xrpc/${ids.SocialOpenreelFeedGetFeed}`).query(query)
    expect(res.status).toBe(200)
    lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetFeed, res.body)
    const body = res.body as SocialOpenreelFeedGetFeed.OutputSchema
    return { uris: body.feed.map((view) => view.uri), cursor: body.cursor }
  }

  it("plays the generator's order, leaving out posts the AppView will not show", async () => {
    // Reversed from Latest, plus a post the AppView never indexed, one still
    // transcoding, and one its author unlisted.
    fixed.uris = [
      post('older'),
      post('pending'),
      post('never-indexed'),
      post('newest'),
      post('unlisted'),
      post('long'),
    ]
    expect(await getFeed({ feed: feedUri(DOMAIN, 'fixed') })).toEqual({
      uris: [post('older'), post('newest'), post('long')],
      cursor: undefined,
    })
  })

  it("pages with the generator's cursor", async () => {
    fixed.uris = [post('long'), post('older'), post('newest')]
    const feed = feedUri(DOMAIN, 'fixed')
    const first = await getFeed({ feed, limit: '2' })
    expect(first).toEqual({ uris: [post('long'), post('older')], cursor: '2' })
    expect(await getFeed({ feed, limit: '2', cursor: '2' })).toEqual({
      uris: [post('newest')],
      cursor: undefined,
    })
  })

  it('serves the shipped example feed: short clips from Latest, newest first', async () => {
    const feed = feedUri(DOMAIN, 'short-clips')
    expect(await getFeed({ feed })).toEqual({
      uris: [post('newest'), post('older')],
      cursor: undefined,
    })
    const first = await getFeed({ feed, limit: '1' })
    expect(first).toEqual({ uris: [post('newest')], cursor: '1' })
    expect(await getFeed({ feed, limit: '1', cursor: '1' })).toEqual({
      uris: [post('older')],
      cursor: undefined,
    })
  })
})
