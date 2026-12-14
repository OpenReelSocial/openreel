import { Secp256k1Keypair } from '@atproto/crypto'
import type { Database } from '@openreel/db'
import type { SocialOpenreelFeedGetFeed } from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createApp } from '../src/app.ts'
import type { JetstreamEvent } from '../src/indexer/events.ts'
import { Indexer, VIDEO_POST_COLLECTION } from '../src/indexer/indexer.ts'
import type { LabelerIdentity, LabelerResolver } from '../src/labels/identity.ts'
import { LabelSubscription, storeLabel } from '../src/labels/subscription.ts'
import { freshDatabase, hasDb } from './db.ts'
import { signLabel, TestLabeler } from './labeler.ts'

/** The baseline labeler every client accepts with `;redact`, and an optional one. */
const BASELINE = 'did:web:baseline.labels.test'
const OPTIONAL = 'did:plc:optionalmoderation3333333'
const AUTHOR = 'did:plc:moderationauthor333333333'
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'
/** What the iOS client sends once the baseline labeler is configured. */
const CLIENT_HEADER = `${BASELINE};redact`

const BLOBS = {
  allowed: 'bafkreihvl7yw6zxugnqcm24v3nxy73ab25qdcbkda2xeuszyawmpnt6rcq',
  warned: 'bafkreibmhjbetv3qoacymso33arnzl3zk5mg7tscrt5szkelsr2b5wula4',
  prohibited: 'bafkreihunxjiuvez3dx66c4pxdxb5qofuxsapsjyc5a5k5v2rxvu6wpmh4',
}
type Name = keyof typeof BLOBS
const uri = (name: Name) => `at://${AUTHOR}/${VIDEO_POST_COLLECTION}/${name}`

