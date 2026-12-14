import type { Database, VideoMediaStatus } from '@openreel/db'
import { ids } from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'
import { loadFeeds } from '../src/config.ts'
import { chronological, type Feed } from '../src/feeds.ts'
import { freshDatabase, hasDb } from './db.ts'

const ALICE = 'did:plc:latestalice2222222222222'
const BOB = 'did:plc:latestbob222222222222222'
const LATEST = 'at://openreel.social/social.openreel.feed.generator/recent'
const uri = (author: string, rkey: string) => `at://${author}/social.openreel.video.post/${rkey}`

/**
 * Latest (chronological) against a real Postgres with posts at known times:
 * newest first, ties broken by post URI, and only videos ready to play. Runs
 * when TEST_DATABASE_URL is set (see ./db.ts).
 */
describe.skipIf(!hasDb)('Latest feed ordering against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_feedgen_latest_test'))
    app = createApp({
      db,
      feeds: loadFeeds(),
      publisher: 'openreel.social',
      serviceDid: 'did:web:openreel.social',
      keys: { signingKey: () => Promise.reject(new Error('unused')) },
    })
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media cascade`.execute(db)
    await db
      .insertInto('actor')
      .values([{ did: ALICE }, { did: BOB }])
      .execute()
  })

  async function post(
    author: string,
    rkey: string,
    sortAt: string,
    status: VideoMediaStatus = 'ready',
  ): Promise<string> {
    const at = new Date(sortAt)
    await db
      .insertInto('video_post')
      .values({
        uri: uri(author, rkey),
        cid: `cid-${rkey}`,
        author_did: author,
        video_cid: `video-${author}-${rkey}`,
        created_at: at,
        sort_at: at,
      })
      .execute()
    await db
      .insertInto('video_media')
      .values({ author_did: author, video_cid: `video-${author}-${rkey}`, status })
      .execute()
    return uri(author, rkey)
  }

  async function all(feed: Feed, limit: number): Promise<string[]> {
    const uris: string[] = []
    let cursor: string | undefined
    for (let i = 0; i < 20; i++) {
      const page = await feed.page(db, limit, cursor)
      uris.push(...page.feed.map((item) => item.post))
      if (page.cursor === undefined) return uris
      cursor = page.cursor
    }
    throw new Error('feed did not end')
  }

  it('shows three playable posts newest first', async () => {
    // Inserted out of order, so the result cannot be insertion order.
    const middle = await post(ALICE, 'middle', '2026-11-02T00:00:00Z')
    const newest = await post(BOB, 'newest', '2026-11-03T00:00:00Z')
    const oldest = await post(ALICE, 'oldest', '2026-11-01T00:00:00Z')

    const res = await request(app)
      .get(`/xrpc/${ids.SocialOpenreelFeedGetFeedSkeleton}`)
      .query({ feed: LATEST })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ feed: [newest, middle, oldest].map((p) => ({ post: p })) })
  })

  it('breaks a tie in time by post URI, the same way on every page', async () => {
    const same = '2026-11-02T00:00:00Z'
    const a = await post(ALICE, 'tie-a', same)
    const c = await post(ALICE, 'tie-c', same)
    const b = await post(ALICE, 'tie-b', same)
    const bob = await post(BOB, 'tie', same)
    const older = await post(ALICE, 'older', '2026-11-01T00:00:00Z')
    const newer = await post(ALICE, 'newer', '2026-11-03T00:00:00Z')

    // Equal times: URI descending (BOB's DID sorts after ALICE's).
    const expected = [newer, bob, c, b, a, older]
    expect(await all(chronological(), 100)).toEqual(expected)
    // Page boundaries inside the tie neither skip nor repeat a post.
    expect(await all(chronological(), 1)).toEqual(expected)
    expect(await all(chronological(), 2)).toEqual(expected)
    expect(await all(chronological(), 4)).toEqual(expected)
  })

  it.each(['pending', 'processing', 'failed', 'removing'] as const)(
    'leaves out a video whose media is %s',
    async (status) => {
      const ready = await post(ALICE, 'ready', '2026-11-01T00:00:00Z')
      const notReady = await post(ALICE, status, '2026-11-02T00:00:00Z', status)
      const uris = await all(chronological(), 100)
      expect(uris).toEqual([ready])
      expect(uris).not.toContain(notReady)
    },
  )

  it('leaves out a post whose media row does not exist yet', async () => {
    const ready = await post(ALICE, 'ready', '2026-11-01T00:00:00Z')
    await db
      .insertInto('video_post')
      .values({
        uri: uri(ALICE, 'orphan'),
        cid: 'cid-orphan',
        author_did: ALICE,
        video_cid: 'video-orphan',
        created_at: new Date('2026-11-03T00:00:00Z'),
        sort_at: new Date('2026-11-03T00:00:00Z'),
      })
      .execute()
    expect(await all(chronological(), 100)).toEqual([ready])
  })

  it('shows a video once its media becomes ready', async () => {
    const pending = await post(ALICE, 'later', '2026-11-02T00:00:00Z', 'processing')
    const ready = await post(ALICE, 'ready', '2026-11-01T00:00:00Z')
    expect(await all(chronological(), 100)).toEqual([ready])
    await db.updateTable('video_media').set({ status: 'ready' }).execute()
    expect(await all(chronological(), 100)).toEqual([pending, ready])
  })
})
