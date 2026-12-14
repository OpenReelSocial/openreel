import type { Database } from '@openreel/db'
import type { AtprotoIdentity } from '@openreel/service-core'
import { sql, type Kysely } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { JetstreamEvent } from '../src/indexer/events.ts'
import {
  Indexer,
  LIKE_COLLECTION,
  VIDEO_POST_COLLECTION,
  WATCH_EVENT_COLLECTION,
} from '../src/indexer/indexer.ts'
import { freshDatabase, hasDb } from './db.ts'

const ALICE = 'did:plc:indexalice000000000000000'
const BOB = 'did:plc:indexbob00000000000000000'
const CAROL = 'did:plc:indexcarol000000000000000'
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'
const CID2 = 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
const BLOB = 'bafkreihvl7yw6zxugnqcm24v3nxy73ab25qdcbkda2xeuszyawmpnt6rcq'
const BLOB2 = 'bafkreibmhjbetv3qoacymso33arnzl3zk5mg7tscrt5szkelsr2b5wula4'
const PAST = '2026-11-02T00:00:00.000Z'

const postUri = (did: string, rkey: string) => `at://${did}/${VIDEO_POST_COLLECTION}/${rkey}`
const P1 = postUri(ALICE, '3kp1')
const P2 = postUri(ALICE, '3kp2')

let time = 1_000
function commit(
  did: string,
  collection: string,
  rkey: string,
  record?: Record<string, unknown>,
  { operation, cid = CID }: { operation?: 'create' | 'update' | 'delete'; cid?: string } = {},
): JetstreamEvent {
  return {
    kind: 'commit',
    did,
    time_us: time++,
    commit: {
      operation: operation ?? (record === undefined ? 'delete' : 'create'),
      collection,
      rkey,
      ...(record === undefined ? {} : { record: { $type: collection, ...record }, cid }),
    },
  }
}

const postRecord = (extra: Record<string, unknown> = {}) => ({
  video: { $type: 'blob', ref: { $link: BLOB }, mimeType: 'video/mp4', size: 1000 },
  durationMs: 10_000,
  createdAt: PAST,
  ...extra,
})
const writePost = (rkey: string, extra: Record<string, unknown> = {}, opts = {}) =>
  commit(ALICE, VIDEO_POST_COLLECTION, rkey, postRecord(extra), opts)
const writeLike = (did: string, rkey: string, subject = P1) =>
  commit(did, LIKE_COLLECTION, rkey, { subject: { uri: subject, cid: CID }, createdAt: PAST })
const writeWatch = (did: string, rkey: string, watchDurationMs: number, subject = P1) =>
  commit(did, WATCH_EVENT_COLLECTION, rkey, {
    subject: { uri: subject, cid: CID },
    watchDurationMs,
    videoDurationMs: 10_000,
    createdAt: PAST,
  })

// watch_event.completion_rate is a real (float4), so averages compare approximately.
const approx = (n: number): number => expect.closeTo(n, 6) as number

/** Without one field, for records missing it. */
function without(record: Record<string, unknown>, field: string): Record<string, unknown> {
  const copy = { ...record }
  delete copy[field]
  return copy
}

/**
 * Resolves handles from a table; DIDs it does not know fail, like a PLC outage.
 * A DID mapped to `null` resolves to a document that names no handle.
 */
class TableResolver {
  readonly handles = new Map<string, string | null>()
  resolve(did: string): Promise<AtprotoIdentity> {
    const handle = this.handles.get(did)
    if (handle === undefined) return Promise.reject(new Error('plc unreachable'))
    return Promise.resolve(handle === null ? { did } : { did, handle })
  }
}

/**
 * The indexer's writes for posts, accounts, likes, and watches against a real
 * Postgres. Runs when TEST_DATABASE_URL is set (see ./db.ts).
 */
