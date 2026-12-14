import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from '@openreel/db'

import type { SignalWeight } from '../src/config.ts'
import { loadFeeds } from '../src/config.ts'
import { weighted } from '../src/feeds.ts'
import { freshDatabase, hasDb } from './db.ts'

/**
 * Runs the weighted scoring SQL against a real Postgres when TEST_DATABASE_URL
 * is set (see ./db.ts).
 */

const AUTHOR = 'did:plc:rankingtest00000000000001'
const HOUR = 3_600_000

interface Fixture {
  ageHours?: number
  /** Omit for a post with no stats row at all. */
  stats?: {
    views?: number
    completion?: number | null
    likes?: number
    viewers?: number
    viewerLikes?: number
  }
}

describe.skipIf(!hasDb)('weighted ranking against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_feedgen_ranking_test'))
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media, video_post_stats cascade`.execute(db)
    await db.insertInto('actor').values({ did: AUTHOR, handle: 'ranking.test' }).execute()
  })

  async function post(name: string, fixture: Fixture = {}): Promise<string> {
    const uri = `at://${AUTHOR}/social.openreel.video.post/${name}`
    const sortAt = new Date(Date.now() - (fixture.ageHours ?? 0) * HOUR)
    await db
      .insertInto('video_post')
      .values({
        uri,
        cid: `cid-${name}`,
        author_did: AUTHOR,
        video_cid: `video-${name}`,
        created_at: sortAt,
        sort_at: sortAt,
      })
      .execute()
    await db
      .insertInto('video_media')
      .values({ author_did: AUTHOR, video_cid: `video-${name}`, status: 'ready' })
      .execute()
    const stats = fixture.stats
    if (stats !== undefined) {
      await db
        .insertInto('video_post_stats')
        .values({
          uri,
          view_count: stats.views ?? 0,
          avg_completion_rate: stats.completion ?? null,
          like_count: stats.likes ?? 0,
          viewer_count: stats.viewers ?? 0,
          viewer_like_count: stats.viewerLikes ?? 0,
        })
        .execute()
    }
    return uri
  }

  async function rank(weights: SignalWeight[]): Promise<string[]> {
    const page = await weighted(weights).page(db, 100, undefined)
    return page.feed.map((item) => item.post.split('/').pop() ?? '')
  }

  it('ranks a post with 10 likes above one with 2 in a likes-only feed', async () => {
    // The less-liked post is newer, so newest-first cannot explain the order.
    await post('ten', { ageHours: 5, stats: { likes: 10 } })
    await post('two', { ageHours: 1, stats: { likes: 2 } })

    expect(await rank([{ signal: 'likes', weight: 1 }])).toEqual(['ten', 'two'])
  })

  it('ranks by views in a views-only feed', async () => {
    await post('few', { ageHours: 1, stats: { views: 3 } })
    await post('many', { ageHours: 5, stats: { views: 30 } })

    expect(await rank([{ signal: 'views', weight: 1 }])).toEqual(['many', 'few'])
  })

  it('puts the newer of two equally liked and watched posts first when recency counts', async () => {
    const same = { views: 20, completion: 0.5, likes: 4, viewers: 20, viewerLikes: 4 }
    await post('older', { ageHours: 48, stats: same })
    await post('newer', { ageHours: 2, stats: same })

    expect(
      await rank([
        { signal: 'likes', weight: 0.4 },
        { signal: 'views', weight: 0.3 },
        { signal: 'recency', weight: 0.3, halfLifeHours: 24 },
      ]),
    ).toEqual(['newer', 'older'])
  })

  it('lets the recency weight outrank a small lead in likes', async () => {
    await post('older', { ageHours: 72, stats: { likes: 10 } })
    await post('newer', { ageHours: 0, stats: { likes: 9 } })

    // likes alone: 1.0 vs 0.9.
    expect(await rank([{ signal: 'likes', weight: 1 }])).toEqual(['older', 'newer'])
    // Half recency (halving every 24 h): older 0.5 + 0.0625, newer 0.45 + 0.5.
    expect(
      await rank([
        { signal: 'likes', weight: 0.5 },
        { signal: 'recency', weight: 0.5, halfLifeHours: 24 },
      ]),
    ).toEqual(['newer', 'older'])
  })

  it('counts missing like and view totals as zero, and puts newer posts first on equal scores', async () => {
    // No stats row at all, a stats row of zeros, and a liked and viewed post.
    await post('nostats-old', { ageHours: 4 })
    await post('zeros', { ageHours: 3, stats: { views: 0, likes: 0 } })
    await post('nostats-new', { ageHours: 2 })
    await post('engaged', { ageHours: 10, stats: { views: 5, likes: 1 } })

    const weights: SignalWeight[] = [
      { signal: 'likes', weight: 0.5 },
      { signal: 'views', weight: 0.5 },
    ]
    expect(await rank(weights)).toEqual(['engaged', 'nostats-new', 'zeros', 'nostats-old'])
  })

  it('is newest first when no post has likes or views at all', async () => {
    await post('b', { ageHours: 2 })
    await post('a', { ageHours: 1 })
    await post('c', { ageHours: 3, stats: {} })

    expect(await rank([{ signal: 'likes', weight: 1 }])).toEqual(['a', 'b', 'c'])
    expect(await rank([{ signal: 'views', weight: 1 }])).toEqual(['a', 'b', 'c'])
  })

  it('scores a post with no stats or no views at the site mean completion', async () => {
    // Site mean is (40 * 0.9 + 40 * 0.3) / 80 = 0.6.
    await post('high', { ageHours: 3, stats: { views: 40, completion: 0.9 } })
    await post('none', { ageHours: 2 })
    await post('zero', { ageHours: 1, stats: { views: 0, completion: null } })
    await post('low', { ageHours: 0, stats: { views: 40, completion: 0.3 } })

    expect(await rank([{ signal: 'completion', weight: 1 }])).toEqual([
      'high',
      'zero',
      'none',
      'low',
    ])
  })

  it('falls back to newest first when nothing has views', async () => {
    await post('older', { ageHours: 2 })
    await post('newer', { ageHours: 1, stats: { likes: 5 } })

    expect(
      await rank([
        { signal: 'completion', weight: 0.5 },
        { signal: 'likeRatio', weight: 0.5 },
      ]),
    ).toEqual(['newer', 'older'])
  })

  it('does not let one view at 100% completion beat many views at 90%', async () => {
    await post('one', { stats: { views: 1, completion: 1 } })
    await post('many', { ageHours: 1, stats: { views: 40, completion: 0.9 } })
    await post('weak', { ageHours: 2, stats: { views: 40, completion: 0.2 } })

    expect(await rank([{ signal: 'completion', weight: 1 }])).toEqual(['many', 'one', 'weak'])
  })

  it('does not let one viewer who liked beat many viewers who mostly liked', async () => {
    await post('one', { stats: { views: 1, viewers: 1, likes: 1, viewerLikes: 1 } })
    await post('many', {
      ageHours: 1,
      stats: { views: 40, viewers: 40, likes: 30, viewerLikes: 30 },
    })
    await post('weak', { ageHours: 2, stats: { views: 40, viewers: 40, likes: 4, viewerLikes: 4 } })

    expect(await rank([{ signal: 'likeRatio', weight: 1 }])).toEqual(['many', 'one', 'weak'])
  })

  it('ignores likes from accounts that did not share a watch', async () => {
    // Fifty likes, but only one from the ten accounts that shared a watch.
    await post('liked', { stats: { views: 10, viewers: 10, likes: 50, viewerLikes: 1 } })
    await post('ratio', {
      ageHours: 1,
      stats: { views: 10, viewers: 10, likes: 5, viewerLikes: 5 },
    })

    expect(await rank([{ signal: 'likeRatio', weight: 1 }])).toEqual(['ratio', 'liked'])
  })

  it('ranks the shipped Trending feed by completion, like ratio, and recency', async () => {
    const trending = loadFeeds().find((feed) => feed.id === 'trending')
    if (trending?.ranking.type !== 'weighted') throw new Error('Trending must be a weighted feed')

    // Scores: loved 0.73 (a day old), fresh 0.64 (site means, new), skipped 0.40 (new).
    await post('loved', {
      ageHours: 24,
      stats: { views: 40, completion: 0.95, viewers: 40, likes: 35, viewerLikes: 35 },
    })
    await post('fresh')
    await post('skipped', { stats: { views: 40, completion: 0.1, viewers: 40 } })

    expect(await rank(trending.ranking.weights)).toEqual(['loved', 'fresh', 'skipped'])
  })
})
