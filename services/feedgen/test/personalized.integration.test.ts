import type { Database } from '@openreel/db'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { ViewerRequiredError, weighted, type Feed, type LabelPolicy } from '../src/feeds.ts'
import { COLD_START_WEIGHTS, personalized } from '../src/personalized.ts'
import { freshDatabase, hasDb } from './db.ts'

// did:plc identifiers are 24 base32 characters.
const did = (name: string) => `did:plc:${name.padEnd(24, '3')}`
const VIEWER = did('pviewer')
const CAT_A = did('pcata')
const CAT_B = did('pcatb')
const DOG = did('pdog')
const DOG2 = did('pdogtwo')
const OTHER = did('pother')
const NEWBIE = did('pnewbie')
const U1 = did('puone')
const U2 = did('putwo')
const U3 = did('puthree')
const BASELINE = 'did:web:mod.feedgen.test'
const HOUR = 3_600_000

const uri = (author: string, name: string) => `at://${author}/social.openreel.video.post/${name}`

/**
 * Tier-2 personalized ranking (ADR-0014) against a real Postgres with seeded
 * likes and watch events. Runs when TEST_DATABASE_URL is set (see ./db.ts).
 */
describe.skipIf(!hasDb)('personalized feeds against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_feedgen_personalized_test'))
  })

  afterAll(() => drop())

  async function post(author: string, name: string, ageHours: number, tags: unknown, views = 0) {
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
        record: JSON.stringify({ $type: 'social.openreel.video.post', tags }),
      })
      .execute()
    await db
      .insertInto('video_media')
      .values({ author_did: author, video_cid: `video-${name}`, status: 'ready' })
      .execute()
    if (views > 0) {
      await db.insertInto('video_post_stats').values({ uri: at, view_count: views }).execute()
    }
    return at
  }

  let rkey = 0
  async function like(actor: string, subject: string) {
    await db
      .insertInto('video_like')
      .values({
        uri: `at://${actor}/social.openreel.engagement.like/${rkey++}`,
        cid: 'cid',
        actor_did: actor,
        subject_uri: subject,
        created_at: new Date(),
      })
      .execute()
  }

  async function watch(actor: string, subject: string, completion: number) {
    await db
      .insertInto('watch_event')
      .values({
        uri: `at://${actor}/social.openreel.engagement.watchEvent/${rkey++}`,
        cid: 'cid',
        actor_did: actor,
        subject_uri: subject,
        completion_rate: completion,
        created_at: new Date(),
      })
      .execute()
  }

  let liked1: string, fin1: string, partial: string, own: string
  let catdog: string, cat2: string, cat3: string, plain1: string
  let cfpick: string, cfweak: string, newbie: string, cook2: string

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media, video_post_stats, video_like, watch_event, label cascade`.execute(
      db,
    )
    await db
      .insertInto('actor')
      .values([VIEWER, CAT_A, CAT_B, DOG, DOG2, OTHER, NEWBIE, U1, U2, U3].map((d) => ({ did: d })))
      .execute()

    // The viewer's history: liked a cat video, finished a dog video, and
    // gave up on a cooking video at 30%.
    liked1 = await post(CAT_A, 'liked1', 3, ['cats', 'funny'])
    fin1 = await post(DOG, 'fin1', 4, ['dogs'])
    partial = await post(DOG2, 'partial', 6, ['cooking'])
    own = await post(VIEWER, 'own', 0, ['cats'])
    await like(VIEWER, liked1)
    await watch(VIEWER, fin1, 1)
    await watch(VIEWER, partial, 0.3)

    catdog = await post(OTHER, 'catdog', 50, ['cats', 'dogs'])
    cat2 = await post(CAT_B, 'cat2', 5, ['Cats'])
    cat3 = await post(CAT_A, 'cat3', 30, [])
    plain1 = await post(OTHER, 'plain1', 1, ['travel'], 50)
    cfpick = await post(OTHER, 'cfpick', 20, ['travel'])
    cfweak = await post(OTHER, 'cfweak', 10, ['travel'], 50)
    newbie = await post(NEWBIE, 'newbie', 2, ['music'])
    cook2 = await post(DOG2, 'cook2', 40, ['cooking'])

    // Two other accounts liked the viewer's cat video and cfpick; one liked
    // it and cfweak, which is enough to recommend on but scores lower.
    for (const u of [U1, U2, U3]) await like(u, liked1)
    await like(U1, cfpick)
    await watch(U2, cfpick, 0.9)
    await like(U3, cfweak)
  })

  /** Every page of a feed, `limit` at a time. */
  async function all(feed: Feed, limit: number, viewer = VIEWER): Promise<string[]> {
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

  it('content-based: tag and creator matches first, then the rest newest first', async () => {
    // catdog matches two tags; cat2 one (tags compare case-insensitively);
    // cat3 is by the creator of a liked video. A partial watch is not an
    // interest, so cook2's tag does not match.
    expect(await all(personalized('contentBased'), 100)).toEqual([
      catdog,
      cat2,
      cat3,
      plain1,
      newbie,
      cfweak,
      cfpick,
      cook2,
    ])
  })

  it('leaves out what the viewer liked, watched at all, or posted', async () => {
    for (const method of ['contentBased', 'collaborative', 'hybrid'] as const) {
      const uris = await all(personalized(method), 100)
      for (const seen of [liked1, fin1, partial, own]) expect(uris).not.toContain(seen)
    }
  })

  it('collaborative: posts any co-engaged account liked or finished, more co-engagers first', async () => {
    // cfpick has two co-engagers, cfweak one (enough under ADR-0014); then
    // every unmatched post, newest first.
    expect(await all(personalized('collaborative'), 100)).toEqual([
      cfpick,
      cfweak,
      plain1,
      newbie,
      cat2,
      cat3,
      cook2,
      catdog,
    ])
  })

  it('hybrid: blends both and gives every fifth slot to little-seen new creators', async () => {
    // Score = 0.8 × (0.5 content + 0.5 cf) + 0.2 × recency. Main: cfpick
    // (0.565), catdog (0.524), cfweak (0.465: one co-engager, cf 0.71 of
    // cfpick's), cat2 (0.391), cat3 (0.350), then plain1, which is unmatched
    // and has 50 views so cannot explore. Exploration: newbie and cook2 (DOG2
    // only got a partial watch), newest first, at slots 5 and 10.
    const expected = [cfpick, catdog, cfweak, cat2, newbie, cat3, plain1, cook2]
    expect(await all(personalized('hybrid'), 100)).toEqual(expected)
    expect(await all(personalized('hybrid'), 3)).toEqual(expected)
  })

  it('pages by offset', async () => {
    const first = await personalized('contentBased').page(db, 2, undefined, VIEWER)
    expect(first.feed.map((item) => item.post)).toEqual([catdog, cat2])
    expect(first.cursor).toBe('2')
    expect(await all(personalized('contentBased'), 3)).toHaveLength(8)
  })

  it('uses likes alone when the viewer shares no watch history', async () => {
    await db.deleteFrom('watch_event').where('actor_did', '=', VIEWER).execute()
    const uris = await all(personalized('contentBased'), 100)
    // Only cats now: catdog and cat2 by tag, cat3 by creator; the dog video
    // is no longer an interest, or seen.
    expect(uris.slice(0, 3)).toEqual([cat2, cat3, catdog])
    expect(uris).toContain(fin1)
  })

  it('serves Trending to a viewer with no likes or finished watches yet', async () => {
    await db.deleteFrom('video_like').where('actor_did', '=', VIEWER).execute()
    await db.deleteFrom('watch_event').where('actor_did', '=', VIEWER).execute()
    const trending = await all(weighted(COLD_START_WEIGHTS), 100)
    for (const method of ['contentBased', 'collaborative', 'hybrid'] as const) {
      expect(await all(personalized(method), 100)).toEqual(trending)
    }
  })

  it('ignores likes and finished watches older than 90 days', async () => {
    await db
      .updateTable('video_like')
      .set({ created_at: new Date(Date.now() - 91 * 24 * HOUR) })
      .where('actor_did', '=', VIEWER)
      .execute()
    await db
      .updateTable('watch_event')
      .set({ created_at: new Date(Date.now() - 91 * 24 * HOUR) })
      .where('actor_did', '=', VIEWER)
      .execute()
    const trending = await all(weighted(COLD_START_WEIGHTS), 100)
    expect(await all(personalized('contentBased'), 100)).toEqual(trending)
  })

  it('needs the viewer', async () => {
    await expect(personalized('hybrid').page(db, 10, undefined)).rejects.toThrow(
      ViewerRequiredError,
    )
  })

  it('applies the label policy', async () => {
    await db
      .insertInto('label')
      .values({
        src: BASELINE,
        uri: cfpick,
        val: 'spam',
        cts: new Date(),
        sig: new Uint8Array([1]),
      })
      .execute()
    const policy: LabelPolicy = { baselineLabeler: BASELINE }
    const uris = await all(personalized('collaborative', policy), 100)
    expect(uris.at(-1)).toBe(cfpick)
    const hybrid = await all(personalized('hybrid', policy), 100)
    expect(hybrid.at(-1)).toBe(cfpick)
  })
})
