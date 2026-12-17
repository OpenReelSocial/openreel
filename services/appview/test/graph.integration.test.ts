import type { Database } from '@openreel/db'
import {
  ids,
  lexicons,
  type SocialOpenreelActorDefs,
  type SocialOpenreelGraphGetRelationships,
} from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'
import type { JetstreamEvent } from '../src/indexer/events.ts'
import { FOLLOW_COLLECTION, Indexer } from '../src/indexer/indexer.ts'
import { freshDatabase, hasDb } from './db.ts'

const ALICE = 'did:plc:alice000000000000000000000'
const BOB = 'did:plc:bob00000000000000000000000'
const CAROL = 'did:plc:carol000000000000000000000'
/** Followed but never indexed: has no actor row. */
const STRANGER = 'did:plc:stranger00000000000000000'
/** Never indexed and never followed: unknown to the AppView. */
const NOBODY = 'did:plc:nobody0000000000000000000'
/** Announced by the relay, but has no posts or follows. */
const DAVE = 'did:plc:dave00000000000000000000'
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'

let time = 1_000
function follow(
  did: string,
  rkey: string,
  subject: unknown,
  operation: 'create' | 'update' = 'create',
): JetstreamEvent {
  return {
    kind: 'commit',
    did,
    time_us: time++,
    commit: {
      operation,
      collection: FOLLOW_COLLECTION,
      rkey,
      cid: CID,
      record: { $type: FOLLOW_COLLECTION, subject, createdAt: '2026-11-02T00:00:00.000Z' },
    },
  }
}

function unfollow(did: string, rkey: string): JetstreamEvent {
  return {
    kind: 'commit',
    did,
    time_us: time++,
    commit: { operation: 'delete', collection: FOLLOW_COLLECTION, rkey },
  }
}

const followUri = (did: string, rkey: string) => `at://${did}/${FOLLOW_COLLECTION}/${rkey}`

/**
 * The follow graph against a real Postgres: indexing `app.bsky.graph.follow`
 * records and reading them back through getProfile and getRelationships.
 * Runs when TEST_DATABASE_URL is set (see ./db.ts).
 */
