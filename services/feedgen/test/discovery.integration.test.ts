import { Secp256k1Keypair, type Keypair } from '@atproto/crypto'
import type { Database } from '@openreel/db'
import { ids } from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'
import { loadFeeds } from '../src/config.ts'
import { socialDiscovery, type Feed, type LabelPolicy } from '../src/feeds.ts'
import { freshDatabase, hasDb } from './db.ts'
import { SERVICE, serviceJwt, VIEWER } from './service-jwt.ts'

// did:plc identifiers are 24 base32 characters.
const did = (name: string) => `did:plc:${name.padEnd(24, '2')}`
const A = did('discoa')
const B = did('discob')
const C = did('discoc')
const D = did('discod')
const E = did('discoe')
const X = did('discox')
const W = did('discow')
const Y = did('discoy')
const Z = did('discoz')
const BASELINE = 'did:web:mod.feedgen.test'
const HOUR = 3_600_000
const DISCOVER = 'at://openreel.social/social.openreel.feed.generator/discover'

const uri = (author: string, rkey: string) => `at://${author}/social.openreel.video.post/${rkey}`

/**
 * Friends of friends (social discovery) against a real Postgres: creators the
 * viewer's follows follow, ranked by how many of them do and by recency, then
 * everyone else the viewer does not follow. Runs when TEST_DATABASE_URL is set
 * (see ./db.ts).
 */
