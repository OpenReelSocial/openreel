import { Secp256k1Keypair, type Keypair } from '@atproto/crypto'
import type { Database } from '@openreel/db'
import {
  ids,
  lexicons,
  type SocialOpenreelFeedGetAuthorFeed,
  type SocialOpenreelVideoGetModerationStates,
} from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'
import type { JetstreamEvent } from '../src/indexer/events.ts'
import { Indexer, VIDEO_POST_COLLECTION } from '../src/indexer/indexer.ts'
import { ViewerAuth } from '../src/viewer-auth.ts'
import { freshDatabase, hasDb } from './db.ts'

// Valid did:plc identifiers (24 base32 characters), which service auth requires.
const ALICE = 'did:plc:aliceaaaaaaaaaaaaaaaaaaa'
const BOB = 'did:plc:bobbbbbbbbbbbbbbbbbbbbbb'
const APPVIEW = 'did:web:appview.example.com'
const LABELER = 'did:plc:labeler0000000000000000000'
const OTHER_LABELER = 'did:plc:other00000000000000000000'
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'
const OTHER_CID = 'bafyreihf2l3nvw3pnfm7m2bwmn4hzwyjkvmr6vvb7mkd4ntwpbn7syuqfe'
/** One blob per post, so each post's media and screening can differ. */
const BLOBS = [
  'bafkreihvl7yw6zxugnqcm24v3nxy73ab25qdcbkda2xeuszyawmpnt6rcq',
  'bafkreibmhjbetv3qoacymso33arnzl3zk5mg7tscrt5szkelsr2b5wula4',
  'bafkreihunxjiuvez3dx66c4pxdxb5qofuxsapsjyc5a5k5v2rxvu6wpmh4',
  'bafkreicfhhsljceqphbkacx6vyf7yfbzqqhpen42d64bzc5conq22r3nnm',
  'bafkreid5zfxxo3eeepsxuj4fjcnd7hcd7nxhk2dw22wzvhfmjksoolwbsm',
  'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy',
  'bafkreiaqkxwfzibbwrvtp7d5z7ha2wzbnwq5ozmz6ydwrmlzaemsdcl3ku',
  'bafkreifw7plhl6mofk6sfvhnfh64qmkq73oeqwl6sloru6rehaoujituke',
]

let time = 1_000
function createPost(did: string, rkey: string, blob: string): JetstreamEvent {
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
        createdAt: `2026-11-0${rkey.slice(-1)}T00:00:00Z`,
      },
    },
  }
}

const uri = (did: string, rkey: string) => `at://${did}/${VIDEO_POST_COLLECTION}/${rkey}`
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** A service-auth JWT as a PDS's getServiceAuth issues it. */
async function serviceJwt(keypair: Keypair, claims: Record<string, unknown> = {}): Promise<string> {
  const payload = {
    iss: ALICE,
    aud: APPVIEW,
    lxm: ids.SocialOpenreelFeedGetAuthorFeed,
    exp: Math.floor(Date.now() / 1000) + 60,
    iat: Math.floor(Date.now() / 1000),
    jti: 'abc',
    ...claims,
  }
  const signing = `${b64({ typ: 'JWT', alg: keypair.jwtAlg })}.${b64(payload)}`
  const sig = await keypair.sign(Buffer.from(signing, 'utf8'))
  return `${signing}.${Buffer.from(sig).toString('base64url')}`
}

/**
 * Screening states (`moderationState`) shown to authors only, through
 * getAuthorFeed and getModerationStates, against a real Postgres. Runs when
 * TEST_DATABASE_URL is set (see ./db.ts).
 */
