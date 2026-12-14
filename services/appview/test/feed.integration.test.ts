import type { Database } from '@openreel/db'
import {
  ids,
  lexicons,
  type SocialOpenreelFeedGetFeed,
  type SocialOpenreelFeedGetFeedSkeleton,
} from '@openreel/lexicons'
import type { AtprotoIdentity } from '@openreel/service-core'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'
import { hydratePosts } from '../src/hydrate.ts'
import type { JetstreamEvent } from '../src/indexer/events.ts'
import { Indexer, VIDEO_POST_COLLECTION } from '../src/indexer/indexer.ts'
import { SkeletonError, type SkeletonSource } from '../src/skeleton.ts'
import { freshDatabase, hasDb } from './db.ts'

const ALICE = 'did:plc:feedalice0000000000000000'
const NOHANDLE = 'did:plc:feednohandle0000000000000'
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'
const MEDIA = 'https://media.test'
const GEN = 'at://openreel.social/social.openreel.feed.generator'
const CHRONOLOGICAL = `${GEN}/recent`
const WEIGHTED = `${GEN}/trending`

/** Distinct valid raw CIDs (sha2-256 of distinct inputs), one blob per post. */
const BLOBS = [
  'bafkreihvl7yw6zxugnqcm24v3nxy73ab25qdcbkda2xeuszyawmpnt6rcq',
  'bafkreibmhjbetv3qoacymso33arnzl3zk5mg7tscrt5szkelsr2b5wula4',
  'bafkreihunxjiuvez3dx66c4pxdxb5qofuxsapsjyc5a5k5v2rxvu6wpmh4',
  'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku',
  'bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  'bafkreibaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  'bafkreicaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
]

const uri = (did: string, rkey: string) => `at://${did}/${VIDEO_POST_COLLECTION}/${rkey}`

let time = 1_000
function writePost(
  did: string,
  rkey: string,
  blob: string,
  { createdAt = '2026-11-01T00:00:00.000Z', ...extra }: Record<string, unknown> = {},
): JetstreamEvent {
  return {
    kind: 'commit',
    did,
    time_us: time++,
    commit: {
      operation: 'create',
      collection: VIDEO_POST_COLLECTION,
      rkey,
      cid: CID,
      record: {
        $type: VIDEO_POST_COLLECTION,
        video: { $type: 'blob', ref: { $link: blob }, mimeType: 'video/mp4', size: 1000 },
        durationMs: 5000,
        createdAt,
        ...extra,
      },
    },
  }
}

/** One entry a fake generator can page over. */
interface Entry {
  uri: string
  sortAt: number
  score: number
}

/**
 * A feed generator double that pages the way ours does: the chronological feed
 * newest first with an `<ms>::<uri>` keyset cursor, the weighted feed by score
 * with an offset cursor, a cursor only after a full page, and 400 for anything
 * else. Records each request so the test can see what the AppView sent.
 */
function pagingGenerator(entries: () => Entry[]) {
  const requests: SocialOpenreelFeedGetFeedSkeleton.QueryParams[] = []
  const source: SkeletonSource = {
    describeFeeds: () => Promise.resolve([]),
    getFeedSkeleton: (params) => {
      requests.push(params)
      const limit = params.limit ?? 50
      let page: Entry[]
      let next: (last: Entry) => string
      if (params.feed === CHRONOLOGICAL) {
        const ordered = [...entries()].sort(
          (a, b) => b.sortAt - a.sortAt || b.uri.localeCompare(a.uri),
        )
        let start = 0
        if (params.cursor !== undefined) {
          const sep = params.cursor.indexOf('::')
          if (sep < 1) {
            return Promise.reject(new SkeletonError(400, 'InvalidRequest', 'malformed cursor'))
          }
          const ms = Number(params.cursor.slice(0, sep))
          const after = params.cursor.slice(sep + 2)
          start = ordered.findIndex(
            (e) => e.sortAt < ms || (e.sortAt === ms && e.uri.localeCompare(after) < 0),
          )
          if (start === -1) start = ordered.length
        }
        page = ordered.slice(start, start + limit)
        next = (last) => `${last.sortAt}::${last.uri}`
      } else if (params.feed === WEIGHTED) {
        const ordered = [...entries()].sort((a, b) => b.score - a.score)
        const offset = params.cursor === undefined ? 0 : Number(params.cursor)
        if (!Number.isInteger(offset)) {
          return Promise.reject(new SkeletonError(400, 'InvalidRequest', 'malformed cursor'))
        }
        page = ordered.slice(offset, offset + limit)
        next = () => String(offset + limit)
      } else {
        return Promise.reject(new SkeletonError(400, 'UnknownFeed', 'no such feed'))
      }
      const last = page.at(-1)
      return Promise.resolve({
        feed: page.map((e) => ({ post: e.uri })),
        ...(page.length === limit && last !== undefined ? { cursor: next(last) } : {}),
      })
    },
  }
  return { source, requests }
}

