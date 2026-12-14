import type { Database } from '@openreel/db'
import { lexicons, type SocialOpenreelFeedGetFeed } from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { UPDATE_SUBJECT_STATUS } from '../src/admin.ts'
import { createApp } from '../src/app.ts'
import type { JetstreamEvent } from '../src/indexer/events.ts'
import {
  COMMENT_COLLECTION,
  Indexer,
  LIKE_COLLECTION,
  VIDEO_POST_COLLECTION,
} from '../src/indexer/indexer.ts'
import { freshDatabase, hasDb } from './db.ts'
import { modServiceFixture, type ModServiceFixture } from './mod-service-auth.ts'

const GET_ACCOUNT_INFOS = 'com.atproto.admin.getAccountInfos'
const GET_RECORD = 'com.atproto.repo.getRecord'
const AUTHOR = 'did:plc:author0000000000000000000'
const VIEWER = 'did:plc:viewer0000000000000000000'
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'
const OTHER_CID = 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
const BLOB = 'bafkreiabaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const PASSWORD = 'correct horse'
const POST = `at://${AUTHOR}/${VIDEO_POST_COLLECTION}/3kposta`
const COMMENT = `at://${VIEWER}/${COMMENT_COLLECTION}/3kc1`

let time = 1_000
const postRecord = {
  $type: VIDEO_POST_COLLECTION,
  video: { $type: 'blob', ref: { $link: BLOB }, mimeType: 'video/mp4', size: 1000 },
  durationMs: 5000,
  caption: 'hello',
  createdAt: '2026-11-01T00:00:00.000Z',
}
const createPost = (): JetstreamEvent => ({
  kind: 'commit',
  did: AUTHOR,
  time_us: time++,
  commit: {
    operation: 'create',
    collection: VIDEO_POST_COLLECTION,
    rkey: '3kposta',
    cid: CID,
    record: postRecord,
  },
})

/**
 * The methods Ozone calls on the AppView (ADR-0009), against a real Postgres
 * and real service-auth tokens: what getAccountInfos and getRecord return,
 * and that a takedown pushed with service auth has the same effects as one
 * from `make takedown`. Runs when TEST_DATABASE_URL is set (see ./db.ts).
 */