describe.skipIf(!hasDb)('follow graph against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let indexer: Indexer
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_appview_graph_test'))
    indexer = new Indexer(db, {
      resolve: (did) => Promise.resolve({ did, handle: `${did.slice(8, 13)}.test` }),
    })
    app = createApp({
      db,
      skeleton: {
        getFeedSkeleton: () => Promise.resolve({ feed: [] }),
        describeFeeds: () => Promise.resolve([]),
      },
      defaultFeedUri: 'at://openreel.social/social.openreel.feed.generator/recent',
      mediaPublicUrl: 'https://media.test',
    })
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, follow, moderation_takedown, bluesky_author cascade`.execute(db)
    // Alice follows Bob and Carol; Bob follows Alice; Carol follows Bob twice.
    await indexer.handle(follow(ALICE, '3kab', BOB))
    await indexer.handle(follow(ALICE, '3kac', CAROL))
    await indexer.handle(follow(BOB, '3kba', ALICE))
    await indexer.handle(follow(CAROL, '3kcb1', BOB))
    await indexer.handle(follow(CAROL, '3kcb2', BOB))
  })

  async function profile(actor: string) {
    const res = await request(app).get('/xrpc/social.openreel.actor.getProfile').query({ actor })
    if (res.status === 200) {
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelActorGetProfile, res.body)
    }
    return {
      status: res.status,
      body: res.body as SocialOpenreelActorDefs.ProfileViewDetailed & { error?: string },
    }
  }

  async function relationships(actor: string, others: string[]) {
    const res = await request(app)
      .get('/xrpc/social.openreel.graph.getRelationships')
      .query({ actor, others })
    if (res.status === 200) {
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelGraphGetRelationships, res.body)
    }
    return {
      status: res.status,
      body: res.body as SocialOpenreelGraphGetRelationships.OutputSchema & { error?: string },
    }
  }

  it('counts followers and follows as distinct accounts', async () => {
    expect((await profile(ALICE)).body).toEqual({
      did: ALICE,
      handle: 'alice.test',
      followersCount: 1,
      followsCount: 2,
    })
    // Carol's two follows of Bob count once.
    expect((await profile(BOB)).body).toMatchObject({ followersCount: 2, followsCount: 1 })
    expect((await profile(CAROL)).body).toMatchObject({ followersCount: 1, followsCount: 1 })
  })

  it('accepts a handle, and answers NotFound for an unknown one', async () => {
    expect((await profile('alice.test')).body).toMatchObject({ did: ALICE, followsCount: 2 })
    const unknown = await profile('nobody.test')
    expect(unknown.status).toBe(404)
    expect(unknown.body.error).toBe('NotFound')
  })

  it('counts follows of an account that was never indexed', async () => {
    await indexer.handle(follow(BOB, '3kbs', STRANGER))
    expect((await profile(STRANGER)).body).toEqual({
      did: STRANGER,
      followersCount: 1,
      followsCount: 0,
    })
  })

  it('answers NotFound for a DID it has never seen', async () => {
    const unknown = await profile(NOBODY)
    expect(unknown.status).toBe(404)
    expect(unknown.body.error).toBe('NotFound')
  })

  it('gives zero counts for a known account with no follows', async () => {
    await indexer.handle({
      kind: 'identity',
      did: DAVE,
      time_us: time++,
      identity: { did: DAVE, handle: 'dave.test' },
    })
    expect(await profile(DAVE)).toEqual({
      status: 200,
      body: { did: DAVE, handle: 'dave.test', followersCount: 0, followsCount: 0 },
    })
    // An indexed account stays known after deleting its last follow.
    await indexer.handle(unfollow(BOB, '3kba'))
    expect((await profile(BOB)).body).toMatchObject({ followersCount: 2, followsCount: 0 })
  })

  it('gives a Bluesky author the name and avatar from their Bluesky profile', async () => {
    const AVATAR = 'bafkreia6u5whoe7hjodgs2umy6jcg2zlebfxejpptfpfuhlzxjsznnmyrq'
    await indexer.handle(follow(BOB, '3kbs', STRANGER))
    await db
      .insertInto('bluesky_author')
      .values({ did: STRANGER, display_name: 'Bluesky', avatar_cid: AVATAR })
      .execute()
    const withBluesky = createApp({
      db,
      skeleton: {
        getFeedSkeleton: () => Promise.resolve({ feed: [] }),
        describeFeeds: () => Promise.resolve([]),
      },
      defaultFeedUri: 'at://openreel.social/social.openreel.feed.generator/recent',
      mediaPublicUrl: 'https://media.test',
      bluesky: {
        playlistUrl: 'https://video.bsky.app/watch/{did}/{cid}/playlist.m3u8',
        thumbnailUrl: 'https://video.bsky.app/watch/{did}/{cid}/thumbnail.jpg',
        avatarUrl: 'https://cdn.bsky.app/img/avatar/plain/{did}/{cid}@jpeg',
      },
    })
    const res = await request(withBluesky)
      .get('/xrpc/social.openreel.actor.getProfile')
      .query({ actor: STRANGER })
    lexicons.assertValidXrpcOutput(ids.SocialOpenreelActorGetProfile, res.body)
    expect(res.body).toEqual({
      did: STRANGER,
      displayName: 'Bluesky',
      avatar: `https://cdn.bsky.app/img/avatar/plain/${encodeURIComponent(STRANGER)}/${AVATAR}@jpeg`,
      followersCount: 1,
      followsCount: 0,
    })
    // Without the Bluesky CDN configured there is a name but no avatar.
    expect((await profile(STRANGER)).body).toEqual({
      did: STRANGER,
      displayName: 'Bluesky',
      followersCount: 1,
      followsCount: 0,
    })
  })

  it('forgets a never-indexed account once nothing follows it', async () => {
    await indexer.handle(follow(BOB, '3kbs', STRANGER))
    expect((await profile(STRANGER)).status).toBe(200)
    await indexer.handle(unfollow(BOB, '3kbs'))
    expect((await profile(STRANGER)).status).toBe(404)
  })

  it('drops a follow when its record is deleted, and repoints it on update', async () => {
    await indexer.handle(unfollow(ALICE, '3kac'))
    expect((await profile(ALICE)).body).toMatchObject({ followsCount: 1 })
    expect((await profile(CAROL)).body).toMatchObject({ followersCount: 0 })

    await indexer.handle(follow(ALICE, '3kab', STRANGER, 'update'))
    expect((await profile(BOB)).body).toMatchObject({ followersCount: 1 })
    expect((await profile(STRANGER)).body).toMatchObject({ followersCount: 1 })
  })

  it('skips a follow whose subject is not a DID', async () => {
    await indexer.handle(follow(BOB, '3kbad1', 'carol.test'))
    await indexer.handle(follow(BOB, '3kbad2', { did: CAROL }))
    expect((await profile(BOB)).body).toMatchObject({ followsCount: 1 })
  })

  it('reports follows both ways with the record URIs', async () => {
    const page = await relationships(ALICE, [BOB, CAROL, STRANGER, 'carol.test', 'nobody.test'])
    expect(page.status).toBe(200)
    expect(page.body).toEqual({
      actor: ALICE,
      relationships: [
        {
          $type: 'social.openreel.graph.defs#relationship',
          did: BOB,
          following: followUri(ALICE, '3kab'),
          followedBy: followUri(BOB, '3kba'),
        },
        {
          $type: 'social.openreel.graph.defs#relationship',
          did: CAROL,
          following: followUri(ALICE, '3kac'),
        },
        { $type: 'social.openreel.graph.defs#relationship', did: STRANGER },
        {
          $type: 'social.openreel.graph.defs#relationship',
          did: CAROL,
          following: followUri(ALICE, '3kac'),
        },
        {
          $type: 'social.openreel.graph.defs#notFoundActor',
          actor: 'nobody.test',
          notFound: true,
        },
      ],
    })
  })

  it('gives the oldest of duplicate follows', async () => {
    const page = await relationships(BOB, [CAROL])
    expect(page.body.relationships).toEqual([
      {
        $type: 'social.openreel.graph.defs#relationship',
        did: CAROL,
        followedBy: followUri(CAROL, '3kcb1'),
      },
    ])
  })

  it('takes a single other, and rejects a missing actor or unknown handle', async () => {
    expect((await relationships(ALICE, [BOB])).body.relationships).toHaveLength(1)
    expect((await relationships(ALICE, [])).body.relationships).toEqual([])
    const missing = await request(app).get('/xrpc/social.openreel.graph.getRelationships')
    expect(missing.status).toBe(400)
    expect((await relationships('nobody.test', [BOB])).status).toBe(404)
  })

  it('removes a taken-down account from the graph and hides its profile', async () => {
    await indexer.takedown(ALICE, 'mod-1')
    // Whom Alice followed is gone; Bob's follow of Alice is Bob's record.
    expect((await profile(BOB)).body).toMatchObject({ followersCount: 1, followsCount: 1 })
    expect((await profile(ALICE)).status).toBe(404)
    // While taken down, her new follows are not indexed.
    await indexer.handle(follow(ALICE, '3kab2', BOB))
    expect((await profile(BOB)).body).toMatchObject({ followersCount: 1 })
  })

  it('removes a taken-down follow record', async () => {
    await indexer.takedown(followUri(ALICE, '3kab'), 'mod-2')
    expect((await profile(BOB)).body).toMatchObject({ followersCount: 1 })
    await indexer.handle(follow(ALICE, '3kab', BOB))
    expect((await profile(BOB)).body).toMatchObject({ followersCount: 1 })
  })
})