/**
 * getFeed's assembly of skeletons into playable posts, and paging through
 * them, against a real Postgres. Runs when TEST_DATABASE_URL is set (see
 * ./db.ts).
 */
describe.skipIf(!hasDb)('feed assembly against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let indexer: Indexer

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_appview_feed_test'))
    indexer = new Indexer(db, {
      resolve: (did): Promise<AtprotoIdentity> =>
        did === ALICE
          ? Promise.resolve({ did, handle: 'alice.test' })
          : Promise.reject(new Error('plc unreachable')),
    })
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media, video_post_stats cascade`.execute(db)
  })

  const ready = (blob: string, size: { width: number; height: number } | null = null) =>
    db
      .updateTable('video_media')
      .set({ status: 'ready', ...(size === null ? {} : size) })
      .where('video_cid', '=', blob)
      .execute()

  describe('assembling playable entries (row 21)', () => {
    const A = uri(ALICE, '3ka')
    const B = uri(ALICE, '3kb')
    const C = uri(ALICE, '3kc')
    const D = uri(NOHANDLE, '3kd')

    beforeEach(async () => {
      await indexer.handle(
        writePost(ALICE, '3ka', BLOBS[0]!, { aspectRatio: { width: 4, height: 5 } }),
      )
      await ready(BLOBS[0]!, { width: 1080, height: 1920 })
      // B is never indexed. C is still processing.
      await indexer.handle(writePost(ALICE, '3kc', BLOBS[2]!))
      await indexer.handle(writePost(NOHANDLE, '3kd', BLOBS[3]!))
      await ready(BLOBS[3]!, { width: 1080, height: 1920 })
    })

    it('returns only playable posts, in the requested order', async () => {
      const views = await hydratePosts(db, [C, D, B, A], MEDIA)
      expect(views.map((v) => v.uri)).toEqual([D, A])

      const [, a] = views
      expect(a).toMatchObject({
        uri: A,
        cid: CID,
        author: { did: ALICE, handle: 'alice.test' },
        playlist: `${MEDIA}/${encodeURIComponent(ALICE)}/${BLOBS[0]}/playlist.m3u8`,
        thumbnail: `${MEDIA}/${encodeURIComponent(ALICE)}/${BLOBS[0]}/poster.jpg`,
        record: { $type: VIDEO_POST_COLLECTION, durationMs: 5000 },
      })
      expect(() =>
        lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetFeed, { feed: views }),
      ).not.toThrow()
    })

    it('returns nothing for an empty request', async () => {
      expect(await hydratePosts(db, [], MEDIA)).toEqual([])
    })

    it('gives 0 for missing totals and leaves a missing handle blank', async () => {
      await db.deleteFrom('video_post_stats').execute()
      const [d] = await hydratePosts(db, [D], MEDIA)
      expect(d?.likeCount).toBe(0)
      expect(d?.commentCount).toBe(0)
      expect(d?.author).toEqual({ did: NOHANDLE })
    })

    it("uses the post's stated proportions, else the rendition's, else none", async () => {
      // A states 4:5; D states nothing and its rendition is 1080x1920.
      const views = await hydratePosts(db, [A, D], MEDIA)
      expect(views.map((v) => v.aspectRatio)).toEqual([
        { width: 4, height: 5 },
        { width: 9, height: 16 },
      ])

      // With neither, the view has no proportions at all.
      await db
        .updateTable('video_media')
        .set({ width: null, height: null })
        .where('video_cid', '=', BLOBS[3]!)
        .execute()
      const [d] = await hydratePosts(db, [D], MEDIA)
      expect(d).not.toHaveProperty('aspectRatio')
    })
  })

  describe('getFeed through a generator (rows 19 and 20)', () => {
    let entries: Entry[]
    let generator: ReturnType<typeof pagingGenerator>
    let app: ReturnType<typeof createApp>

    beforeEach(() => {
      entries = []
      generator = pagingGenerator(() => entries)
      app = createApp({
        db,
        skeleton: generator.source,
        defaultFeedUri: CHRONOLOGICAL,
        mediaPublicUrl: MEDIA,
      })
    })

    /** Indexes `n` playable posts, a minute apart, with scores in another order. */
    async function seed(n: number): Promise<string[]> {
      const uris: string[] = []
      for (let i = 0; i < n; i++) {
        const createdAt = new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString()
        await indexer.handle(writePost(ALICE, `3kp${i}`, BLOBS[i]!, { createdAt }))
        await ready(BLOBS[i]!)
        const postUri = uri(ALICE, `3kp${i}`)
        // Scores interleave so the weighted order differs from the chronological one.
        entries.push({ uri: postUri, sortAt: Date.parse(createdAt), score: (i * 3) % 7 })
        uris.push(postUri)
      }
      return uris
    }

    const page = async (feed: string, cursor?: string) => {
      const res = await request(app)
        .get(`/xrpc/${ids.SocialOpenreelFeedGetFeed}`)
        .query({ feed, limit: '3', ...(cursor === undefined ? {} : { cursor }) })
      expect(res.status).toBe(200)
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetFeed, res.body)
      return res.body as SocialOpenreelFeedGetFeed.OutputSchema
    }

    /** Every page of a feed, following cursors until there is none. */
    async function pages(feed: string): Promise<string[][]> {
      const result: string[][] = []
      let cursor: string | undefined
      do {
        const body = await page(feed, cursor)
        expect(body.feed.length).toBeLessThanOrEqual(3)
        if (body.feed.length < 3) expect(body).not.toHaveProperty('cursor')
        result.push(body.feed.map((p) => p.uri))
        cursor = body.cursor
        expect(result.length).toBeLessThan(10)
      } while (cursor !== undefined)
      return result
    }

    it('returns hydrated posts for a known feed', async () => {
      const [first] = await seed(1)
      const body = await page(CHRONOLOGICAL)
      expect(body.feed).toMatchObject([{ uri: first, author: { handle: 'alice.test' } }])
    })

    it('answers 400 for an unknown feed', async () => {
      const res = await request(app)
        .get(`/xrpc/${ids.SocialOpenreelFeedGetFeed}`)
        .query({ feed: `${GEN}/nope` })
      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({ error: 'UnknownFeed' })
    })

    for (const [name, feed] of [
      ['chronological', CHRONOLOGICAL],
      ['weighted', WEIGHTED],
    ] as const) {
      describe(`${name} feed, 3 per page`, () => {
        it('has one empty page, without a cursor, for no posts', async () => {
          expect(await pages(feed)).toEqual([[]])
        })

        it('has one short page, without a cursor, for 2 posts', async () => {
          const uris = await seed(2)
          const result = await pages(feed)
          expect(result).toHaveLength(1)
          expect([...result[0]!].sort()).toEqual([...uris].sort())
        })

        it('has one full page and then an empty one for 3 posts', async () => {
          await seed(3)
          const result = await pages(feed)
          expect(result.map((p) => p.length)).toEqual([3, 0])
        })

        it('pages 7 posts as 3, 3, then 1, without skips or repeats, in feed order', async () => {
          await seed(7)
          const result = await pages(feed)
          expect(result.map((p) => p.length)).toEqual([3, 3, 1])

          const expected = [...entries]
            .sort((a, b) => (feed === CHRONOLOGICAL ? b.sortAt - a.sortAt : b.score - a.score))
            .map((e) => e.uri)
          expect(result.flat()).toEqual(expected)
          expect(new Set(result.flat()).size).toBe(7)

          // The AppView asked for 3 each time and passed each cursor back unchanged.
          expect(generator.requests.map((r) => r.limit)).toEqual([3, 3, 3])
          expect(generator.requests[0]).not.toHaveProperty('cursor')
        })
      })
    }
  })
})
