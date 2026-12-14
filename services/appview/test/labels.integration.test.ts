import { Secp256k1Keypair, type Keypair } from '@atproto/crypto'
import type { Database } from '@openreel/db'
import type { SocialOpenreelFeedGetFeed, SocialOpenreelVideoGetComments } from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'
import type { JetstreamEvent } from '../src/indexer/events.ts'
import { COMMENT_COLLECTION, Indexer, VIDEO_POST_COLLECTION } from '../src/indexer/indexer.ts'
import type { LabelerIdentity, LabelerResolver } from '../src/labels/identity.ts'
import { LabelSubscription, labelCursorName, storeLabel } from '../src/labels/subscription.ts'
import { freshDatabase, hasDb } from './db.ts'
import { frame, signLabel, TestLabeler, type UnsignedLabel } from './labeler.ts'

const LABELER = 'did:web:mod.labels.test'
const OPTIONAL = 'did:plc:optionallabeler222222222'
const UNCONFIGURED = 'did:plc:unconfiguredlabeler22222'
const AUTHOR = 'did:plc:labelsauthor222222222222'
const VIEWER = 'did:plc:labelsviewer222222222222'
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'
const OTHER_CID = 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'

const postUri = (rkey: string) => `at://${AUTHOR}/${VIDEO_POST_COLLECTION}/${rkey}`
const POSTS = { a: postUri('3kla'), b: postUri('3klb'), c: postUri('3klc') }
const COMMENTS = {
  x: `at://${VIEWER}/${COMMENT_COLLECTION}/3kcx`,
  y: `at://${VIEWER}/${COMMENT_COLLECTION}/3kcy`,
}

const BLOBS: Record<string, string> = {
  '3kla': 'bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  '3klb': 'bafkreibaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  '3klc': 'bafkreicaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
}