describe.skipIf(!hasDb)('indexer against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let resolver: TableResolver
  let indexer: Indexer

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_appview_indexer_test'))
  })

  afterAll(() => drop())
  afterEach(() => {
    vi.restoreAllMocks()
  })

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media, watch_event, video_like, video_post_stats, sync_cursor cascade`.execute(
      db,
    )
    resolver = new TableResolver()
    resolver.handles.set(ALICE, 'alice.test')
    resolver.handles.set(BOB, 'bob.test')
    resolver.handles.set(CAROL, 'carol.test')
    indexer = new Indexer(db, resolver)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  const posts = () =>
    db
      .selectFrom('video_post')
      .select([
        'uri',
        'author_did',
        'cid',
        'caption',
        'duration_ms',
        'video_cid',
        'created_at',
        'sort_at',
      ])
      .orderBy('uri')
      .execute()
  const actors = () => db.selectFrom('actor').select(['did', 'handle']).orderBy('did').execute()
  const media = () =>
    db
      .selectFrom('video_media')
      .select(['author_did', 'video_cid', 'status'])
      .orderBy('video_cid')
      .execute()
  const stats = (uri = P1) =>
    db
      .selectFrom('video_post_stats')
      .select(['view_count', 'avg_completion_rate', 'like_count'])
      .where('uri', '=', uri)
      .executeTakeFirst()
  /** Every table the indexer writes, for comparing whole states. */
  const snapshot = async () => ({
    actors: await actors(),
    posts: await db.selectFrom('video_post').selectAll().orderBy('uri').execute(),
    media: await db
      .selectFrom('video_media')
      .select(['author_did', 'video_cid', 'status', 'attempts'])
      .execute(),
    likes: await db.selectFrom('video_like').selectAll().orderBy('uri').execute(),
    watches: await db.selectFrom('watch_event').selectAll().orderBy('uri').execute(),
    stats: await db
      .selectFrom('video_post_stats')
      .select(['uri', 'view_count', 'avg_completion_rate', 'like_count', 'viewer_count'])
      .orderBy('uri')
      .execute(),
  })

  describe('posts (row 12)', () => {
    it('saves a new post with its author and queues its video for processing', async () => {
      await indexer.handle(writePost('3kp1', { caption: 'first' }))

      expect(await actors()).toEqual([{ did: ALICE, handle: 'alice.test' }])
      expect(await posts()).toEqual([
        {
          uri: P1,
          author_did: ALICE,
          cid: CID,
          caption: 'first',
          duration_ms: 10_000,
          video_cid: BLOB,
          created_at: new Date(PAST),
          sort_at: new Date(PAST),
        },
      ])
      expect(await media()).toEqual([{ author_did: ALICE, video_cid: BLOB, status: 'pending' }])
    })

    it('updates the caption on an edit without moving the post in the feed', async () => {
      await indexer.handle(writePost('3kp1', { caption: 'first' }))
      // The edit even claims a later date; the feed position stays.
      await indexer.handle(
        writePost(
          '3kp1',
          { caption: 'edited', createdAt: '2026-11-05T00:00:00.000Z' },
          { operation: 'update', cid: CID2 },
        ),
      )

      expect(await posts()).toMatchObject([
        { uri: P1, cid: CID2, caption: 'edited', sort_at: new Date(PAST) },
      ])
    })

    it('removes a deleted post and queues its renditions for removal', async () => {
      await indexer.handle(writePost('3kp1'))
      await indexer.handle(commit(ALICE, VIDEO_POST_COLLECTION, '3kp1'))

      expect(await posts()).toEqual([])
      expect(await stats()).toBeUndefined()
      expect(await media()).toEqual([{ author_did: ALICE, video_cid: BLOB, status: 'removing' }])
    })

    it('adds nothing for a record missing its video reference or content identifier', async () => {
      await indexer.handle(
        commit(ALICE, VIDEO_POST_COLLECTION, '3kp1', without(postRecord(), 'video')),
      )
      const noCid = writePost('3kp2')
      if (noCid.kind === 'commit') delete noCid.commit.cid
      await indexer.handle(noCid)

      expect(await snapshot()).toEqual({
        actors: [],
        posts: [],
        media: [],
        likes: [],
        watches: [],
        stats: [],
      })
    })

    it('ignores records from collections it does not index', async () => {
      await indexer.handle(
        commit(ALICE, 'app.bsky.feed.post', '3kbsky', { text: 'hi', createdAt: PAST }),
      )
      expect((await snapshot()).actors).toEqual([])
      expect((await snapshot()).posts).toEqual([])
    })
  })

  describe('replays and future dates (row 13)', () => {
    it('leaves records and counts unchanged when the same events arrive twice', async () => {
      const events = [
        writePost('3kp1', { caption: 'once' }),
        writeLike(BOB, '3kl1'),
        writeWatch(BOB, '3kw1', 5000),
        writeWatch(CAROL, '3kw2', 10_000),
      ]
      for (const event of events) await indexer.handle(event)
      const before = await snapshot()
      for (const event of events) await indexer.handle(event)

      const after = await snapshot()
      // `indexed_at` is set on insert only, so even it survives the replay.
      expect(after).toEqual(before)
      expect(after.stats).toEqual([
        {
          uri: P1,
          view_count: 2,
          avg_completion_rate: approx(0.75),
          like_count: 1,
          viewer_count: 2,
        },
      ])
    })

    it('keeps one processing job for a video reused in another post', async () => {
      await indexer.handle(writePost('3kp1'))
      await indexer.handle(writePost('3kp2'))
      await indexer.handle(
        writePost('3kp3', { video: { ...postRecord().video, ref: { $link: BLOB2 } } }),
      )

      expect(await media()).toEqual([
        { author_did: ALICE, video_cid: BLOB2, status: 'pending' },
        { author_did: ALICE, video_cid: BLOB, status: 'pending' },
      ])

      // Deleting one of the two posts keeps the shared renditions.
      await db.updateTable('video_media').set({ status: 'ready' }).execute()
      await indexer.handle(commit(ALICE, VIDEO_POST_COLLECTION, '3kp1'))
      expect(await media()).toContainEqual({ author_did: ALICE, video_cid: BLOB, status: 'ready' })
    })

    it("sorts by the post's date when it is past, and by the time received when it is future", async () => {
      const before = new Date()
      await indexer.handle(writePost('3kp1'))
      await indexer.handle(writePost('3kp2', { createdAt: '2099-01-01T00:00:00.000Z' }))
      const after = new Date()

      const [past, future] = await posts()
      expect(past?.sort_at).toEqual(new Date(PAST))
      expect(future?.created_at).toEqual(new Date('2099-01-01T00:00:00.000Z'))
      expect(future?.sort_at.getTime()).toBeGreaterThanOrEqual(before.getTime())
      expect(future?.sort_at.getTime()).toBeLessThanOrEqual(after.getTime())
    })
  })

  describe('accounts (row 14)', () => {
    it("updates an account's handle when its identity changes", async () => {
      await indexer.handle(writePost('3kp1'))
      await indexer.handle({
        kind: 'identity',
        did: ALICE,
        time_us: time++,
        identity: { did: ALICE, handle: 'alice.example.com' },
      })
      expect(await actors()).toEqual([{ did: ALICE, handle: 'alice.example.com' }])

      // Without a handle in the event, the DID document is the source.
      resolver.handles.set(ALICE, 'alice.resolved.test')
      await indexer.handle({
        kind: 'identity',
        did: ALICE,
        time_us: time++,
        identity: { did: ALICE },
      })
      expect(await actors()).toEqual([{ did: ALICE, handle: 'alice.resolved.test' }])
    })

    it('leaves the handle blank and still saves posts when the lookup fails', async () => {
      resolver.handles.delete(ALICE)
      await indexer.handle(writePost('3kp1'))

      expect(await actors()).toEqual([{ did: ALICE, handle: null }])
      expect(await posts()).toMatchObject([{ uri: P1 }])

      // A later identity event fills it in.
      await indexer.handle({
        kind: 'identity',
        did: ALICE,
        time_us: time++,
        identity: { did: ALICE, handle: 'alice.test' },
      })
      expect(await actors()).toEqual([{ did: ALICE, handle: 'alice.test' }])
    })

    it('keeps the known handle when an identity event without one cannot be resolved', async () => {
      resolver.handles.set(ALICE, 'alice.test')
      await indexer.handle(writePost('3kp1'))
      expect(await actors()).toEqual([{ did: ALICE, handle: 'alice.test' }])

      resolver.handles.delete(ALICE)
      await indexer.handle({
        kind: 'identity',
        did: ALICE,
        time_us: time++,
        identity: { did: ALICE },
      })
      expect(await actors()).toEqual([{ did: ALICE, handle: 'alice.test' }])

      // An unresolvable identity event for an unseen DID still records the actor.
      resolver.handles.delete(BOB)
      await indexer.handle({ kind: 'identity', did: BOB, time_us: time++, identity: { did: BOB } })
      expect(await actors()).toEqual([
        { did: ALICE, handle: 'alice.test' },
        { did: BOB, handle: null },
      ])
    })

    it('clears the handle when the DID document resolves without one', async () => {
      resolver.handles.set(ALICE, 'alice.test')
      await indexer.handle(writePost('3kp1'))

      resolver.handles.set(ALICE, null)
      await indexer.handle({
        kind: 'identity',
        did: ALICE,
        time_us: time++,
        identity: { did: ALICE },
      })
      expect(await actors()).toEqual([{ did: ALICE, handle: null }])
    })

    describe('removal', () => {
      beforeEach(async () => {
        // Alice and Bob each post; Bob and Carol like and watch Alice's post,
        // and Alice likes Bob's.
        await indexer.handle(writePost('3kp1'))
        await indexer.handle(
          commit(
            BOB,
            VIDEO_POST_COLLECTION,
            '3kbp',
            postRecord({ video: { ...postRecord().video, ref: { $link: BLOB2 } } }),
          ),
        )
        await indexer.handle(writeLike(BOB, '3kl1'))
        await indexer.handle(writeWatch(BOB, '3kw1', 2000))
        await indexer.handle(writeLike(CAROL, '3kl2'))
        await indexer.handle(writeWatch(CAROL, '3kw2', 6000))
        await indexer.handle(writeLike(ALICE, '3kl3', postUri(BOB, '3kbp')))
      })

      const account = (did: string, active: boolean, status?: string): JetstreamEvent => ({
        kind: 'account',
        did,
        time_us: time++,
        account: { did, active, ...(status === undefined ? {} : { status }) },
      })

      for (const status of ['deleted', 'takendown']) {
        it(`removes a ${status} account's posts, likes, and watches and recounts`, async () => {
          expect(await stats()).toMatchObject({ view_count: 2, like_count: 2 })
          await indexer.handle(account(BOB, false, status))

          const after = await snapshot()
          expect(after.posts.map((p) => p.uri)).toEqual([P1])
          expect(after.likes.map((l) => l.actor_did).sort()).toEqual([ALICE, CAROL].sort())
          expect(after.watches.map((w) => w.actor_did)).toEqual([CAROL])
          expect(await stats()).toEqual({
            view_count: 1,
            avg_completion_rate: approx(0.6),
            like_count: 1,
          })
          expect(after.media).toContainEqual({
            author_did: BOB,
            video_cid: BLOB2,
            status: 'removing',
            attempts: 0,
          })
        })
      }

      it("forgets a deleted account's handle but keeps a taken-down one's", async () => {
        await indexer.handle(account(BOB, false, 'deleted'))
        await indexer.handle(account(CAROL, false, 'takendown'))

        expect(await actors()).toEqual([
          { did: ALICE, handle: 'alice.test' },
          { did: CAROL, handle: 'carol.test' },
        ])
      })

      for (const status of ['deleted', 'takendown']) {
        it(`queues every rendition of a ${status} account, also ones no post uses`, async () => {
          // An upload whose post was edited to another video: no post uses it.
          await db
            .insertInto('video_media')
            .values([
              { author_did: BOB, video_cid: BLOB, status: 'ready' },
              { author_did: ALICE, video_cid: BLOB2, status: 'ready' },
            ])
            .execute()

          await indexer.handle(account(BOB, false, status))

          const rows = await media()
          expect(rows.filter((m) => m.author_did === BOB).map((m) => m.status)).toEqual([
            'removing',
            'removing',
          ])
          // Other accounts' renditions of the same blobs stay.
          expect(rows.filter((m) => m.author_did === ALICE)).toEqual([
            { author_did: ALICE, video_cid: BLOB2, status: 'ready' },
            { author_did: ALICE, video_cid: BLOB, status: 'pending' },
          ])
        })
      }

      it('keeps everything for active, deactivated, and status-less accounts', async () => {
        const before = await snapshot()
        await indexer.handle(account(BOB, true))
        await indexer.handle(account(BOB, false, 'deactivated'))
        await indexer.handle(account(BOB, false, 'suspended'))
        await indexer.handle(account(BOB, false))
        // An active account is kept even if a stale status says otherwise.
        await indexer.handle(account(BOB, true, 'deleted'))

        expect(await snapshot()).toEqual(before)
      })
    })
  })

  describe('likes (row 15)', () => {
    beforeEach(async () => {
      await indexer.handle(writePost('3kp1'))
    })

    it('counts one like per account, and recounts when likes are deleted', async () => {
      await indexer.handle(writeLike(BOB, '3kl1'))
      expect(await stats()).toMatchObject({ like_count: 1 })

      // A second like record from the same account.
      await indexer.handle(writeLike(BOB, '3kl2'))
      expect(await stats()).toMatchObject({ like_count: 1 })

      await indexer.handle(writeLike(CAROL, '3kl3'))
      expect(await stats()).toMatchObject({ like_count: 2 })

      await indexer.handle(commit(CAROL, LIKE_COLLECTION, '3kl3'))
      expect(await stats()).toMatchObject({ like_count: 1 })
      await indexer.handle(commit(BOB, LIKE_COLLECTION, '3kl1'))
      expect(await stats()).toMatchObject({ like_count: 1 })
      await indexer.handle(commit(BOB, LIKE_COLLECTION, '3kl2'))
      expect(await stats()).toMatchObject({ like_count: 0 })
    })

    it('changes nothing when an unknown like is deleted', async () => {
      await indexer.handle(writeLike(BOB, '3kl1'))
      const before = await snapshot()
      await indexer.handle(commit(BOB, LIKE_COLLECTION, '3knever'))
      await indexer.handle(commit(CAROL, LIKE_COLLECTION, '3kl1'))

      expect(await snapshot()).toEqual(before)
    })

    it('counts a like that arrived before its post once the post arrives', async () => {
      await indexer.handle(writeLike(BOB, '3kl1', P2))
      await indexer.handle(writeLike(CAROL, '3kl2', P2))
      expect(await stats(P2)).toBeUndefined()

      await indexer.handle(writePost('3kp2'))
      expect(await stats(P2)).toMatchObject({ like_count: 2 })
    })
  })

  describe('watches (row 16)', () => {
    beforeEach(async () => {
      await indexer.handle(writePost('3kp1'))
      await indexer.handle(writePost('3kp2'))
    })

    it('counts views and averages the share watched', async () => {
      await indexer.handle(writeWatch(BOB, '3kw1', 2000))
      await indexer.handle(writeWatch(CAROL, '3kw2', 6000))
      await indexer.handle(writeWatch(CAROL, '3kw3', 25_000)) // capped at 100%
      expect(await stats()).toEqual({
        view_count: 3,
        avg_completion_rate: approx(0.6),
        like_count: 0,
      })
    })

    it('recalculates both when a watch is deleted', async () => {
      await indexer.handle(writeWatch(BOB, '3kw1', 2000))
      await indexer.handle(writeWatch(CAROL, '3kw2', 6000))
      await indexer.handle(commit(BOB, WATCH_EVENT_COLLECTION, '3kw1'))

      expect(await stats()).toMatchObject({
        view_count: 1,
        avg_completion_rate: approx(0.6),
      })
    })

    it("updates both posts' totals when a watch is changed to another post", async () => {
      await indexer.handle(writeWatch(BOB, '3kw1', 2000))
      await indexer.handle(writeWatch(CAROL, '3kw2', 6000))
      const moved = writeWatch(BOB, '3kw1', 8000, P2)
      if (moved.kind === 'commit') moved.commit.operation = 'update'
      await indexer.handle(moved)

      expect(await stats(P1)).toMatchObject({
        view_count: 1,
        avg_completion_rate: approx(0.6),
      })
      expect(await stats(P2)).toMatchObject({
        view_count: 1,
        avg_completion_rate: approx(0.8),
      })
    })

    it('has no views and no average once every watch is removed', async () => {
      await indexer.handle(writeWatch(BOB, '3kw1', 2000))
      await indexer.handle(writeWatch(CAROL, '3kw2', 6000, P2))
      await indexer.handle(commit(BOB, WATCH_EVENT_COLLECTION, '3kw1'))
      await indexer.handle(commit(CAROL, WATCH_EVENT_COLLECTION, '3kw2'))

      // No watches leaves no average (NULL), which readers take as 0.
      for (const uri of [P1, P2]) {
        expect(await stats(uri)).toEqual({
          view_count: 0,
          avg_completion_rate: null,
          like_count: 0,
        })
      }
    })
  })
})
