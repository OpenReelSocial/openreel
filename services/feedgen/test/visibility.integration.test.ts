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
const feedUri = (id: string) => `at://openreel.social/social.openreel.feed.generator/${id}`
const uri = (rkey: string) => `at://${ALICE}/social.openreel.video.post/${rkey}`

/**
 * Post visibility against a real Postgres: only public posts (visibility
 * unset or 'public') reach any configured feed. Unlisted posts, and values
 * the generator does not recognize, are left out of all of them. Runs when
 * TEST_DATABASE_URL is set (see ./db.ts).
 */
describe.skipIf(!hasDb)('post visibility in feeds against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let keypair: Keypair
  let app: ReturnType<typeof createApp>
  const feeds = loadFeeds()

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_feedgen_visibility_test'))
    keypair = await Secp256k1Keypair.create()
    app = createApp({
      db,
      feeds,
      publisher: 'openreel.social',
      serviceDid: SERVICE,
      keys: { signingKey: () => Promise.resolve(keypair.did()) },
    })
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, follow, video_post, video_media, video_like, video_post_stats cascade`.execute(
      db,
    )
    await db
      .insertInto('actor')
      .values([{ did: VIEWER }, { did: ALICE }, { did: BOB }])
      .execute()
    // The viewer follows Alice (who posts) and Bob (who likes and watches
    // everything), so social feeds have something to show.
    await db
      .insertInto('follow')
      .values(
        [ALICE, BOB].map((subject, i) => ({
          uri: `at://${VIEWER}/app.bsky.graph.follow/3kf${i}`,
          cid: 'cid',
          actor_did: VIEWER,
          subject_did: subject,
          created_at: new Date(),
        })),
      )
      .execute()
    // The unlisted posts are the newest and the most engaged with, so any
    // feed that let them through would rank them first.
    await post('public', 3, 'public')
    await post('absent', 2, undefined)
    await post('unlisted', 1, 'unlisted', 50)
    await post('future', 0, 'followers-only', 50)
  })

  async function post(rkey: string, ageHours: number, visibility?: string, likes = 1) {
    const sortAt = new Date(Date.now() - ageHours * HOUR)
    await db
      .insertInto('video_post')
      .values({
        uri: uri(rkey),
        cid: `cid-${rkey}`,
        author_did: ALICE,
        video_cid: `video-${rkey}`,
        created_at: sortAt,
        sort_at: sortAt,
        ...(visibility === undefined ? {} : { visibility }),
      })
      .execute()
    await db
      .insertInto('video_media')
      .values({ author_did: ALICE, video_cid: `video-${rkey}`, status: 'ready' })
      .execute()
    await db
      .insertInto('video_like')
      .values({
        uri: `at://${BOB}/social.openreel.engagement.like/${rkey}`,
        cid: 'cid',
        actor_did: BOB,
        subject_uri: uri(rkey),
        created_at: new Date(),
      })
      .execute()
    await db
      .insertInto('video_post_stats')
      .values({
        uri: uri(rkey),
        view_count: likes,
        like_count: likes,
        viewer_count: likes,
        viewer_like_count: likes,
        avg_completion_rate: 1,
      })
      .execute()
  }

  async function skeleton(feed: string, token: string) {
    const res = await request(app)
      .get(`/xrpc/${ids.SocialOpenreelFeedGetFeedSkeleton}`)
      .query({ feed })
      .set('Authorization', `Bearer ${token}`)
    const body = res.body as { feed?: { post: string }[] }
    return { status: res.status, uris: (body.feed ?? []).map((item) => item.post) }
  }

  it('stores an absent visibility as public', async () => {
    const row = await db
      .selectFrom('video_post')
      .select('visibility')
      .where('uri', '=', uri('absent'))
      .executeTakeFirstOrThrow()
    expect(row.visibility).toBe('public')
  })

  // Every configured feed, so a feed added to feeds.json is covered too.
  it.each(feeds.map((feed) => feed.id))('keeps unlisted posts out of %s', async (id) => {
    const page = await skeleton(feedUri(id), await serviceJwt(keypair))
    expect(page.status).toBe(200)
    expect(page.uris).not.toContain(uri('unlisted'))
    expect(page.uris).not.toContain(uri('future'))
  })

  it.each(['recent', 'following', 'popular', 'trending'])(
    'still shows public posts in %s',
    async (id) => {
      const page = await skeleton(feedUri(id), await serviceJwt(keypair))
      expect([...page.uris].sort()).toEqual([uri('absent'), uri('public')])
    },
  )
})