let time = 1_000
function createPost(rkey: string): JetstreamEvent {
  return {
    kind: 'commit',
    did: AUTHOR,
    time_us: time++,
    commit: {
      operation: 'create',
      collection: VIDEO_POST_COLLECTION,
      rkey,
      cid: CID,
      record: {
        $type: VIDEO_POST_COLLECTION,
        video: { $type: 'blob', ref: { $link: BLOBS[rkey] }, mimeType: 'video/mp4', size: 1 },
        durationMs: 5000,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    },
  }
}

function createComment(rkey: string, subject: string): JetstreamEvent {
  return {
    kind: 'commit',
    did: VIEWER,
    time_us: time++,
    commit: {
      operation: 'create',
      collection: COMMENT_COLLECTION,
      rkey,
      cid: CID,
      record: {
        $type: COMMENT_COLLECTION,
        subject: { uri: subject, cid: CID },
        text: 'hi',
        createdAt: '2026-12-02T00:00:00.000Z',
      },
    },
  }
}

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

let cts = Date.parse('2026-12-01T00:00:00.000Z')
/** A label from `src`, with a strictly increasing `cts` unless one is given. */
function label(src: string, uri: string, val: string, extra: Partial<UnsignedLabel> = {}) {
  cts += 1_000
  return { ver: 1, src, uri, val, cts: new Date(cts).toISOString(), ...extra }
}

/** Resolves labelers from a fixed table, counting lookups. */
class StaticResolver implements LabelerResolver {
  readonly identities = new Map<string, LabelerIdentity>()
  lookups = 0

  resolve(did: string): Promise<LabelerIdentity> {
    this.lookups++
    const identity = this.identities.get(did)
    return identity === undefined
      ? Promise.reject(new Error(`unknown ${did}`))
      : Promise.resolve(identity)
  }
}

describe.skipIf(!hasDb)('labels against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let indexer: Indexer

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_appview_labels_test'))
    indexer = new Indexer(db, { resolve: (did) => Promise.resolve({ did }) })
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media, video_comment, video_post_stats, label, sync_cursor cascade`.execute(
      db,
    )
  })

  describe('ingestion from a labeler stream', () => {
    let labeler: TestLabeler
    let key: Keypair
    let resolver: StaticResolver
    let subscription: LabelSubscription | undefined

    beforeEach(async () => {
      labeler = await TestLabeler.start()
      key = await Secp256k1Keypair.create()
      resolver = new StaticResolver()
      resolver.identities.set(LABELER, {
        did: LABELER,
        endpoint: labeler.url,
        signingKey: key.did(),
      })
    })

    afterEach(async () => {
      await subscription?.stop()
      subscription = undefined
      await labeler.close()
    })

    const subscribe = async (options: { keyRefreshMs?: number } = {}) => {
      subscription = new LabelSubscription({
        did: LABELER,
        db,
        resolver,
        minDelayMs: 20,
        maxDelayMs: 50,
        ...options,
      })
      await subscription.start()
      return subscription
    }

    const stored = () =>
      db
        .selectFrom('label')
        .select(['src', 'uri', 'cid', 'val', 'neg', 'exp'])
        .orderBy('val')
        .execute()

    it('stores verified labels and the cursor, and drops unsigned, forged, and foreign ones', async () => {
      const impostor = await Secp256k1Keypair.create()
      labeler.emit(1, [
        await signLabel(key, label(LABELER, POSTS.a, 'spam')),
        // Unsigned.
        label(LABELER, POSTS.a, 'unsigned'),
        // Signed by a key that is not the labeler's.
        await signLabel(impostor, label(LABELER, POSTS.a, 'forged')),
        // Signed by the labeler but claiming to be someone else's label.
        await signLabel(key, label(UNCONFIGURED, POSTS.a, 'foreign')),
      ])
      labeler.emit(2, [
        await signLabel(key, label(LABELER, AUTHOR, 'nsfw', { exp: '2099-01-01T00:00:00.000Z' })),
      ])
      const sub = await subscribe()
      await until(() => sub.cursor === 2, 'seq 2')

      expect(await stored()).toEqual([
        {
          src: LABELER,
          uri: AUTHOR,
          cid: '',
          val: 'nsfw',
          neg: false,
          exp: new Date('2099-01-01T00:00:00.000Z'),
        },
        { src: LABELER, uri: POSTS.a, cid: '', val: 'spam', neg: false, exp: null },
      ])
      const cursor = await db
        .selectFrom('sync_cursor')
        .select('cursor')
        .where('name', '=', labelCursorName(LABELER))
        .executeTakeFirst()
      expect(cursor?.cursor).toBe(2)
      expect(labeler.cursors).toEqual([0])
    })

    it('applies negations by cts, so a late older label cannot undo one', async () => {
      const first = label(LABELER, POSTS.a, 'spam')
      const negation = label(LABELER, POSTS.a, 'spam', { neg: true })
      labeler.emit(1, [await signLabel(key, first)])
      labeler.emit(2, [await signLabel(key, negation)])
      // A replay of the original, now older than the negation.
      labeler.emit(3, [await signLabel(key, first)])
      const sub = await subscribe()
      await until(() => sub.cursor === 3, 'seq 3')
      expect(await stored()).toEqual([
        { src: LABELER, uri: POSTS.a, cid: '', val: 'spam', neg: true, exp: null },
      ])

      // Re-applied later, it applies again.
      labeler.emit(4, [await signLabel(key, label(LABELER, POSTS.a, 'spam'))])
      await until(() => sub.cursor === 4, 'seq 4')
      expect((await stored())[0]?.neg).toBe(false)
    })

    it('reconnects after the labeler drops it and resumes from the stored cursor', async () => {
      labeler.emit(1, [await signLabel(key, label(LABELER, POSTS.a, 'spam'))])
      const sub = await subscribe()
      await until(() => sub.cursor === 1, 'seq 1')

      labeler.disconnectAll()
      labeler.emit(2, [await signLabel(key, label(LABELER, POSTS.b, 'spam'))])
      await until(() => sub.cursor === 2, 'seq 2 after reconnecting')
      expect(labeler.cursors).toEqual([0, 1])

      // A new process picks up where the stored cursor says.
      await sub.stop()
      subscription = undefined
      const next = await subscribe()
      await until(() => labeler.cursors.length === 3, 'a third connection')
      expect(labeler.cursors[2]).toBe(2)
      expect(next.cursor).toBe(2)
    })

    it('closes and retries on an error frame or a frame that is not CBOR', async () => {
      const sub = await subscribe()
      await until(() => labeler.connections === 1, 'connection')
      labeler.send(Buffer.from('not cbor'))
      await until(() => labeler.cursors.length === 2, 'reconnect after a bad frame')
      await until(() => labeler.connections === 1, 'connection')
      labeler.send(frame({ op: -1 }, { error: 'FutureCursor' }))
      await until(() => labeler.cursors.length === 3, 'reconnect after an error frame')
      expect(sub.cursor).toBe(0)
    })

    it('re-resolves the key once when signatures stop verifying (key rotation)', async () => {
      const sub = await subscribe({ keyRefreshMs: 0 })
      await until(() => labeler.connections === 1, 'connection')
      const lookupsBefore = resolver.lookups

      const rotated = await Secp256k1Keypair.create()
      resolver.identities.set(LABELER, {
        did: LABELER,
        endpoint: labeler.url,
        signingKey: rotated.did(),
      })
      labeler.emit(1, [await signLabel(rotated, label(LABELER, POSTS.c, 'spam'))])
      await until(() => sub.cursor === 1, 'seq 1')
      expect(resolver.lookups).toBe(lookupsBefore + 1)
      expect((await stored()).map((row) => row.uri)).toEqual([POSTS.c])
    })

    it('retries resolving a labeler it cannot resolve', async () => {
      resolver.identities.delete(LABELER)
      await subscribe()
      await until(() => resolver.lookups >= 2, 'a second lookup')
      resolver.identities.set(LABELER, {
        did: LABELER,
        endpoint: labeler.url,
        signingKey: key.did(),
      })
      await until(() => labeler.connections === 1, 'connection once resolvable')
    })
  })

  describe('labels on views', () => {
    let app: ReturnType<typeof createApp>

    beforeEach(async () => {
      for (const rkey of ['3kla', '3klb', '3klc']) await indexer.handle(createPost(rkey))
      await db.updateTable('video_media').set({ status: 'ready' }).execute()
      await indexer.handle(createComment('3kcx', POSTS.a))
      await indexer.handle(createComment('3kcy', POSTS.a))
      app = createApp({
        db,
        skeleton: {
          getFeedSkeleton: () =>
            Promise.resolve({ feed: Object.values(POSTS).map((post) => ({ post })) }),
          describeFeeds: () => Promise.resolve([]),
        },
        defaultFeedUri: 'at://openreel.social/social.openreel.feed.generator/recent',
        mediaPublicUrl: 'https://media.test',
        labelers: new Set([LABELER, OPTIONAL]),
      })
    })

    /** Stores labels directly; their signatures were checked on the way in. */
    const put = async (...labels: ReturnType<typeof label>[]) => {
      for (const l of labels)
        await storeLabel(db, { ...l, neg: l.neg === true, sig: new Uint8Array([1]) })
    }

    const getFeed = (accept?: string) => {
      const req = request(app).get('/xrpc/social.openreel.feed.getFeed')
      return accept === undefined ? req : req.set('atproto-accept-labelers', accept)
    }
    const feedLabels = (body: SocialOpenreelFeedGetFeed.OutputSchema) =>
      Object.fromEntries(
        body.feed.map((post) => [
          post.uri,
          (post.labels ?? []).map((l) => `${l.src === LABELER ? 'base' : 'opt'}:${l.val}`),
        ]),
      )

    it('attaches labels on the post and its author from accepted labelers only', async () => {
      await put(
        label(LABELER, POSTS.a, 'spam'),
        label(OPTIONAL, POSTS.a, 'misinformation'),
        label(UNCONFIGURED, POSTS.a, 'nsfw'),
        label(LABELER, AUTHOR, 'graphic-violence'),
        // Pinned to another version of the post: does not apply to the one served.
        label(LABELER, POSTS.b, 'nsfw', { cid: OTHER_CID }),
        label(LABELER, POSTS.c, 'safe', { cid: CID }),
      )

      const res = await getFeed(`${LABELER}, ${UNCONFIGURED}`)
      expect(res.status).toBe(200)
      expect(res.headers['atproto-content-labelers']).toBe(LABELER)
      expect(res.headers['vary']).toMatch(/atproto-accept-labelers/i)
      const body = res.body as SocialOpenreelFeedGetFeed.OutputSchema
      expect(feedLabels(body)).toEqual({
        [POSTS.a]: ['base:spam', 'base:graphic-violence'],
        [POSTS.b]: ['base:graphic-violence'],
        [POSTS.c]: ['base:safe', 'base:graphic-violence'],
      })
      const spam = body.feed[0]?.labels?.[0]
      expect(spam).toEqual({ src: LABELER, uri: POSTS.a, val: 'spam', cts: spam?.cts })
      expect(body.feed[2]?.labels?.[0]?.cid).toBe(CID)

      const both = (await getFeed(`${LABELER},${OPTIONAL}`))
        .body as SocialOpenreelFeedGetFeed.OutputSchema
      expect(feedLabels(both)[POSTS.a]).toEqual([
        'base:spam',
        'opt:misinformation',
        'base:graphic-violence',
      ])

      // No header: no labels, and no content-labelers header.
      const none = await getFeed()
      expect(none.headers['atproto-content-labelers']).toBeUndefined()
      expect(
        (none.body as SocialOpenreelFeedGetFeed.OutputSchema).feed.every(
          (p) => p.labels === undefined,
        ),
      ).toBe(true)
    })

    it('leaves out negated and expired labels', async () => {
      await put(
        label(LABELER, POSTS.a, 'spam'),
        label(LABELER, POSTS.a, 'spam', { neg: true }),
        label(LABELER, POSTS.b, 'nsfw', { exp: '2020-01-01T00:00:00.000Z' }),
        label(LABELER, POSTS.c, 'nsfw', { exp: '2099-01-01T00:00:00.000Z' }),
      )
      const body = (await getFeed(LABELER)).body as SocialOpenreelFeedGetFeed.OutputSchema
      expect(feedLabels(body)).toEqual({ [POSTS.a]: [], [POSTS.b]: [], [POSTS.c]: ['base:nsfw'] })
      expect(body.feed[2]?.labels?.[0]?.exp).toBe('2099-01-01T00:00:00.000Z')
    })

    it('omits !hide and !takedown subjects only for redacting labelers', async () => {
      await put(
        label(LABELER, POSTS.a, '!hide'),
        label(OPTIONAL, POSTS.b, '!takedown'),
        label(LABELER, POSTS.c, '!warn'),
      )
      const plain = (await getFeed(`${LABELER},${OPTIONAL}`))
        .body as SocialOpenreelFeedGetFeed.OutputSchema
      expect(feedLabels(plain)).toEqual({
        [POSTS.a]: ['base:!hide'],
        [POSTS.b]: ['opt:!takedown'],
        [POSTS.c]: ['base:!warn'],
      })

      const res = await getFeed(`${LABELER};redact,${OPTIONAL}`)
      expect(res.headers['atproto-content-labelers']).toBe(`${LABELER};redact,${OPTIONAL}`)
      expect((res.body as SocialOpenreelFeedGetFeed.OutputSchema).feed.map((p) => p.uri)).toEqual([
        POSTS.b,
        POSTS.c,
      ])

      // A retracted !hide no longer redacts.
      await put(label(LABELER, POSTS.a, '!hide', { neg: true }))
      expect(
        ((await getFeed(`${LABELER};redact`)).body as SocialOpenreelFeedGetFeed.OutputSchema).feed,
      ).toHaveLength(3)
    })

    it('redacts every post of an account the redacting labeler hides, in getAuthorFeed too', async () => {
      await put(label(LABELER, AUTHOR, '!takedown'))
      const feed = await getFeed(`${LABELER};redact`)
      expect((feed.body as SocialOpenreelFeedGetFeed.OutputSchema).feed).toEqual([])

      const author = (accept?: string) => {
        const req = request(app)
          .get('/xrpc/social.openreel.feed.getAuthorFeed')
          .query({ actor: AUTHOR })
        return accept === undefined ? req : req.set('atproto-accept-labelers', accept)
      }
      const labeled = await author(LABELER)
      expect(labeled.headers['atproto-content-labelers']).toBe(LABELER)
      const posts = (labeled.body as SocialOpenreelFeedGetFeed.OutputSchema).feed
      expect(posts).toHaveLength(3)
      expect(posts.every((p) => p.labels?.[0]?.val === '!takedown')).toBe(true)
      expect(
        ((await author(`${LABELER};redact`)).body as SocialOpenreelFeedGetFeed.OutputSchema).feed,
      ).toEqual([])
    })

    it('labels and redacts comments, and treats a redacted video as not found', async () => {
      const comments = (accept?: string) => {
        const req = request(app)
          .get('/xrpc/social.openreel.video.getComments')
          .query({ uri: POSTS.a })
        return accept === undefined ? req : req.set('atproto-accept-labelers', accept)
      }
      await put(label(LABELER, COMMENTS.x, 'spam'), label(LABELER, COMMENTS.y, '!hide'))

      const labeled = await comments(LABELER)
      expect(labeled.status).toBe(200)
      const body = labeled.body as SocialOpenreelVideoGetComments.OutputSchema
      expect(
        Object.fromEntries(body.comments.map((c) => [c.uri, (c.labels ?? []).map((l) => l.val)])),
      ).toEqual({
        [COMMENTS.x]: ['spam'],
        [COMMENTS.y]: ['!hide'],
      })

      const redacted = (await comments(`${LABELER};redact`))
        .body as SocialOpenreelVideoGetComments.OutputSchema
      expect(redacted.comments.map((c) => c.uri)).toEqual([COMMENTS.x])

      await put(label(LABELER, POSTS.a, '!takedown'))
      expect((await comments(`${LABELER};redact`)).status).toBe(404)
      expect((await comments(LABELER)).status).toBe(200)
    })
  })
})
