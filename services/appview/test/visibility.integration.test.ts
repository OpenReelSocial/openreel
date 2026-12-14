import type { Database } from '@openreel/db'
import {
  ids,
  lexicons,
  type SocialOpenreelFeedGetAuthorFeed,
  type SocialOpenreelFeedGetFeed,
} from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'
import type { JetstreamEvent } from '../src/indexer/events.ts'
import { Indexer, VIDEO_POST_COLLECTION } from '../src/indexer/indexer.ts'
import { freshDatabase, hasDb } from './db.ts'

const ALICE = 'did:plc:alice000000000000000000000'
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'
const CID2 = 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
/** Valid raw CIDs, one per uploaded blob. */
const BLOB = {
  public: 'bafkreihvl7yw6zxugnqcm24v3nxy73ab25qdcbkda2xeuszyawmpnt6rcq',
  unlisted: 'bafkreibmhjbetv3qoacymso33arnzl3zk5mg7tscrt5szkelsr2b5wula4',
  future: 'bafkreihunxjiuvez3dx66c4pxdxb5qofuxsapsjyc5a5k5v2rxvu6wpmh4',
}

let time = 1_000
function writePost(
  rkey: keyof typeof BLOB,
  createdAt: string,
  visibility?: string,
  { operation = 'create', cid = CID }: { operation?: 'create' | 'update'; cid?: string } = {},
): JetstreamEvent {
  return {
    kind: 'commit',
    did: ALICE,
    time_us: time++,
    commit: {
      operation,
      collection: VIDEO_POST_COLLECTION,
      rkey,
      cid,
      record: {
        $type: VIDEO_POST_COLLECTION,
        video: { $type: 'blob', ref: { $link: BLOB[rkey] }, mimeType: 'video/mp4', size: 1000 },
        durationMs: 5000,
        createdAt,
        ...(visibility === undefined ? {} : { visibility }),
      },
    },
  }
}

const uri = (rkey: string) => `at://${ALICE}/${VIDEO_POST_COLLECTION}/${rkey}`

/**
 * Post visibility in the AppView against a real Postgres: the indexer keeps
 * the record's `visibility`, the author feed shows every post, and getFeed
 * drops posts that are not public whatever the generator returns. Runs when
 * TEST_DATABASE_URL is set (see ./db.ts).
 */
describe.skipIf(!hasDb)('post visibility against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let indexer: Indexer
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_appview_visibility_test'))
    indexer = new Indexer(db, {
      resolve: (did) => Promise.resolve({ did, handle: 'alice.test' }),
    })
    app = createApp({
      db,
      // A generator that ignores visibility and returns every post.
      skeleton: {
        getFeedSkeleton: () =>
          Promise.resolve({ feed: Object.keys(BLOB).map((rkey) => ({ post: uri(rkey) })) }),
        describeFeeds: () => Promise.resolve([]),
      },
      defaultFeedUri: 'at://openreel.social/social.openreel.feed.generator/recent',
      mediaPublicUrl: 'https://media.test',
    })
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media, video_post_stats cascade`.execute(db)
    await indexer.handle(writePost('public', '2026-11-01T00:00:00Z'))
    await indexer.handle(writePost('unlisted', '2026-11-02T00:00:00Z', 'unlisted'))
    await indexer.handle(writePost('future', '2026-11-03T00:00:00Z', 'followers-only'))
    await db.updateTable('video_media').set({ status: 'ready' }).execute()
  })

  async function visibilities() {
    const rows = await db
      .selectFrom('video_post')
      .select(['uri', 'visibility'])
      .orderBy('uri')
      .execute()
    return Object.fromEntries(rows.map((row) => [row.uri, row.visibility]))
  }

  it('indexes visibility as written, absent as public', async () => {
    expect(await visibilities()).toEqual({
      [uri('future')]: 'followers-only',
      [uri('public')]: 'public',
      [uri('unlisted')]: 'unlisted',
    })
  })

  it('follows an edit in either direction', async () => {
    const edit = { operation: 'update' as const, cid: CID2 }
    await indexer.handle(writePost('public', '2026-11-01T00:00:00Z', 'unlisted', edit))
    await indexer.handle(writePost('unlisted', '2026-11-02T00:00:00Z', undefined, edit))
    expect(await visibilities()).toMatchObject({
      [uri('public')]: 'unlisted',
      [uri('unlisted')]: 'public',
    })
  })

  it('skips an edit whose visibility the Lexicon does not allow', async () => {
    const edit = { operation: 'update' as const, cid: CID2 }
    await indexer.handle(writePost('public', '2026-11-01T00:00:00Z', 'x'.repeat(65), edit))
    expect(await visibilities()).toMatchObject({ [uri('public')]: 'public' })
  })

  it('shows unlisted posts on the author feed', async () => {
    const res = await request(app)
      .get(`/xrpc/${ids.SocialOpenreelFeedGetAuthorFeed}`)
      .query({ actor: ALICE })
    expect(res.status).toBe(200)
    lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetAuthorFeed, res.body)
    const body = res.body as SocialOpenreelFeedGetAuthorFeed.OutputSchema
    expect(body.feed.map((post) => post.uri)).toEqual([
      uri('future'),
      uri('unlisted'),
      uri('public'),
    ])
    // The record, visibility included, is on the view for clients to read.
    expect(body.feed[1]?.record).toMatchObject({ visibility: 'unlisted' })
  })

  it('leaves non-public posts out of getFeed, whatever the generator returns', async () => {
    const res = await request(app).get(`/xrpc/${ids.SocialOpenreelFeedGetFeed}`)
    expect(res.status).toBe(200)
    lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetFeed, res.body)
    const body = res.body as SocialOpenreelFeedGetFeed.OutputSchema
    expect(body.feed.map((post) => post.uri)).toEqual([uri('public')])
  })
})