describe.skipIf(!hasDb)('social discovery feed against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let keypair: Keypair
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_feedgen_discovery_test'))
    keypair = await Secp256k1Keypair.create()
    app = createApp({
      db,
      feeds: loadFeeds(),
      publisher: 'openreel.social',
      serviceDid: SERVICE,
      keys: { signingKey: () => Promise.resolve(keypair.did()) },
    })
  })

  afterAll(() => drop())

  let rkey = 0
  async function follow(actor: string, subject: string) {
    await db
      .insertInto('follow')
      .values({
        uri: `at://${actor}/app.bsky.graph.follow/${rkey++}`,
        cid: 'cid',
        actor_did: actor,
        subject_did: subject,
        created_at: new Date(),
      })
      .execute()
  }

  async function post(author: string, name: string, ageHours: number, status = 'ready') {
    const sortAt = new Date(Date.now() - ageHours * HOUR)
    await db
      .insertInto('video_post')
      .values({
        uri: uri(author, name),
        cid: `cid-${name}`,
        author_did: author,
        video_cid: `video-${name}`,
        created_at: sortAt,
        sort_at: sortAt,
      })
      .execute()
    await db
      .insertInto('video_media')
      .values({
        author_did: author,
        video_cid: `video-${name}`,
        status: status as 'ready' | 'pending',
      })
      .execute()
    return uri(author, name)
  }

  let c1: string, d1: string, e1: string, b1: string, x1: string, w1: string, own: string

  beforeEach(async () => {
    await sql`truncate actor, follow, video_post, video_media, label cascade`.execute(db)
    await db
      .insertInto('actor')
      .values([VIEWER, A, B, C, D, E, X, W, Y, Z].map((d) => ({ did: d })))
      .execute()
    // The viewer follows A and B. Between them they follow C twice over and
    // D and E once each (B wrote two records for E; it still counts once).
    // A also follows the viewer and B, who are not candidates.
    await follow(VIEWER, A)
    await follow(VIEWER, B)
    await follow(A, C)
    await follow(B, C)
    await follow(A, D)
    await follow(B, E)
    await follow(B, E)
    await follow(A, VIEWER)
    await follow(A, B)
    // Outside the viewer's graph: two accounts follow X, nobody follows W.
    await follow(Y, X)
    await follow(Z, X)

    c1 = await post(C, 'c1', 10)
    d1 = await post(D, 'd1', 1)
    e1 = await post(E, 'e1', 30)
    await post(C, 'pending', 0, 'pending')
    b1 = await post(B, 'b1', 0.5)
    own = await post(VIEWER, 'own', 0)
    x1 = await post(X, 'x1', 20)
    w1 = await post(W, 'w1', 0)
  })

  async function skeleton(query: Record<string, string>, token?: string) {
    let req = request(app).get(`/xrpc/${ids.SocialOpenreelFeedGetFeedSkeleton}`).query(query)
    if (token !== undefined) req = req.set('Authorization', `Bearer ${token}`)
    const res = await req
    const body = res.body as { feed?: { post: string }[]; cursor?: string; error?: string }
    return { status: res.status, body, uris: () => (body.feed ?? []).map((item) => item.post) }
  }

  /** Every page of a feed, `limit` at a time. */
  async function all(feed: Feed, limit: number): Promise<string[]> {
    const uris: string[] = []
    let cursor: string | undefined
    for (let i = 0; i < 20; i++) {
      const page = await feed.page(db, limit, cursor, VIEWER)
      uris.push(...page.feed.map((item) => item.post))
      if (page.cursor === undefined) return uris
      cursor = page.cursor
    }
    throw new Error('feed did not end')
  }

  it('ranks second-degree creators by how many follows follow them, then everyone else', async () => {
    const page = await skeleton({ feed: DISCOVER }, await serviceJwt(keypair))
    expect(page.status).toBe(200)
    // C (followed by both of the viewer's follows) leads though D posted
    // later; D and E tie on the graph and D is newer. Then the fallback: X
    // (two followers) above W (none) though W posted later. Followed
    // accounts (B), the viewer's own post, and unplayable posts are left out.
    expect(page.uris()).toEqual([c1, d1, e1, x1, w1])
    expect(page.uris()).not.toContain(b1)
    expect(page.uris()).not.toContain(own)
    expect(page.body.cursor).toBeUndefined()
  })

  it('pages by offset to the same order', async () => {
    const token = await serviceJwt(keypair)
    const first = await skeleton({ feed: DISCOVER, limit: '2' }, token)
    expect(first.uris()).toEqual([c1, d1])
    expect(first.body.cursor).toBe('2')
    expect(await all(socialDiscovery(), 2)).toEqual([c1, d1, e1, x1, w1])
  })

  it('falls back to creators many accounts follow when the viewer follows no one', async () => {
    await db.deleteFrom('follow').where('actor_did', '=', VIEWER).execute()
    const uris = await all(socialDiscovery(), 100)
    // Every other account's playable posts; W, with no followers, is last.
    expect(uris).toHaveLength(6)
    expect(uris).toEqual(expect.arrayContaining([b1, c1, d1, e1, x1, w1]))
    expect(uris.at(-1)).toBe(w1)
  })

  it('is newest first when no follows are indexed at all', async () => {
    await db.deleteFrom('follow').execute()
    expect(await all(socialDiscovery(), 100)).toEqual([w1, b1, d1, c1, x1, e1])
  })

  it('needs the viewer', async () => {
    const page = await skeleton({ feed: DISCOVER })
    expect(page.status).toBe(401)
    expect(page.body.error).toBe('AuthenticationRequired')
  })

  it('applies the label policy: spam sinks, safe-only admits only safe posts', async () => {
    const label = (subject: string, val: string) =>
      db
        .insertInto('label')
        .values({ src: BASELINE, uri: subject, val, cts: new Date(), sig: new Uint8Array([1]) })
        .execute()
    await label(c1, 'spam')
    await label(X, 'spam')
    await label(d1, 'safe')
    await label(w1, 'safe')

    const policy: LabelPolicy = { baselineLabeler: BASELINE }
    expect(await all(socialDiscovery(policy), 100)).toEqual([d1, e1, w1, c1, x1])
    const safeOnly: LabelPolicy = { baselineLabeler: BASELINE, safeOnly: true }
    expect(await all(socialDiscovery(safeOnly), 100)).toEqual([d1, w1])
  })
})
