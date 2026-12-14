import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from '@openreel/db'

import { readBlueskyPolicy } from '../src/config.ts'
import { chronological, following, weighted, type Feed, type LabelPolicy } from '../src/feeds.ts'
import { personalized } from '../src/personalized.ts'
import { freshDatabase, hasDb } from './db.ts'

/**
 * Bluesky video posts in feeds (ADR-0015) against a real Postgres
 * (TEST_DATABASE_URL; see ./db.ts): they have no renditions of ours yet are
 * playable, Following shows those of followed authors, and discovery feeds
 * leave them out unless `blueskyDiscovery` is on, and then admit only
 * unlabeled ones.
 */

const BASELINE = 'did:web:mod.feedgen.test'
const BLUESKY_LABELER = 'did:plc:ar7c4by46qjdydhdevvrndac'
const CREATOR = 'did:plc:feedgenopenreel3333333333'
const BSKY = 'did:plc:feedgenbluesky33333333333'
const VIEWER = 'did:plc:feedgenviewer33333333333'
const HOUR = 3_600_000

describe('Bluesky discovery policy', () => {
  it('is off by default and applies Bluesky labels', () => {
    expect(readBlueskyPolicy({})).toEqual({
      blueskyDiscovery: false,
      blueskyLabeler: BLUESKY_LABELER,
    })
    expect(
      readBlueskyPolicy({ FEEDGEN_BLUESKY_DISCOVERY: 'on', FEEDGEN_BLUESKY_LABELER: 'off' }),
    ).toEqual({ blueskyDiscovery: true })
    expect(() => readBlueskyPolicy({ FEEDGEN_BLUESKY_DISCOVERY: 'yes' })).toThrow(/"on" or "off"/)
    expect(() => readBlueskyPolicy({ FEEDGEN_BLUESKY_LABELER: 'bsky.app' })).toThrow(/did:plc/)
  })
})

describe.skipIf(!hasDb)('Bluesky video posts in feeds against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  const posts = { openreel: '', bluesky: '', selfLabeled: '', labeled: '' }

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_feedgen_bluesky_test'))
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media, video_post_stats, follow, label cascade`.execute(
      db,
    )
    await db
      .insertInto('actor')
      .values([{ did: CREATOR }, { did: BSKY }, { did: VIEWER }])
      .execute()
    posts['openreel'] = await openreelPost('ours', 1)
    posts['bluesky'] = await blueskyPost('plain', 2)
    posts['selfLabeled'] = await blueskyPost('adult', 3, { labels: ['porn'] })
    posts['labeled'] = await blueskyPost('labeled', 4)
    await db
      .insertInto('label')
      .values({
        src: BLUESKY_LABELER,
        uri: posts['labeled'],
        val: 'graphic-media',
        cts: new Date(),
        sig: new Uint8Array([1]),
      })
      .execute()
    // An OpenReel account follows both creators.
    for (const [i, subject] of [CREATOR, BSKY].entries()) {
      await db
        .insertInto('follow')
        .values({
          uri: `at://${VIEWER}/app.bsky.graph.follow/f${i}`,
          cid: 'c',
          actor_did: VIEWER,
          subject_did: subject,
          created_at: new Date(),
        })
        .execute()
    }
  })

  async function openreelPost(name: string, ageHours: number): Promise<string> {
    const uri = `at://${CREATOR}/social.openreel.video.post/${name}`
    const at = new Date(Date.now() - ageHours * HOUR)
    await db
      .insertInto('video_post')
      .values({
        uri,
        cid: `cid-${name}`,
        author_did: CREATOR,
        video_cid: `video-${name}`,
        created_at: at,
        sort_at: at,
      })
      .execute()
    await db
      .insertInto('video_media')
      .values({ author_did: CREATOR, video_cid: `video-${name}`, status: 'ready' })
      .execute()
    return uri
  }

  async function blueskyPost(
    name: string,
    ageHours: number,
    { labels }: { labels?: string[] } = {},
  ): Promise<string> {
    const uri = `at://${BSKY}/app.bsky.feed.post/${name}`
    const at = new Date(Date.now() - ageHours * HOUR)
    await db
      .insertInto('video_post')
      .values({
        uri,
        cid: `cid-${name}`,
        author_did: BSKY,
        video_cid: `bafkrei${name}`,
        created_at: at,
        sort_at: at,
        source: 'bluesky',
        record: JSON.stringify({
          $type: 'app.bsky.feed.post',
          text: name,
          createdAt: at.toISOString(),
          ...(labels === undefined
            ? {}
            : {
                labels: {
                  $type: 'com.atproto.label.defs#selfLabels',
                  values: labels.map((val) => ({ val })),
                },
              }),
        }),
      })
      .execute()
    return uri
  }

  async function all(feed: Feed, viewer?: string): Promise<string[]> {
    return (await feed.page(db, 50, undefined, viewer)).feed.map((item) => item.post)
  }

  it('shows followed Bluesky authors in Following, labels or not', async () => {
    expect(await all(following, VIEWER)).toEqual([
      posts['openreel'],
      posts['bluesky'],
      posts['selfLabeled'],
      posts['labeled'],
    ])
  })

  it('leaves Bluesky posts out of discovery feeds by default', async () => {
    const policy: LabelPolicy = { blueskyLabeler: BLUESKY_LABELER }
    expect(await all(chronological(policy))).toEqual([posts['openreel']])
    expect(await all(weighted([{ signal: 'likes', weight: 1 }], policy))).toEqual([
      posts['openreel'],
    ])
    expect(await all(personalized('hybrid', policy), VIEWER)).toEqual([posts['openreel']])
  })

  it('admits only unlabeled Bluesky posts when discovery is on', async () => {
    const policy: LabelPolicy = { blueskyDiscovery: true, blueskyLabeler: BLUESKY_LABELER }
    expect(await all(chronological(policy))).toEqual([posts['openreel'], posts['bluesky']])
    // Without a labeler only self-labels count.
    expect(await all(chronological({ blueskyDiscovery: true }))).toEqual([
      posts['openreel'],
      posts['bluesky'],
      posts['labeled'],
    ])
  })

  it('keeps them out of safe-only discovery, since nothing here scans them', async () => {
    await db
      .insertInto('label')
      .values({
        src: BASELINE,
        uri: posts['openreel'],
        val: 'safe',
        cts: new Date(),
        sig: new Uint8Array([1]),
      })
      .execute()
    const policy: LabelPolicy = {
      baselineLabeler: BASELINE,
      safeOnly: true,
      blueskyDiscovery: true,
      blueskyLabeler: BLUESKY_LABELER,
    }
    expect(await all(chronological(policy))).toEqual([posts['openreel']])
  })
})
