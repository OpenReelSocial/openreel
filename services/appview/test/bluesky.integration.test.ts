import { once } from 'node:events'
import type { AddressInfo } from 'node:net'

import { Secp256k1Keypair } from '@atproto/crypto'
import type { Database } from '@openreel/db'
import { ids, lexicons, type SocialOpenreelFeedGetFeed } from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'

import { createApp } from '../src/app.ts'
import { backfillLabels } from '../src/bluesky/backfill.ts'
import { loadScope } from '../src/bluesky/scope.ts'
import { applyScope, BlueskySource } from '../src/bluesky/source.ts'
import type { BlueskyConfig } from '../src/config.ts'
import type { JetstreamEvent } from '../src/indexer/events.ts'
import { BLUESKY_POST_COLLECTION, Indexer, LIKE_COLLECTION } from '../src/indexer/indexer.ts'
import { LabelSubscription, subscribeLabelsUrl } from '../src/labels/subscription.ts'
import type { PublicJsonFetch } from '../src/public-http.ts'
import { freshDatabase, hasDb } from './db.ts'
import { signLabel, TestLabeler } from './labeler.ts'

/**
 * Bluesky video posts in the AppView (ADR-0015) against a real Postgres
 * (TEST_DATABASE_URL; see ./db.ts): indexing keeps only video posts, the
 * scope follows OpenReel accounts' follows, hydration serves Bluesky's CDN and
 * applies Bluesky's moderation, takedowns still win, and the source talks to
 * a local stand-in for Bluesky's Jetstream. Nothing here reaches Bluesky.
 */

const OPENREEL_VIEWER = 'did:plc:openreelviewer4444444444'
const OPENREEL_CREATOR = 'did:plc:openreelcreator444444444'
const BSKY = 'did:plc:blueskyauthor44444444444'
const BSKY2 = 'did:plc:blueskysecond44444444444'
const STRANGER = 'did:plc:blueskystranger444444444'
const LABELER = 'did:plc:ar7c4by46qjdydhdevvrndac'
const BLOB = 'bafkreifkpjoytt5meqkkfyn2e2k2pi3egq5nxnqljhybz6adkzkh37uuaq'
const BLOB2 = 'bafkreia6u5whoe7hjodgs2umy6jcg2zlebfxejpptfpfuhlzxjsznnmyrq'
const CID = 'bafyreifjncnd3fhskz6ic6hmj2gilbrriqqlf5livvvbpeh34w5n63xjai'

const BLUESKY_MEDIA = {
  playlistUrl: 'https://video.bsky.app/watch/{did}/{cid}/playlist.m3u8',
  thumbnailUrl: 'https://video.bsky.app/watch/{did}/{cid}/thumbnail.jpg',
  avatarUrl: 'https://cdn.bsky.app/img/avatar/plain/{did}/{cid}@jpeg',
  labeler: LABELER,
}

let time = 1_000

function videoRecord(text: string, blob = BLOB, extra: Record<string, unknown> = {}) {
  return {
    $type: BLUESKY_POST_COLLECTION,
    text,
    createdAt: '2026-12-01T00:00:00.000Z',
    embed: {
      $type: 'app.bsky.embed.video',
      video: { $type: 'blob', ref: { $link: blob }, mimeType: 'video/mp4', size: 1000 },
      aspectRatio: { width: 9, height: 16 },
    },
    ...extra,
  }
}

function commit(
  did: string,
  rkey: string,
  record?: Record<string, unknown>,
  operation: 'create' | 'update' | 'delete' = record === undefined ? 'delete' : 'create',
  collection = BLUESKY_POST_COLLECTION,
): JetstreamEvent {
  return {
    kind: 'commit',
    did,
    time_us: time++,
    commit: {
      operation,
      collection,
      rkey,
      ...(record === undefined ? {} : { record, cid: CID }),
    },
  }
}

const uri = (did: string, rkey: string) => `at://${did}/${BLUESKY_POST_COLLECTION}/${rkey}`

