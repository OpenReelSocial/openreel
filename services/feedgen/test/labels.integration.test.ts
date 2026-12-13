import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from '@openreel/db'

import { chronological, following, weighted, type Feed, type LabelPolicy } from '../src/feeds.ts'
import { freshDatabase, hasDb } from './db.ts'

/**
 * Label-aware ranking against a real Postgres (TEST_DATABASE_URL; see
 * ./db.ts): `spam` from the baseline labeler sinks posts in discovery feeds,
 * and safe-only admits just `safe` posts.
 */

const BASELINE = 'did:web:mod.feedgen.test'
const OTHER_LABELER = 'did:plc:otherlabeler222222222222'
const AUTHOR = 'did:plc:feedgenlabels22222222222'
const SPAMMER = 'did:plc:feedgenspammer2222222222'
const VIEWER = 'did:plc:feedgenviewer22222222222'
const HOUR = 3_600_000

const uri = (author: string, name: string) => `at://${author}/social.openreel.video.post/${name}`

describe.skipIf(!hasDb)('label-aware ranking against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_feedgen_labels_test'))
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media, video_post_stats, follow, label cascade`.execute(
      db,
    )
    await db
      .insertInto('actor')
      .values([{ did: AUTHOR }, { did: SPAMMER }, { did: VIEWER }])
      .execute()
  })

  /** A playable post `ageHours` old, with `likes` likes. Returns its URI. */
  async function post(author: string, name: string, ageHours: number, likes = 0) {
    const at = uri(author, name)
    const sortAt = new Date(Date.now() - ageHours * HOUR)
    await db
      .insertInto('video_post')
      .values({
        uri: at,
        cid: `cid-${name}`,
        author_did: author,
        video_cid: `video-${name}`,
        created_at: sortAt,
        sort_at: sortAt,
      })
      .execute()
    await db
      .insertInto('video_media')
      .values({ author_did: author, video_cid: `video-${name}`, status: 'ready' })
      .execute()
    await db.insertInto('video_post_stats').values({ uri: at, like_count: likes }).execute()
    return at
  }

  async function label(
    src: string,
    subject: string,
    val: string,
    extra: { neg?: boolean; exp?: Date; cid?: string } = {},
  ) {
    await db
      .insertInto('label')
      .values({
        src,
        uri: subject,
        val,
        cts: new Date(),
        sig: new Uint8Array([1]),
        neg: extra.neg ?? false,
        exp: extra.exp ?? null,
        ...(extra.cid === undefined ? {} : { cid: extra.cid }),
      })
      .execute()
  }

  /** Every page of a feed, `limit` at a time. */
  async function all(feed: Feed, limit: number, viewer?: string): Promise<string[]> {
    const uris: string[] = []
    let cursor: string | undefined
    for (let i = 0; i < 20; i++) {
      const page = await feed.page(db, limit, cursor, viewer)
      uris.push(...page.feed.map((item) => item.post))
      if (page.cursor === undefined) return uris
      cursor = page.cursor
    }
    throw new Error('feed did not end')
  }

  const policy: LabelPolicy = { baselineLabeler: BASELINE }
  const likes = [{ signal: 'likes' as const, weight: 1 }]

  it('sinks spam (on the post or its author) to the end of chronological and weighted feeds', async () => {
    const fresh = await post(AUTHOR, 'fresh', 1, 1)
    const spammy = await post(AUTHOR, 'spammy', 2, 50)
    const old = await post(AUTHOR, 'old', 3, 2)
    const bySpammer = await post(SPAMMER, 'byspammer', 0, 100)
    const oldest = await post(AUTHOR, 'oldest', 4, 3)
    await label(BASELINE, spammy, 'spam')
    await label(BASELINE, SPAMMER, 'spam')
    // Other labelers' spam labels, and retracted or expired ones, do not count.
    await label(OTHER_LABELER, old, 'spam')
    await label(BASELINE, oldest, 'spam', { neg: true })
    await label(BASELINE, fresh, 'spam', { exp: new Date(Date.now() - HOUR) })

    expect(await all(chronological(policy), 100)).toEqual([fresh, old, oldest, bySpammer, spammy])
    // Paging one at a time crosses from the ordinary posts into the spam.
    expect(await all(chronological(policy), 1)).toEqual([fresh, old, oldest, bySpammer, spammy])
    expect(await all(chronological(policy), 2)).toEqual([fresh, old, oldest, bySpammer, spammy])
    expect(await all(weighted(likes, policy), 2)).toEqual([oldest, old, fresh, bySpammer, spammy])

    // Without a baseline labeler, labels change nothing.
    expect(await all(chronological(), 100)).toEqual([bySpammer, fresh, spammy, old, oldest])
    expect(await all(weighted(likes), 100)).toEqual([bySpammer, spammy, oldest, old, fresh])
  })

  it('leaves Following alone: the viewer chose those accounts', async () => {
    const bySpammer = await post(SPAMMER, 'byspammer', 0)
    const byAuthor = await post(AUTHOR, 'byauthor', 1)
    await label(BASELINE, SPAMMER, 'spam')
    await db
      .insertInto('follow')
      .values(
        [AUTHOR, SPAMMER].map((subject, i) => ({
          uri: `at://${VIEWER}/app.bsky.graph.follow/${i}`,
          cid: 'cid',
          actor_did: VIEWER,
          subject_did: subject,
          created_at: new Date(),
        })),
      )
      .execute()
    expect(await all(following, 100, VIEWER)).toEqual([bySpammer, byAuthor])
  })

  it('safe-only admits just posts the baseline labeler labeled safe', async () => {
    const safe = await post(AUTHOR, 'safe', 1, 1)
    const pinned = await post(AUTHOR, 'pinned', 2, 2)
    await post(AUTHOR, 'unlabeled', 3, 3)
    const otherSafe = await post(AUTHOR, 'othersafe', 4, 4)
    const retracted = await post(AUTHOR, 'retracted', 5, 5)
    const safeSpam = await post(AUTHOR, 'safespam', 6, 6)
    const stale = await post(AUTHOR, 'stale', 7, 7)
    await label(BASELINE, safe, 'safe')
    await label(BASELINE, pinned, 'safe', { cid: 'cid-pinned' })
    await label(BASELINE, stale, 'safe', { cid: 'cid-an-older-version' })
    await label(OTHER_LABELER, otherSafe, 'safe')
    await label(BASELINE, retracted, 'safe', { neg: true })
    await label(BASELINE, safeSpam, 'safe')
    await label(BASELINE, safeSpam, 'spam')
    // An account-level safe label does not vouch for every video.
    await label(BASELINE, AUTHOR, 'safe')

    const safeOnly: LabelPolicy = { baselineLabeler: BASELINE, safeOnly: true }
    expect(await all(chronological(safeOnly), 1)).toEqual([safe, pinned, safeSpam])
    expect(await all(weighted(likes, safeOnly), 100)).toEqual([pinned, safe, safeSpam])

    // Off by default.
    expect(await all(chronological(policy), 100)).toHaveLength(7)
  })
})
