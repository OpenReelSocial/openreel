import { Secp256k1Keypair, type Keypair } from '@atproto/crypto'
import type { Database, VideoMediaStatus } from '@openreel/db'
import { ids, lexicons } from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'
import { loadFeeds } from '../src/config.ts'
import { freshDatabase, hasDb } from './db.ts'
import { SERVICE, serviceJwt } from './service-jwt.ts'

// did:plc identifiers are 24 base32 characters.
const did = (name: string) => `did:plc:${name.padEnd(24, '4')}`
const HOUR = 3_600_000
const feedUri = (id: string) => `at://openreel.social/social.openreel.feed.generator/${id}`
const PERSONALIZED = ['for-you', 'interests', 'similar']

/**
 * Personalized, collaborative, and social discovery feeds over HTTP against
 * a real Postgres, with seeded accounts whose histories and follows are
 * known, so the expected order can be worked out by hand. Each request is
 * made as a viewer with a service-auth token, as the app sends it. Runs when
 * TEST_DATABASE_URL is set (see ./db.ts).
 */
describe.skipIf(!hasDb)('recommendation feeds with known accounts against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let keypair: Keypair
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_feedgen_recommendations_test'))
    keypair = await Secp256k1Keypair.create()
    app = createApp({
      db,
      feeds: loadFeeds(),
      publisher: 'openreel.social',
      serviceDid: SERVICE,
      // Every test viewer signs with the same key.
      keys: { signingKey: () => Promise.resolve(keypair.did()) },
    })
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, follow, video_post, video_media, video_post_stats, video_like, watch_event, label cascade`.execute(
      db,
    )
  })

  async function actors(...dids: string[]) {
    await db
      .insertInto('actor')
      .values(dids.map((d) => ({ did: d })))
      .onConflict((oc) => oc.doNothing())
      .execute()
  }

  async function post(
    author: string,
    rkey: string,
    ageHours: number,
    {
      tags = [],
      status = 'ready',
      visibility = 'public',
    }: { tags?: string[]; status?: VideoMediaStatus; visibility?: string } = {},
  ): Promise<string> {
    await actors(author)
    const uri = `at://${author}/social.openreel.video.post/${rkey}`
    const sortAt = new Date(Date.now() - ageHours * HOUR)
    await db
      .insertInto('video_post')
      .values({
        uri,
        cid: `cid-${rkey}`,
        author_did: author,
        video_cid: `video-${rkey}`,
        created_at: sortAt,
        sort_at: sortAt,
        visibility,
        record: JSON.stringify({ $type: 'social.openreel.video.post', tags }),
      })
      .execute()
    await db
      .insertInto('video_media')
      .values({ author_did: author, video_cid: `video-${rkey}`, status })
      .execute()
    return uri
  }

  let rkey = 0
  async function like(actor: string, subject: string) {
    await actors(actor)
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
    await actors(actor)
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

  async function follow(actor: string, subject: string) {
    await actors(actor, subject)
    await db
      .insertInto('follow')
      .values({
        uri: `at://${actor}/app.bsky.graph.follow/${rkey++}`,
        cid: 'cid',
        actor_did: actor,
        subject_did: subject,
        created_at: new Date(),
      })
      .execute()
  }

  async function unfollow(actor: string, subject: string) {
    await db
      .deleteFrom('follow')
      .where('actor_did', '=', actor)
      .where('subject_did', '=', subject)
      .execute()
  }

  /** One getFeedSkeleton page as `viewer` (anonymous when undefined). */
  async function feed(id: string, viewer?: string, limit = 100) {
    let req = request(app)
      .get(`/xrpc/${ids.SocialOpenreelFeedGetFeedSkeleton}`)
      .query({ feed: feedUri(id), limit: String(limit) })
    if (viewer !== undefined) {
      req = req.set('Authorization', `Bearer ${await serviceJwt(keypair, { iss: viewer })}`)
    }
    const res = await req
    if (res.status === 200) {
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetFeedSkeleton, res.body)
    }
    const body = res.body as { feed?: { post: string }[]; error?: string }
    return { status: res.status, error: body.error, uris: (body.feed ?? []).map((i) => i.post) }
  }

  describe('personalized feeds respect who chose them (row 30)', () => {
    const A = did('cookfan')
    const B = did('sportsfan')
    const NEW = did('newcomer')
    const CHEF = did('chef')
    const COACH = did('coach')
    const CHEF2 = did('chefnew')
    const COACH2 = did('coachnew')
    const TRAVELER = did('traveler')
    let cookNew: string, sportNew: string, travel: string, cookSeen: string, sportSeen: string

    beforeEach(async () => {
      // A's history is cooking, B's sports: each liked one and finished one.
      cookSeen = await post(CHEF, 'cook1', 30, { tags: ['cooking'] })
      const cook2 = await post(CHEF, 'cook2', 29, { tags: ['cooking', 'baking'] })
      sportSeen = await post(COACH, 'sport1', 28, { tags: ['sports'] })
      const sport2 = await post(COACH, 'sport2', 27, { tags: ['sports', 'soccer'] })
      await like(A, cookSeen)
      await watch(A, cook2, 0.95)
      await like(B, sportSeen)
      await watch(B, sport2, 1)

      // Unseen candidates by creators neither has engaged with; travel is newest.
      cookNew = await post(CHEF2, 'cooknew', 5, { tags: ['cooking'] })
      sportNew = await post(COACH2, 'sportnew', 4, { tags: ['Sports'] })
      travel = await post(TRAVELER, 'travel', 1, { tags: ['travel'] })
    })

    it.each(PERSONALIZED)('%s answers AuthenticationRequired without a token', async (id) => {
      const res = await feed(id)
      expect(res.status).toBe(401)
      expect(res.error).toBe('AuthenticationRequired')
    })

    it.each(PERSONALIZED)('%s rejects a token addressed to another service', async (id) => {
      const token = await serviceJwt(keypair, { iss: A, aud: 'did:web:elsewhere.example' })
      const res = await request(app)
        .get(`/xrpc/${ids.SocialOpenreelFeedGetFeedSkeleton}`)
        .query({ feed: feedUri(id) })
        .set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(401)
    })

    it("reflects each viewer's own interests", async () => {
      const a = await feed('interests', A)
      const b = await feed('interests', B)
      expect(a.status).toBe(200)
      expect(a.uris[0]).toBe(cookNew)
      expect(b.uris[0]).toBe(sportNew)
      // Neither is shown what they already liked or watched.
      expect(a.uris).not.toContain(cookSeen)
      expect(b.uris).not.toContain(sportSeen)
      expect(a.uris).not.toEqual(b.uris)

      const forYouA = await feed('for-you', A)
      const forYouB = await feed('for-you', B)
      expect(forYouA.uris[0]).toBe(cookNew)
      expect(forYouB.uris[0]).toBe(sportNew)
    })

    it.each(PERSONALIZED)('%s still has results for a viewer with no history', async (id) => {
      const res = await feed(id, NEW)
      expect(res.status).toBe(200)
      // Cold start is Trending over every playable post.
      expect(res.uris).toHaveLength(7)
    })

    it('restores newest first when the viewer switches to Latest', async () => {
      const personal = await feed('interests', A)
      const latest = await feed('recent', A)
      expect(latest.status).toBe(200)
      expect(latest.uris.slice(0, 3)).toEqual([travel, sportNew, cookNew])
      expect(latest.uris[0]).not.toBe(personal.uris[0])
      // Latest is the same with or without the viewer's identity.
      expect((await feed('recent')).uris).toEqual(latest.uris)
    })
  })

  describe('collaborative filtering with known relationships (row 31)', () => {
    const A = did('cfa')
    const B = did('cfb')
    const C = did('cfc')
    const D = did('cfd')
    const E = did('cfe')
    const F = did('cff')
    const G = did('cfg')
    const MAKER = did('maker')
    let clip1: string, clip2: string, clip3: string, clip4: string, clip5: string, clip6: string
    let fresh: string

    beforeEach(async () => {
      clip1 = await post(MAKER, 'clip1', 50)
      clip2 = await post(MAKER, 'clip2', 49)
      clip3 = await post(MAKER, 'clip3', 30)
      clip4 = await post(MAKER, 'clip4', 48)
      clip5 = await post(MAKER, 'clip5', 47)
      clip6 = await post(MAKER, 'clip6', 40)
      // Newer than clip3 and engaged with by no one.
      fresh = await post(MAKER, 'fresh', 1)

      // A and B like clips 1 and 2; only B has watched clip 3 to the end.
      for (const viewer of [A, B]) {
        await like(viewer, clip1)
        await like(viewer, clip2)
      }
      await watch(B, clip3, 0.9)
      // D has different interests: clips 4 and 5, shared with E and F, who
      // both also like clip 6.
      for (const viewer of [D, E, F]) {
        await like(viewer, clip4)
        await like(viewer, clip5)
      }
      await like(E, clip6)
      await like(F, clip6)
    })

    it('recommends clip 3 to A once enough similar viewers finished it', async () => {
      // A second account like B: two co-engagers meet the threshold.
      await like(C, clip1)
      await like(C, clip2)
      await watch(C, clip3, 1)
      const res = await feed('similar', A)
      expect(res.status).toBe(200)
      expect(res.uris[0]).toBe(clip3)
      expect(res.uris).not.toContain(clip1)
      expect(res.uris).not.toContain(clip2)
    })

    it('recommends clip 3 to A when one similar viewer finished it', async () => {
      // The plan's scenario: B liked what A liked and finished clip 3. One
      // co-engager is enough (ADR-0014), so clip 3 ranks above unmatched posts.
      const res = await feed('similar', A)
      expect(res.status).toBe(200)
      expect(res.uris[0]).toBe(clip3)
      expect(res.uris.indexOf(clip3)).toBeLessThan(res.uris.indexOf(fresh))
      expect(res.uris).not.toContain(clip1)
      expect(res.uris).not.toContain(clip2)
    })

    it('gives a viewer with different interests different recommendations', async () => {
      await like(C, clip1)
      await like(C, clip2)
      await watch(C, clip3, 1)
      const a = await feed('similar', A)
      const d = await feed('similar', D)
      expect(d.uris[0]).toBe(clip6)
      expect(a.uris[0]).toBe(clip3)
      expect(d.uris).not.toContain(clip4)
      expect(d.uris).not.toContain(clip5)
    })

    it('serves a viewer with little history usable, unseen, new clips', async () => {
      await like(G, clip1)
      const res = await feed('similar', G)
      expect(res.status).toBe(200)
      // A and B both liked clip 1 and clip 2: a match on G's one like.
      expect(res.uris[0]).toBe(clip2)
      expect(res.uris).not.toContain(clip1)
      // Unengaged new posts are offered too, so the feed does not only repeat
      // what others watched.
      expect(res.uris).toContain(fresh)
      expect(res.uris).toHaveLength(6)
    })
  })

  describe('social discovery through followed accounts (row 32)', () => {
    const A = did('sda')
    const B = did('sdb')
    const C = did('sdc')
    const X = did('sdx')
    let c1: string, cPending: string, cUnlisted: string, x1: string, b1: string

    beforeEach(async () => {
      // A follows B, and B follows C. X is outside A's graph.
      await follow(A, B)
      await follow(B, C)
      c1 = await post(C, 'c1', 10)
      cPending = await post(C, 'cpending', 1, { status: 'processing' })
      cUnlisted = await post(C, 'cunlisted', 1, { visibility: 'unlisted' })
      x1 = await post(X, 'x1', 2)
      b1 = await post(B, 'b1', 3)
    })

    it("includes the playable, listed videos of the accounts A's follows follow", async () => {
      const res = await feed('discover', A)
      expect(res.status).toBe(200)
      // C first though X posted more recently; B is followed, so Following has it.
      expect(res.uris).toEqual([c1, x1])
      expect(res.uris).not.toContain(cPending)
      expect(res.uris).not.toContain(cUnlisted)
      expect(res.uris).not.toContain(b1)
    })

    it('changes as follows are added and removed', async () => {
      // B follows X too, and stops following C: X is now the second-degree one.
      await follow(B, X)
      await unfollow(B, C)
      expect((await feed('discover', A)).uris).toEqual([x1, c1])

      // A follows C directly: C moves to Following and out of discovery.
      await follow(A, C)
      expect((await feed('discover', A)).uris).toEqual([x1])
      expect((await feed('following', A)).uris).toEqual([b1, c1])
    })

    it("falls back to the feed's default recommendations for an account that follows no one", async () => {
      const loner = did('sdloner')
      await actors(loner)
      const res = await feed('discover', loner)
      expect(res.status).toBe(200)
      // Everyone's playable posts, most-followed creators first: B (followed
      // by A) and C (by B) before X (no followers), then by recency.
      expect(res.uris).toEqual([b1, c1, x1])
    })

    it('needs a token', async () => {
      const res = await feed('discover')
      expect(res.status).toBe(401)
      expect(res.error).toBe('AuthenticationRequired')
    })
  })
})
