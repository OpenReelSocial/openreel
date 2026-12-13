import { Secp256k1Keypair, type Keypair } from '@atproto/crypto'
import type { Database } from '@openreel/db'
import { ids } from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'
import { loadFeeds } from '../src/config.ts'
import { freshDatabase, hasDb } from './db.ts'
import { SERVICE, serviceJwt, VIEWER } from './service-jwt.ts'

const ALICE = 'did:plc:alice000000000000000000000'
const BOB = 'did:plc:bob00000000000000000000000'
const HOUR = 3_600_000
const FOLLOWING = 'at://openreel.social/social.openreel.feed.generator/following'
const LATEST = 'at://openreel.social/social.openreel.feed.generator/recent'

/**
 * The Following feed end to end against a real Postgres: service auth names
 * the viewer, and the feed is the newest playable posts by accounts the viewer
 * follows. Runs when TEST_DATABASE_URL is set (see ./db.ts).
 */
describe.skipIf(!hasDb)('following feed against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let keypair: Keypair
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_feedgen_following_test'))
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

  beforeEach(async () => {
    await sql`truncate actor, follow, video_post, video_media cascade`.execute(db)
    await db
      .insertInto('actor')
      .values([{ did: VIEWER }, { did: ALICE }, { did: BOB }])
      .execute()
    // The viewer follows Alice (twice) and nobody else.
    await db
      .insertInto('follow')
      .values(
        ['3kf1', '3kf2'].map((rkey) => ({
          uri: `at://${VIEWER}/app.bsky.graph.follow/${rkey}`,
          cid: 'cid',
          actor_did: VIEWER,
          subject_did: ALICE,
          created_at: new Date(),
        })),
      )
      .execute()
    await post(ALICE, 'a1', 3)
    await post(ALICE, 'a2', 2)
    await post(ALICE, 'a3', 1)
    await post(ALICE, 'pending', 0, 'pending')
    await post(BOB, 'b1', 0)
    await post(VIEWER, 'own', 0)
  })

  async function post(did: string, rkey: string, ageHours: number, status = 'ready') {
    const sortAt = new Date(Date.now() - ageHours * HOUR)
    await db
      .insertInto('video_post')
      .values({
        uri: uri(did, rkey),
        cid: `cid-${rkey}`,
        author_did: did,
        video_cid: `video-${rkey}`,
        created_at: sortAt,
        sort_at: sortAt,
      })
      .execute()
    await db
      .insertInto('video_media')
      .values({
        author_did: did,
        video_cid: `video-${rkey}`,
        status: status as 'ready' | 'pending',
      })
      .execute()
  }

  const uri = (did: string, rkey: string) => `at://${did}/social.openreel.video.post/${rkey}`

  async function skeleton(query: Record<string, string>, token?: string) {
    let req = request(app).get(`/xrpc/${ids.SocialOpenreelFeedGetFeedSkeleton}`).query(query)
    if (token !== undefined) req = req.set('Authorization', `Bearer ${token}`)
    const res = await req
    const body = res.body as { feed?: { post: string }[]; cursor?: string; error?: string }
    return { status: res.status, body, uris: () => (body.feed ?? []).map((item) => item.post) }
  }

  it("lists the followed accounts' playable posts, newest first", async () => {
    const page = await skeleton({ feed: FOLLOWING }, await serviceJwt(keypair))
    expect(page.status).toBe(200)
    expect(page.uris()).toEqual([uri(ALICE, 'a3'), uri(ALICE, 'a2'), uri(ALICE, 'a1')])
    expect(page.body.cursor).toBeUndefined()
  })

  it('pages with a cursor', async () => {
    const token = await serviceJwt(keypair)
    const first = await skeleton({ feed: FOLLOWING, limit: '2' }, token)
    expect(first.uris()).toEqual([uri(ALICE, 'a3'), uri(ALICE, 'a2')])
    const second = await skeleton(
      { feed: FOLLOWING, limit: '2', cursor: first.body.cursor ?? '' },
      token,
    )
    expect(second.uris()).toEqual([uri(ALICE, 'a1')])
  })

  it('is empty for a viewer who follows nobody', async () => {
    await db.deleteFrom('follow').execute()
    const page = await skeleton({ feed: FOLLOWING }, await serviceJwt(keypair))
    expect(page.status).toBe(200)
    expect(page.uris()).toEqual([])
  })

  it('needs the viewer', async () => {
    const page = await skeleton({ feed: FOLLOWING })
    expect(page.status).toBe(401)
    expect(page.body.error).toBe('AuthenticationRequired')
  })

  it('rejects a token for another service, even on a feed that needs no viewer', async () => {
    const token = await serviceJwt(keypair, { aud: 'did:web:elsewhere.example' })
    expect((await skeleton({ feed: FOLLOWING }, token)).body.error).toBe('BadJwtAudience')
    expect((await skeleton({ feed: LATEST }, token)).status).toBe(401)
  })

  it('serves feeds that ignore the viewer with or without a token', async () => {
    const anonymous = await skeleton({ feed: LATEST })
    const signedIn = await skeleton({ feed: LATEST }, await serviceJwt(keypair))
    expect(anonymous.status).toBe(200)
    expect(signedIn.uris()).toEqual(anonymous.uris())
    // Every playable post: Alice's three, Bob's, and the viewer's own.
    expect(anonymous.uris()).toHaveLength(5)
  })
})