describe.skipIf(!hasDb)('moderation service methods against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let indexer: Indexer
  let app: ReturnType<typeof createApp>
  let mod: ModServiceFixture

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_appview_mod_service_test'))
    mod = await modServiceFixture()
    const handles: Record<string, string> = { [AUTHOR]: 'author.test', [VIEWER]: 'not a handle' }
    indexer = new Indexer(db, {
      resolve: (did) => Promise.resolve({ did, ...(handles[did] ? { handle: handles[did] } : {}) }),
    })
    app = createApp({
      db,
      skeleton: {
        getFeedSkeleton: () => Promise.resolve({ feed: [{ post: POST }] }),
        describeFeeds: () => Promise.resolve([]),
      },
      defaultFeedUri: 'at://openreel.social/social.openreel.feed.generator/recent',
      mediaPublicUrl: 'https://media.test',
      takedowns: indexer,
      adminPassword: PASSWORD,
      modService: mod.auth,
    })
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media, video_comment, video_like, video_post_stats, moderation_takedown cascade`.execute(
      db,
    )
    await indexer.handle(createPost())
    await db.updateTable('video_media').set({ status: 'ready' }).execute()
    await indexer.handle({
      kind: 'commit',
      did: VIEWER,
      time_us: time++,
      commit: {
        operation: 'create',
        collection: COMMENT_COLLECTION,
        rkey: '3kc1',
        cid: CID,
        record: {
          $type: COMMENT_COLLECTION,
          subject: { uri: POST, cid: CID },
          text: 'nice',
          createdAt: '2026-11-02T00:00:00.000Z',
        },
      },
    })
    await indexer.handle({
      kind: 'commit',
      did: VIEWER,
      time_us: time++,
      commit: {
        operation: 'create',
        collection: LIKE_COLLECTION,
        rkey: '3kl1',
        cid: CID,
        record: {
          $type: LIKE_COLLECTION,
          subject: { uri: POST, cid: CID },
          createdAt: '2026-11-02T00:00:00.000Z',
        },
      },
    })
  })

  const get = async (method: string, query: Record<string, string | string[]>) =>
    request(app)
      .get(`/xrpc/${method}`)
      .query(query)
      .set('authorization', `Bearer ${await mod.jwt(method)}`)

  const push = async (subject: Record<string, string>, applied: boolean) =>
    request(app)
      .post(`/xrpc/${UPDATE_SUBJECT_STATUS}`)
      .set('authorization', `Bearer ${await mod.jwt(UPDATE_SUBJECT_STATUS)}`)
      .send({ subject, takedown: { applied, ...(applied ? { ref: 'ozone-7' } : {}) } })

  const feed = async () =>
    (
      (await request(app).get('/xrpc/social.openreel.feed.getFeed'))
        .body as SocialOpenreelFeedGetFeed.OutputSchema
    ).feed.map((post) => post.uri)

  const mediaStatus = async () =>
    (await db.selectFrom('video_media').select('status').executeTakeFirst())?.status

  describe('getAccountInfos', () => {
    it('returns the accounts the index knows, in the lexicon’s shape', async () => {
      const res = await get(GET_ACCOUNT_INFOS, {
        dids: [AUTHOR, VIEWER, 'did:plc:unknown000000000000000000'],
      })
      expect(res.status).toBe(200)
      lexicons.assertValidXrpcOutput(GET_ACCOUNT_INFOS, res.body)
      const infos = (res.body as { infos: { did: string; handle: string; indexedAt: string }[] })
        .infos
      expect(
        infos
          .map(({ did, handle }) => ({ did, handle }))
          .sort((a, b) => a.did.localeCompare(b.did)),
      ).toEqual([
        { did: AUTHOR, handle: 'author.test' },
        // A handle that is not one is reported as upstream reports it.
        { did: VIEWER, handle: 'handle.invalid' },
      ])
      expect(Date.parse(infos[0]?.indexedAt ?? '')).not.toBeNaN()
    })

    it('accepts one did or none, and rejects a malformed one', async () => {
      const one = await get(GET_ACCOUNT_INFOS, { dids: AUTHOR })
      expect((one.body as { infos: unknown[] }).infos).toHaveLength(1)
      expect((await get(GET_ACCOUNT_INFOS, { dids: 'nope' })).status).toBe(400)
      const none = await get(GET_ACCOUNT_INFOS, {})
      expect(none.status).toBe(200)
      expect(none.body).toEqual({ infos: [] })
    })
  })

  describe('getRecord', () => {
    it('returns an indexed post and comment as they were indexed', async () => {
      const post = await get(GET_RECORD, {
        repo: AUTHOR,
        collection: VIDEO_POST_COLLECTION,
        rkey: '3kposta',
      })
      expect(post.status).toBe(200)
      lexicons.assertValidXrpcOutput(GET_RECORD, post.body)
      expect(post.body).toEqual({ uri: POST, cid: CID, value: postRecord })

      const comment = await get(GET_RECORD, {
        repo: VIEWER,
        collection: COMMENT_COLLECTION,
        rkey: '3kc1',
        cid: CID,
      })
      expect(comment.status).toBe(200)
      expect(comment.body).toMatchObject({ uri: COMMENT, cid: CID, value: { text: 'nice' } })
    })

    it('resolves a handle as the repo', async () => {
      const res = await get(GET_RECORD, {
        repo: 'author.test',
        collection: VIDEO_POST_COLLECTION,
        rkey: '3kposta',
      })
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ uri: POST })
    })

    it.each([
      ['a record that is not indexed', { rkey: '3kmissing' }],
      ['another version of the record', { cid: OTHER_CID }],
      [
        'a collection stored without its record',
        { collection: LIKE_COLLECTION, rkey: '3kl1', repo: VIEWER },
      ],
      ['an unknown handle', { repo: 'nobody.test' }],
    ])('answers RecordNotFound for %s, so Ozone falls back to the PDS', async (_name, query) => {
      const res = await get(GET_RECORD, {
        repo: AUTHOR,
        collection: VIDEO_POST_COLLECTION,
        rkey: '3kposta',
        ...query,
      })
      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({ error: 'RecordNotFound' })
    })

    it('rejects malformed parameters', async () => {
      const res = await get(GET_RECORD, { repo: AUTHOR, collection: 'not an nsid', rkey: 'x' })
      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({ error: 'InvalidRequest' })
    })
  })

  describe('updateSubjectStatus with service auth', () => {
    it('takes down a post as make takedown does, and getRecord stops returning it', async () => {
      expect((await push({ uri: POST, cid: CID }, true)).status).toBe(200)

      expect(await feed()).toEqual([])
      expect(await mediaStatus()).toBe('removing')
      expect(
        await db.selectFrom('moderation_takedown').select(['subject', 'ref']).execute(),
      ).toEqual([{ subject: POST, ref: 'ozone-7' }])
      const record = await get(GET_RECORD, {
        repo: AUTHOR,
        collection: VIDEO_POST_COLLECTION,
        rkey: '3kposta',
      })
      expect(record.body).toMatchObject({ error: 'RecordNotFound' })

      // A replay does not bring it back.
      await indexer.handle(createPost())
      expect(await feed()).toEqual([])
    })

    it('takes down an account and its content', async () => {
      expect((await push({ did: AUTHOR }, true)).status).toBe(200)
      expect(await feed()).toEqual([])
      expect(await mediaStatus()).toBe('removing')
      expect(await db.selectFrom('video_comment').select('uri').execute()).toEqual([])
    })

    it('reverses a takedown so the record is indexed again', async () => {
      await push({ uri: POST, cid: CID }, true)
      expect((await push({ uri: POST, cid: CID }, false)).status).toBe(200)
      expect(await db.selectFrom('moderation_takedown').select('subject').execute()).toEqual([])

      await indexer.handle(createPost())
      expect(await db.selectFrom('video_post').select('uri').execute()).toEqual([{ uri: POST }])
      // Its renditions were removed, so it is transcoded again before it plays.
      expect(await mediaStatus()).toBe('pending')
    })

    it('leaves the index untouched when the token is refused', async () => {
      const res = await request(app)
        .post(`/xrpc/${UPDATE_SUBJECT_STATUS}`)
        .set('authorization', `Bearer ${await mod.jwt(GET_RECORD)}`)
        .send({ subject: { did: AUTHOR }, takedown: { applied: true } })
      expect(res.status).toBe(401)
      expect(await feed()).toEqual([POST])
      expect(await db.selectFrom('moderation_takedown').select('subject').execute()).toEqual([])
    })

    it('and Basic auth keeps working beside it', async () => {
      const res = await request(app)
        .post(`/xrpc/${UPDATE_SUBJECT_STATUS}`)
        .auth('admin', PASSWORD)
        .send({ subject: { uri: POST, cid: CID }, takedown: { applied: true, ref: 'cli' } })
      expect(res.status).toBe(200)
      expect(await feed()).toEqual([])
    })
  })
})
