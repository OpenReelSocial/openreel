import type { Database } from '@openreel/db'
import { ids, lexicons } from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'
import { loadFeeds } from '../src/config.ts'
import { freshDatabase, hasDb } from './db.ts'

const AUTHOR = 'did:plc:pagingauthor222222222222'
const HOUR = 3_600_000
const PAGE = 3
const feedUri = (id: string) => `at://openreel.social/social.openreel.feed.generator/${id}`

/**
 * Paging getFeedSkeleton over HTTP against a real Postgres, three posts a
 * page, for a chronological feed (Latest, keyset cursor) and the weighted
 * ones (Popular and Trending, offset cursor). Runs when TEST_DATABASE_URL is
 * set (see ./db.ts).
 */
describe.skipIf(!hasDb)('feed pagination against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_feedgen_pagination_test'))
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
    await sql`truncate actor, video_post, video_media, video_post_stats cascade`.execute(db)
    await db.insertInto('actor').values({ did: AUTHOR }).execute()
  })

  /** `count` playable posts, plus one still processing that no page may show. */
  async function seed(count: number): Promise<string[]> {
    const uris: string[] = []
    for (let i = 0; i < count + 1; i++) {
      const uri = `at://${AUTHOR}/social.openreel.video.post/p${i}`
      const sortAt = new Date(Date.now() - (i + 1) * HOUR)
      await db
        .insertInto('video_post')
        .values({
          uri,
          cid: `cid-${i}`,
          author_did: AUTHOR,
          video_cid: `video-${i}`,
          created_at: sortAt,
          sort_at: sortAt,
        })
        .execute()
      const processing = i === count
      await db
        .insertInto('video_media')
        .values({
          author_did: AUTHOR,
          video_cid: `video-${i}`,
          status: processing ? 'processing' : 'ready',
        })
        .execute()
      // Distinct engagement so weighted feeds have a definite order.
      await db
        .insertInto('video_post_stats')
        .values({
          uri,
          like_count: (i * 7) % 11,
          view_count: 10 + i,
          viewer_count: 10 + i,
          viewer_like_count: (i * 7) % 11,
          avg_completion_rate: ((i * 3) % 10) / 10,
        })
        .execute()
      if (!processing) uris.push(uri)
    }
    return uris
  }

  async function skeleton(feed: string, query: Record<string, string> = {}) {
    const res = await request(app)
      .get(`/xrpc/${ids.SocialOpenreelFeedGetFeedSkeleton}`)
      .query({ feed: feedUri(feed), ...query })
    return res
  }

  /** Every page, three at a time, as returned. */
  async function pages(feed: string): Promise<string[][]> {
    const result: string[][] = []
    let cursor: string | undefined
    for (let i = 0; i < 10; i++) {
      const res = await skeleton(feed, {
        limit: String(PAGE),
        ...(cursor === undefined ? {} : { cursor }),
      })
      expect(res.status).toBe(200)
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetFeedSkeleton, res.body)
      const body = res.body as { feed: { post: string }[]; cursor?: string }
      expect(body.feed.length).toBeLessThanOrEqual(PAGE)
      // A short page is the last one.
      if (body.feed.length < PAGE) expect(body.cursor).toBeUndefined()
      result.push(body.feed.map((item) => item.post))
      if (body.cursor === undefined) return result
      cursor = body.cursor
    }
    throw new Error('feed did not end')
  }

  // A full last page still carries a cursor; the page after it is empty.
  const sizes: Record<number, number[]> = { 0: [0], 2: [2], 3: [3, 0], 7: [3, 3, 1] }

  describe.each(['recent', 'popular', 'trending'])('%s', (feed) => {
    it.each([0, 2, 3, 7])('pages %i playable posts 3 at a time', async (count) => {
      const playable = await seed(count)
      const got = await pages(feed)
      expect(got.map((page) => page.length)).toEqual(sizes[count])
      const flat = got.flat()
      // Every playable post exactly once: no skips, no repeats.
      expect(new Set(flat).size).toBe(flat.length)
      expect([...flat].sort()).toEqual([...playable].sort())
    })

    it('pages to the same order as one big page', async () => {
      await seed(7)
      const whole = await skeleton(feed, { limit: '100' })
      const order = (whole.body as { feed: { post: string }[] }).feed.map((item) => item.post)
      expect((await pages(feed)).flat()).toEqual(order)
    })

    it('rejects a cursor it did not issue', async () => {
      await seed(2)
      const res = await skeleton(feed, { cursor: 'not-a-cursor' })
      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({ error: 'InvalidRequest' })
    })
  })

  it('serves Latest newest first and the weighted feeds in score order', async () => {
    const playable = await seed(7)
    const latest = (await pages('recent')).flat()
    expect(latest).toEqual(playable)
    // Popular is likes alone: like counts (i * 7) % 11 = 0, 7, 3, 10, 6, 2, 9.
    const popular = (await pages('popular')).flat()
    expect(popular).toEqual([3, 6, 1, 4, 2, 5, 0].map((i) => playable[i]))
  })

  it.each([
    ['0', 400],
    ['101', 400],
    ['1', 200],
    ['100', 200],
  ])('treats limit=%s per the Lexicon (HTTP %i)', async (limit, status) => {
    await seed(2)
    expect((await skeleton('recent', { limit })).status).toBe(status)
  })
})