describe.skipIf(!hasDb)('moderation states against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let indexer: Indexer
  let app: ReturnType<typeof createApp>
  let keys: Record<string, Keypair>

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_appview_moderation_state_test'))
    indexer = new Indexer(db, {
      resolve: (did) => Promise.resolve({ did, handle: `${did.slice(8, 13)}.test` }),
    })
    keys = { [ALICE]: await Secp256k1Keypair.create(), [BOB]: await Secp256k1Keypair.create() }
    app = createApp({
      db,
      skeleton: {
        getFeedSkeleton: () => Promise.resolve({ feed: [] }),
        describeFeeds: () => Promise.resolve([]),
      },
      defaultFeedUri: 'at://openreel.social/social.openreel.feed.generator/recent',
      mediaPublicUrl: 'https://media.test',
      labelers: new Set([LABELER, OTHER_LABELER]),
      viewerAuth: new ViewerAuth({
        audience: APPVIEW,
        keys: {
          signingKey: (did) => {
            const key = keys[did]
            return key === undefined
              ? Promise.reject(new Error(`unknown ${did}`))
              : Promise.resolve(key.did())
          },
        },
      }),
      baselineLabeler: LABELER,
    })
  })

  afterAll(() => drop())

  async function label(subject: string, val: string, extra: Record<string, unknown> = {}) {
    await db
      .insertInto('label')
      .values({
        src: LABELER,
        uri: subject,
        val,
        cts: new Date(),
        sig: new Uint8Array([1]),
        ...extra,
      })
      .execute()
  }

  async function screening(rkey: string, value: 'safe' | 'review' | 'block' | 'failed') {
    const index = Number(rkey.slice(-1)) - 1
    await db
      .updateTable('video_media')
      .set({ screening: value, screened_at: new Date() })
      .where('video_cid', '=', BLOBS[index] ?? '')
      .execute()
  }

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media, video_post_stats, label, moderation_takedown cascade`.execute(
      db,
    )
    // Alice's posts 3k1-3k7 each have their own blob; all ready but 3k7.
    for (let i = 1; i <= 7; i++) await indexer.handle(createPost(ALICE, `3k${i}`, BLOBS[i - 1]!))
    await indexer.handle(createPost(BOB, '3k8', BLOBS[7]!))
    await db.updateTable('video_media').set({ status: 'ready' }).execute()
    await db
      .updateTable('video_media')
      .set({ status: 'processing' })
      .where('video_cid', '=', BLOBS[6]!)
      .execute()
  })

  async function authorFeed(actor: string, token?: string) {
    let req = request(app).get('/xrpc/social.openreel.feed.getAuthorFeed').query({ actor })
    if (token !== undefined) req = req.set('authorization', `Bearer ${token}`)
    const res = await req
    if (res.status === 200) {
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetAuthorFeed, res.body)
    }
    const body = res.body as SocialOpenreelFeedGetAuthorFeed.OutputSchema & { error?: string }
    const states = (): Record<string, string | undefined> =>
      Object.fromEntries(
        body.feed.map((post): [string, string | undefined] => [
          post.uri.split('/').pop() ?? '',
          post.moderationState,
        ]),
      )
    return { res, body, states }
  }

  async function getStates(uris: string[], token?: string) {
    let req = request(app).get('/xrpc/social.openreel.video.getModerationStates').query({ uris })
    if (token !== undefined) req = req.set('authorization', `Bearer ${token}`)
    const res = await req
    if (res.status === 200) {
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelVideoGetModerationStates, res.body)
    }
    return {
      status: res.status,
      headers: res.headers,
      body: res.body as SocialOpenreelVideoGetModerationStates.OutputSchema & { error?: string },
    }
  }

  it("derives each of the author's posts' state from labels, media, and the classifier", async () => {
    await label(uri(ALICE, '3k1'), 'safe') // approved
    await screening('3k2', 'review') // review
    await screening('3k3', 'failed') // failed
    await label(uri(ALICE, '3k4'), 'nsfw') // labeled, after review
    await screening('3k4', 'review')
    await screening('3k5', 'safe') // safe asked for, label not here yet: pending
    await screening('3k6', 'block') // blocked in Ozone, not here yet

    const page = await authorFeed(ALICE, await serviceJwt(keys[ALICE]!))
    expect(page.res.status).toBe(200)
    expect(page.states()).toEqual({
      '3k1': 'approved',
      '3k2': 'review',
      '3k3': 'failed',
      '3k4': 'labeled',
      '3k5': 'pending',
      '3k6': 'blocked',
    })
    expect(page.res.headers['cache-control']).toBe('private, no-store')
    expect(page.res.headers['vary']).toMatch(/authorization/i)
  })

  it('never shows states to anyone but the author', async () => {
    await screening('3k2', 'review')
    const anonymous = await authorFeed(ALICE)
    expect(anonymous.res.status).toBe(200)
    expect(anonymous.body.feed).toHaveLength(6)
    expect(anonymous.body.feed.every((post) => post.moderationState === undefined)).toBe(true)
    expect(anonymous.res.headers['cache-control']).toBeUndefined()

    const bob = await authorFeed(ALICE, await serviceJwt(keys[BOB]!, { iss: BOB }))
    expect(bob.res.status).toBe(200)
    expect(bob.body.feed.every((post) => post.moderationState === undefined)).toBe(true)

    // Bob's own feed carries his states, and only his.
    const own = await authorFeed(BOB, await serviceJwt(keys[BOB]!, { iss: BOB }))
    expect(own.states()).toEqual({ '3k8': 'pending' })
  })

  it('refuses a token that does not verify, as feed generators do', async () => {
    const forged = await serviceJwt(keys[BOB]!) // claims Alice, signed by Bob's key
    expect((await authorFeed(ALICE, forged)).res.status).toBe(401)
    const wrongAudience = await serviceJwt(keys[ALICE]!, { aud: 'did:web:elsewhere.example' })
    expect((await authorFeed(ALICE, wrongAudience)).res.status).toBe(401)
    const wrongMethod = await serviceJwt(keys[ALICE]!, {
      lxm: ids.SocialOpenreelVideoGetModerationStates,
    })
    expect((await authorFeed(ALICE, wrongMethod)).res.status).toBe(401)
  })

  it('ignores labels from labelers other than the baseline one, and CIDs other than the served one', async () => {
    await db
      .insertInto('label')
      .values({
        src: OTHER_LABELER,
        uri: uri(ALICE, '3k1'),
        val: 'safe',
        cts: new Date(),
        sig: new Uint8Array([1]),
      })
      .execute()
    await label(uri(ALICE, '3k2'), 'safe', { cid: OTHER_CID })
    await label(uri(ALICE, '3k3'), 'safe', { neg: true })
    await label(uri(ALICE, '3k4'), 'safe', { exp: new Date(Date.now() - 1000) })
    await label(uri(ALICE, '3k5'), 'safe', { cid: CID })
    const page = await authorFeed(ALICE, await serviceJwt(keys[ALICE]!))
    expect(page.states()).toMatchObject({
      '3k1': 'pending',
      '3k2': 'pending',
      '3k3': 'pending',
      '3k4': 'pending',
      '3k5': 'approved',
    })
  })

  it('reports blocked for takedowns and baseline !hide, even once the post is gone', async () => {
    await label(uri(ALICE, '3k1'), '!hide')
    await indexer.takedown(uri(ALICE, '3k2'), 'test')
    const token = await serviceJwt(keys[ALICE]!, {
      lxm: ids.SocialOpenreelVideoGetModerationStates,
    })
    const res = await getStates([uri(ALICE, '3k1'), uri(ALICE, '3k2'), uri(ALICE, '3k7')], token)
    expect(res.status).toBe(200)
    expect(res.body.states).toEqual([
      { uri: uri(ALICE, '3k1'), state: 'blocked' },
      { uri: uri(ALICE, '3k2'), state: 'blocked' },
      { uri: uri(ALICE, '3k7'), state: 'pending' },
    ])
    expect(res.headers['cache-control']).toBe('private, no-store')

    await indexer.takedown(ALICE, 'test')
    const account = await getStates([uri(ALICE, '3k3')], token)
    expect(account.body.states).toEqual([{ uri: uri(ALICE, '3k3'), state: 'blocked' }])
  })

  it("leaves out other accounts' posts and posts it has never seen", async () => {
    await db
      .updateTable('video_media')
      .set({ status: 'failed' })
      .where('video_cid', '=', BLOBS[6]!)
      .execute()
    const token = await serviceJwt(keys[ALICE]!, {
      lxm: ids.SocialOpenreelVideoGetModerationStates,
    })
    const res = await getStates(
      [uri(BOB, '3k8'), uri(ALICE, '3k7'), uri(ALICE, '3kunknown'), uri(ALICE, '3k7')],
      token,
    )
    expect(res.status).toBe(200)
    expect(res.body.states).toEqual([{ uri: uri(ALICE, '3k7'), state: 'failed' }])
  })

  it('requires service auth for getModerationStates', async () => {
    const res = await getStates([uri(ALICE, '3k1')])
    expect(res.status).toBe(401)
    expect(res.body.error).toBe('AuthenticationRequired')
    const forAuthorFeed = await serviceJwt(keys[ALICE]!)
    expect((await getStates([uri(ALICE, '3k1')], forAuthorFeed)).status).toBe(401)
  })

  it('offers neither without a baseline labeler', async () => {
    const plain = createApp({
      db,
      skeleton: {
        getFeedSkeleton: () => Promise.resolve({ feed: [] }),
        describeFeeds: () => Promise.resolve([]),
      },
      defaultFeedUri: 'at://openreel.social/social.openreel.feed.generator/recent',
      mediaPublicUrl: 'https://media.test',
    })
    const states = await request(plain)
      .get('/xrpc/social.openreel.video.getModerationStates')
      .query({ uris: [uri(ALICE, '3k1')] })
    expect(states.status).toBe(501)
    // Without screening configured, a token is ignored rather than refused.
    const feed = await request(plain)
      .get('/xrpc/social.openreel.feed.getAuthorFeed')
      .query({ actor: ALICE })
      .set('authorization', 'Bearer not-a-jwt')
    expect(feed.status).toBe(200)
    const body = feed.body as SocialOpenreelFeedGetAuthorFeed.OutputSchema
    expect(body.feed.every((post) => post.moderationState === undefined)).toBe(true)
  })
})