describe.skipIf(!hasDb)('Bluesky video posts against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  /** The indexer behind the Bluesky source. */
  let bluesky: Indexer
  /** The indexer behind our own relay. */
  let main: Indexer
  const resolver = {
    resolve: (did: string) => Promise.resolve({ did, handle: `${did.slice(8)}.bsky.social` }),
  }

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_appview_bluesky_test'))
    bluesky = new Indexer(db, resolver, { blueskyPosts: true })
    main = new Indexer(db, resolver)
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media, video_post_stats, follow, label,
      moderation_takedown, bluesky_author, sync_cursor cascade`.execute(db)
  })

  async function indexed() {
    return db
      .selectFrom('video_post')
      .select(['uri', 'source', 'caption', 'video_cid', 'aspect_width', 'aspect_height'])
      .orderBy('uri')
      .execute()
  }

  async function follow(actor: string, subject: string, rkey: string) {
    await db
      .insertInto('actor')
      .values({ did: actor })
      .onConflict((oc) => oc.doNothing())
      .execute()
    await db
      .insertInto('follow')
      .values({
        uri: `at://${actor}/app.bsky.graph.follow/${rkey}`,
        cid: CID,
        actor_did: actor,
        subject_did: subject,
        created_at: new Date(),
      })
      .execute()
  }

  describe('indexing', () => {
    it('keeps video posts, quote posts with video, and nothing else', async () => {
      await bluesky.handle(commit(BSKY, 'video', videoRecord('a video')))
      await bluesky.handle(
        commit(BSKY, 'quote', {
          $type: BLUESKY_POST_COLLECTION,
          text: 'quoting with a video',
          createdAt: '2026-12-01T00:00:00.000Z',
          embed: {
            $type: 'app.bsky.embed.recordWithMedia',
            record: { $type: 'app.bsky.embed.record', record: { uri: uri(BSKY2, 'x'), cid: CID } },
            media: videoRecord('', BLOB2).embed,
          },
        }),
      )
      await bluesky.handle(
        commit(BSKY, 'text', {
          $type: BLUESKY_POST_COLLECTION,
          text: 'hi',
          createdAt: '2026-12-01T00:00:00.000Z',
        }),
      )
      await bluesky.handle(
        commit(BSKY, 'reply', videoRecord('a reply', BLOB, { reply: { root: {}, parent: {} } })),
      )
      expect(await indexed()).toEqual([
        {
          uri: uri(BSKY, 'quote'),
          source: 'bluesky',
          caption: 'quoting with a video',
          video_cid: BLOB2,
          aspect_width: 9,
          aspect_height: 16,
        },
        {
          uri: uri(BSKY, 'video'),
          source: 'bluesky',
          caption: 'a video',
          video_cid: BLOB,
          aspect_width: 9,
          aspect_height: 16,
        },
      ])
      // Nothing is queued for our media pipeline: Bluesky's CDN plays it.
      expect(await db.selectFrom('video_media').selectAll().execute()).toEqual([])
    })

    it('follows edits and deletes', async () => {
      await bluesky.handle(commit(BSKY, 'a', videoRecord('first')))
      await bluesky.handle(commit(BSKY, 'b', videoRecord('second')))
      await bluesky.handle(commit(BSKY, 'a', videoRecord('edited'), 'update'))
      // An edit that drops the video removes the post.
      await bluesky.handle(
        commit(
          BSKY,
          'b',
          {
            $type: BLUESKY_POST_COLLECTION,
            text: 'no video',
            createdAt: '2026-12-01T00:00:00.000Z',
          },
          'update',
        ),
      )
      expect((await indexed()).map((row) => [row.uri, row.caption])).toEqual([
        [uri(BSKY, 'a'), 'edited'],
      ])
      await bluesky.handle(commit(BSKY, 'a'))
      expect(await indexed()).toEqual([])
    })

    it('never takes Bluesky posts from our own relay, but applies deletes from anywhere', async () => {
      await main.handle(commit(BSKY, 'a', videoRecord('via the wrong stream')))
      expect(await indexed()).toEqual([])
      await bluesky.handle(commit(BSKY, 'a', videoRecord('right stream')))
      await main.handle(commit(BSKY, 'a'))
      expect(await indexed()).toEqual([])
    })

    it('removes a taken-down post and refuses it again', async () => {
      await bluesky.handle(commit(BSKY, 'a', videoRecord('first')))
      await bluesky.handle(commit(BSKY2, 'b', videoRecord('second')))
      await main.takedown(uri(BSKY, 'a'), 'ticket-1')
      await main.takedown(BSKY2, 'ticket-2')
      await bluesky.handle(commit(BSKY, 'a', videoRecord('again'), 'update'))
      await bluesky.handle(commit(BSKY2, 'c', videoRecord('another')))
      expect(await indexed()).toEqual([])
    })

    it('purges an account Bluesky removed', async () => {
      await bluesky.handle(commit(BSKY, 'a', videoRecord('first')))
      await bluesky.handle({
        kind: 'account',
        did: BSKY,
        time_us: time++,
        account: { did: BSKY, active: false, status: 'takendown' },
      })
      expect(await indexed()).toEqual([])
    })
  })

  describe('scope', () => {
    it('is the allow-list, then Bluesky accounts OpenReel accounts follow, most followed first', async () => {
      await follow(OPENREEL_VIEWER, BSKY, 'f1')
      await follow(OPENREEL_CREATOR, BSKY2, 'f2')
      await follow(OPENREEL_VIEWER, BSKY2, 'f3')
      // An OpenReel account (it follows someone) is not a Bluesky author.
      await follow(OPENREEL_VIEWER, OPENREEL_CREATOR, 'f4')
      // Nor is a did:web, which is not resolved.
      await follow(OPENREEL_VIEWER, 'did:web:example.com', 'f5')

      expect(await loadScope(db, [STRANGER], 10)).toEqual([STRANGER, BSKY2, BSKY])
      expect(await loadScope(db, [STRANGER], 2)).toEqual([STRANGER, BSKY2])
      expect(await loadScope(db, [], 1)).toEqual([BSKY2])

      await main.takedown(BSKY2, 'ticket')
      expect(await loadScope(db, [], 10)).toEqual([BSKY])
    })

    it('deletes the posts and labels of authors who leave it', async () => {
      await bluesky.handle(commit(BSKY, 'a', videoRecord('stays')))
      await bluesky.handle(commit(BSKY2, 'b', videoRecord('goes')))
      await db
        .insertInto('label')
        .values({
          src: LABELER,
          uri: uri(BSKY2, 'b'),
          val: 'porn',
          cts: new Date(),
          sig: new Uint8Array([1]),
        })
        .execute()
      await applyScope(db, [BSKY, BSKY2], LABELER)
      await applyScope(db, [BSKY], LABELER)
      expect((await indexed()).map((row) => row.uri)).toEqual([uri(BSKY, 'a')])
      expect(await db.selectFrom('label').selectAll().execute()).toEqual([])
      expect(await db.selectFrom('bluesky_author').select('did').execute()).toEqual([{ did: BSKY }])

      // Turning the feature off empties the scope, and with it every Bluesky post.
      await applyScope(db, [], LABELER)
      expect(await indexed()).toEqual([])
    })
  })

  describe('hydration', () => {
    function appWith(bluesky?: typeof BLUESKY_MEDIA) {
      return createApp({
        db,
        skeleton: {
          getFeedSkeleton: () =>
            Promise.resolve({ feed: [{ post: uri(BSKY, 'a') }, { post: uri(BSKY, 'b') }] }),
          describeFeeds: () => Promise.resolve([]),
        },
        defaultFeedUri: 'at://openreel.social/social.openreel.feed.generator/following',
        mediaPublicUrl: 'https://media.test',
        ...(bluesky === undefined ? {} : { bluesky }),
      })
    }

    async function feed(app: ReturnType<typeof createApp>) {
      const res = await request(app).get(`/xrpc/${ids.SocialOpenreelFeedGetFeed}`)
      expect(res.status).toBe(200)
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetFeed, res.body)
      return (res.body as SocialOpenreelFeedGetFeed.OutputSchema).feed
    }

    beforeEach(async () => {
      await bluesky.handle(commit(BSKY, 'a', videoRecord('from bluesky')))
      await bluesky.handle(commit(BSKY, 'b', videoRecord('labeled', BLOB2)))
    })

    it('serves Bluesky posts with their record and Bluesky CDN media', async () => {
      const [first] = await feed(appWith(BLUESKY_MEDIA))
      expect(first).toEqual({
        uri: uri(BSKY, 'a'),
        cid: CID,
        author: { did: BSKY, handle: `${BSKY.slice(8)}.bsky.social` },
        record: videoRecord('from bluesky'),
        playlist: `https://video.bsky.app/watch/${encodeURIComponent(BSKY)}/${BLOB}/playlist.m3u8`,
        thumbnail: `https://video.bsky.app/watch/${encodeURIComponent(BSKY)}/${BLOB}/thumbnail.jpg`,
        aspectRatio: { width: 9, height: 16 },
        likeCount: 0,
        commentCount: 0,
        indexedAt: expect.any(String) as string,
      })
    })

    it('leaves them out while the feature is off', async () => {
      expect(await feed(appWith())).toEqual([])
    })

    it("applies Bluesky's moderation whatever the client accepts", async () => {
      const label = (subject: string, val: string) => ({
        src: LABELER,
        uri: subject,
        val,
        cts: new Date(),
        sig: new Uint8Array([1]),
      })
      await db
        .insertInto('label')
        .values(label(uri(BSKY, 'b'), 'porn'))
        .execute()
      let views = await feed(appWith(BLUESKY_MEDIA))
      expect(views.map((v) => [v.uri, v.labels?.map((l) => l.val)])).toEqual([
        [uri(BSKY, 'a'), undefined],
        [uri(BSKY, 'b'), ['porn']],
      ])

      // Bluesky's takedown removes it here too.
      await db
        .insertInto('label')
        .values(label(uri(BSKY, 'b'), '!takedown'))
        .execute()
      views = await feed(appWith(BLUESKY_MEDIA))
      expect(views.map((v) => v.uri)).toEqual([uri(BSKY, 'a')])
    })

    it('counts OpenReel likes against the Bluesky post', async () => {
      await main.handle({
        kind: 'commit',
        did: OPENREEL_VIEWER,
        time_us: time++,
        commit: {
          operation: 'create',
          collection: LIKE_COLLECTION,
          rkey: 'like1',
          cid: CID,
          record: {
            $type: LIKE_COLLECTION,
            subject: { uri: uri(BSKY, 'a'), cid: CID },
            createdAt: '2026-12-02T00:00:00.000Z',
          },
        },
      })
      const [first] = await feed(appWith(BLUESKY_MEDIA))
      expect(first?.likeCount).toBe(1)
    })
  })

  describe('labels from Bluesky', () => {
    it('backfills an author’s existing labels, verified, and only theirs', async () => {
      const key = await Secp256k1Keypair.create()
      // As queryLabels sends them: JSON, with the signature as {$bytes}.
      const signed = async (subject: string, val: string, src = LABELER) => {
        const { sig, ...label } = await signLabel(key, {
          ver: 1,
          src,
          uri: subject,
          val,
          cts: '2026-12-01T00:00:00.000Z',
        })
        return { ...label, sig: { $bytes: Buffer.from(sig).toString('base64').replace(/=+$/, '') } }
      }
      const forged = { ...(await signed(uri(BSKY, 'a'), 'spam')), val: 'nudity' }
      const requested: URL[] = []
      const fetchJson: PublicJsonFetch = async (url) => {
        requested.push(url)
        return {
          status: 200,
          body: {
            labels: [
              await signed(uri(BSKY, 'a'), 'porn'),
              await signed(BSKY, '!hide'),
              await signed(uri(STRANGER, 'x'), 'porn'),
              forged,
            ],
          },
        }
      }
      const stored = await backfillLabels(BSKY, [uri(BSKY, 'a'), uri(STRANGER, 'x')], {
        db,
        labeler: LABELER,
        resolver: {
          resolve: (did) =>
            Promise.resolve({ did, endpoint: 'https://mod.bsky.test', signingKey: key.did() }),
        },
        fetchJson,
      })
      expect(stored).toBe(2)
      // Exact subjects only: Bluesky's labeler refuses wildcard patterns.
      expect(requested[0]?.searchParams.getAll('uriPatterns')).toEqual([BSKY, uri(BSKY, 'a')])
      expect(requested[0]?.searchParams.get('sources')).toBe(LABELER)
      const rows = await db.selectFrom('label').select(['uri', 'val']).orderBy('uri').execute()
      expect(rows).toEqual([
        { uri: uri(BSKY, 'a'), val: 'porn' },
        { uri: BSKY, val: '!hide' },
      ])
    })

    it('asks about many posts in batches of exact subjects', async () => {
      const requested: URL[] = []
      const fetchJson: PublicJsonFetch = (url) => {
        requested.push(url)
        return Promise.resolve({ status: 200, body: { labels: [] } })
      }
      const posts = Array.from({ length: 120 }, (_, i) => uri(BSKY, `p${i}`))
      await backfillLabels(BSKY, posts, {
        db,
        labeler: LABELER,
        resolver: {
          resolve: (did) =>
            Promise.resolve({ did, endpoint: 'https://mod.bsky.test', signingKey: 'did:key:z' }),
        },
        fetchJson,
      })
      const asked = requested.map((url) => url.searchParams.getAll('uriPatterns'))
      expect(asked.map((subjects) => subjects.length)).toEqual([50, 50, 21])
      expect(asked.flat()).toEqual([BSKY, ...posts])
      expect(asked.flat().some((subject) => subject.includes('*'))).toBe(false)
    })
  })

  describe('the Bluesky label stream', () => {
    it('starts live and stores only labels on accounts in scope', async () => {
      expect(subscribeLabelsUrl('https://mod.bsky.test', undefined)).toBe(
        'wss://mod.bsky.test/xrpc/com.atproto.label.subscribeLabels',
      )
      const key = await Secp256k1Keypair.create()
      const labeler = await TestLabeler.start()
      const subscription = new LabelSubscription({
        did: LABELER,
        db,
        resolver: {
          resolve: (did) => Promise.resolve({ did, endpoint: labeler.url, signingKey: key.did() }),
        },
        startLive: true,
        accept: (subject) => subject === BSKY || subject.startsWith(`at://${BSKY}/`),
      })
      const sign = (subject: string, val: string) =>
        signLabel(key, { src: LABELER, uri: subject, val, cts: '2026-12-01T00:00:00.000Z' })
      try {
        expect(subscription.cursor).toBeUndefined()
        labeler.emit(1, [
          await sign(uri(STRANGER, 'x'), 'porn'),
          await sign(uri(BSKY, 'a'), 'porn'),
        ])
        labeler.emit(2, [await sign(STRANGER, '!hide')])
        await subscription.start()
        for (let i = 0; i < 200 && subscription.cursor !== 2; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        expect(subscription.cursor).toBe(2)
        expect(await db.selectFrom('label').select(['uri', 'val']).execute()).toEqual([
          { uri: uri(BSKY, 'a'), val: 'porn' },
        ])
      } finally {
        await subscription.stop()
        await labeler.close()
      }
    })
  })

  describe('the source', () => {
    let server: WebSocketServer
    let sockets: WebSocket[]
    let messages: unknown[]

    beforeAll(async () => {
      server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
      await once(server, 'listening')
    })

    afterAll(() => {
      for (const socket of server.clients) socket.terminate()
      server.close()
    })

    beforeEach(() => {
      sockets = []
      messages = []
      server.removeAllListeners('connection')
      server.on('connection', (socket, req) => {
        expect(new URL(req.url ?? '/', 'ws://x').searchParams.get('requireHello')).toBe('true')
        sockets.push(socket)
        socket.on('message', (data: Buffer) => messages.push(JSON.parse(data.toString())))
      })
    })

    async function until(check: () => boolean | Promise<boolean>): Promise<void> {
      for (let i = 0; i < 200; i++) {
        if (await check()) return
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error('timed out')
    }

    it('subscribes to exactly the scope and indexes only what it allows', async () => {
      await follow(OPENREEL_VIEWER, BSKY, 'f1')
      const config: BlueskyConfig = {
        jetstreamUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/subscribe`,
        plcUrl: 'https://plc.test',
        allowList: [],
        maxAuthors: 100,
        labeler: undefined,
        playlistUrl: BLUESKY_MEDIA.playlistUrl,
        thumbnailUrl: BLUESKY_MEDIA.thumbnailUrl,
        avatarUrl: BLUESKY_MEDIA.avatarUrl,
      }
      const listed: string[] = []
      const source = new BlueskySource({
        db,
        config,
        indexer: bluesky,
        identity: { resolve: (did) => Promise.resolve({ did, pds: 'https://pds.bsky.test' }) },
        labelerResolver: { resolve: () => Promise.reject(new Error('no labeler')) },
        fetchJson: (url) => {
          if (url.pathname === '/xrpc/com.atproto.repo.getRecord') {
            return Promise.resolve({
              status: 200,
              body: {
                value: {
                  $type: 'app.bsky.actor.profile',
                  displayName: 'Bluesky',
                  avatar: { $type: 'blob', ref: { $link: BLOB2 }, mimeType: 'image/jpeg', size: 1 },
                },
              },
            })
          }
          listed.push(url.searchParams.get('repo') ?? '')
          return Promise.resolve({
            status: 200,
            body: {
              records: [
                {
                  uri: uri(url.searchParams.get('repo') ?? '', 'old'),
                  cid: CID,
                  value: videoRecord('older video'),
                },
              ],
            },
          })
        },
      })
      try {
        await source.start()
        await until(() => messages.length === 1)
        expect(messages[0]).toEqual({
          type: 'options_update',
          payload: {
            wantedCollections: [BLUESKY_POST_COLLECTION],
            wantedDids: [BSKY],
            maxMessageSizeBytes: 0,
          },
        })
        // The new author's recent videos were backfilled from their PDS.
        expect(listed).toEqual([BSKY])
        expect((await indexed()).map((row) => row.uri)).toEqual([uri(BSKY, 'old')])
        // With the name and avatar from their Bluesky profile.
        expect(
          await db
            .selectFrom('bluesky_author')
            .select(['display_name', 'avatar_cid'])
            .where('did', '=', BSKY)
            .executeTakeFirst(),
        ).toEqual({ display_name: 'Bluesky', avatar_cid: BLOB2 })

        const socket = sockets[0]
        const send = (event: JetstreamEvent) => socket?.send(JSON.stringify(event))
        send(commit(BSKY, 'live', videoRecord('live video')))
        send(commit(STRANGER, 'nope', videoRecord('not in scope')))
        send(commit(BSKY, 'like', { subject: {} }, 'create', LIKE_COLLECTION))
        await until(async () => (await indexed()).length === 2)
        expect((await indexed()).map((row) => row.uri)).toEqual([
          uri(BSKY, 'live'),
          uri(BSKY, 'old'),
        ])

        // A new follow widens the filter on the open connection.
        await follow(OPENREEL_CREATOR, BSKY2, 'f2')
        await source.refresh()
        await until(() => messages.length === 2)
        expect(messages[1]).toMatchObject({ payload: { wantedDids: [BSKY, BSKY2] } })

        // When nobody follows anyone, it disconnects rather than ask for everything.
        await db.deleteFrom('follow').execute()
        await source.refresh()
        await until(() => !source.connected)
        expect(messages).toHaveLength(2)
        expect(await indexed()).toEqual([])
      } finally {
        await source.stop()
      }
    })
  })
})