let time = 1_000
function createPost(name: Name): JetstreamEvent {
  return {
    kind: 'commit',
    did: AUTHOR,
    time_us: time++,
    commit: {
      operation: 'create',
      collection: VIDEO_POST_COLLECTION,
      rkey: name,
      cid: CID,
      record: {
        $type: VIDEO_POST_COLLECTION,
        video: { $type: 'blob', ref: { $link: BLOBS[name] }, mimeType: 'video/mp4', size: 1 },
        durationMs: 5000,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    },
  }
}

let cts = Date.parse('2026-12-01T00:00:00.000Z')
const label = (src: string, subject: string, val: string) => {
  cts += 1_000
  return { ver: 1, src, uri: subject, val, cts: new Date(cts).toISOString() }
}

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/**
 * The AppView half of moderation display (testing plan row 35): what getFeed
 * sends for allowed, warned, and prohibited videos, and how it behaves while
 * a labeler is unreachable. How the client renders these is `ModerationPolicy`
 * in the iOS package. Runs when TEST_DATABASE_URL is set (see ./db.ts).
 */
describe.skipIf(!hasDb)('moderation display against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let indexer: Indexer
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_appview_moderation_display_test'))
    indexer = new Indexer(db, { resolve: (did) => Promise.resolve({ did }) })
    app = createApp({
      db,
      skeleton: {
        getFeedSkeleton: () =>
          Promise.resolve({
            feed: (Object.keys(BLOBS) as Name[]).map((name) => ({ post: uri(name) })),
          }),
        describeFeeds: () => Promise.resolve([]),
      },
      defaultFeedUri: 'at://openreel.social/social.openreel.feed.generator/recent',
      mediaPublicUrl: 'https://media.test',
      labelers: new Set([BASELINE, OPTIONAL]),
    })
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media, video_post_stats, label, sync_cursor, moderation_takedown cascade`.execute(
      db,
    )
    for (const name of Object.keys(BLOBS) as Name[]) await indexer.handle(createPost(name))
    await db.updateTable('video_media').set({ status: 'ready' }).execute()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const put = async (...labels: ReturnType<typeof label>[]) => {
    for (const l of labels) await storeLabel(db, { ...l, neg: false, sig: new Uint8Array([1]) })
  }

  const getFeed = async (accept?: string) => {
    const req = request(app).get('/xrpc/social.openreel.feed.getFeed')
    const res = await (accept === undefined ? req : req.set('atproto-accept-labelers', accept))
    expect(res.status).toBe(200)
    return res.body as SocialOpenreelFeedGetFeed.OutputSchema
  }
  const byUri = (body: SocialOpenreelFeedGetFeed.OutputSchema) =>
    Object.fromEntries(body.feed.map((post) => [post.uri, post]))

  it('sends an allowed video with no labels as an ordinary post', async () => {
    await put(label(BASELINE, uri('warned'), 'nsfw'))
    const allowed = byUri(await getFeed(CLIENT_HEADER))[uri('allowed')]

    expect(allowed).toBeDefined()
    expect(allowed).not.toHaveProperty('labels')
  })

  it('sends a warned video with its warning labels', async () => {
    await put(label(BASELINE, uri('warned'), 'nsfw'), label(BASELINE, uri('warned'), '!warn'))
    const warned = byUri(await getFeed(CLIENT_HEADER))[uri('warned')]

    expect(warned?.labels?.map((l) => [l.src, l.val])).toEqual([
      [BASELINE, 'nsfw'],
      [BASELINE, '!warn'],
    ])
  })

  it('keeps a platform takedown hidden whatever labelers the request accepts', async () => {
    await indexer.takedown(uri('prohibited'), 'test')
    // Even an optional labeler calling it safe does not bring it back.
    await put(label(OPTIONAL, uri('prohibited'), 'safe'))

    for (const accept of [
      undefined,
      CLIENT_HEADER,
      BASELINE,
      OPTIONAL,
      `${OPTIONAL},${BASELINE}`,
    ]) {
      const uris = (await getFeed(accept)).feed.map((post) => post.uri)
      expect(uris, String(accept)).toEqual([uri('allowed'), uri('warned')])
    }
  })

  it("keeps the baseline labeler's !takedown hidden even when an optional labeler allows it", async () => {
    await put(
      label(BASELINE, uri('prohibited'), '!takedown'),
      label(OPTIONAL, uri('prohibited'), 'safe'),
    )

    const body = await getFeed(`${OPTIONAL},${CLIENT_HEADER}`)
    expect(body.feed.map((post) => post.uri)).toEqual([uri('allowed'), uri('warned')])
  })

  it('serves the labels it has, the same on every request, while a labeler is unreachable', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const labeler = await TestLabeler.start()
    const key = await Secp256k1Keypair.create()
    const resolver: LabelerResolver = {
      resolve: (): Promise<LabelerIdentity> =>
        Promise.resolve({ did: BASELINE, endpoint: labeler.url, signingKey: key.did() }),
    }
    const subscription = new LabelSubscription({
      did: BASELINE,
      db,
      resolver,
      minDelayMs: 20,
      maxDelayMs: 50,
    })
    try {
      await subscription.start()
      labeler.emit(1, [
        await signLabel(key, label(BASELINE, uri('warned'), 'nsfw')),
        await signLabel(key, label(BASELINE, uri('prohibited'), '!takedown')),
      ])
      await until(
        async () => (await db.selectFrom('label').select('val').execute()).length === 2,
        'labels stored',
      )
      const before = await getFeed(CLIENT_HEADER)

      // The labeler goes away; the AppView keeps retrying in the background.
      await labeler.close()
      await new Promise((resolve) => setTimeout(resolve, 200))
      const during = [await getFeed(CLIENT_HEADER), await getFeed(CLIENT_HEADER)]

      for (const body of during) expect(body).toEqual(before)
      expect(before.feed.map((post) => post.uri)).toEqual([uri('allowed'), uri('warned')])
      expect(byUri(before)[uri('warned')]?.labels?.map((l) => l.val)).toEqual(['nsfw'])
    } finally {
      await subscription.stop()
      await labeler.close()
    }
  })
})
