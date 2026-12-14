import { once } from 'node:events'
import type { AddressInfo } from 'node:net'

import type { Database } from '@openreel/db'
import { sql, type Kysely } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'

import type { JetstreamEvent } from '../src/indexer/events.ts'
import { Indexer, LIKE_COLLECTION, VIDEO_POST_COLLECTION } from '../src/indexer/indexer.ts'
import { cursorName, JetstreamSubscription } from '../src/indexer/subscription.ts'
import { freshDatabase, hasDb } from './db.ts'

const ALICE = 'did:plc:subalice00000000000000000'
const BOB = 'did:plc:subbob0000000000000000000'
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'
const CID2 = 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
const BLOB = 'bafkreihvl7yw6zxugnqcm24v3nxy73ab25qdcbkda2xeuszyawmpnt6rcq'
const COLLECTIONS = [VIDEO_POST_COLLECTION, LIKE_COLLECTION]
const POST = `at://${ALICE}/${VIDEO_POST_COLLECTION}/3kpost`

let time = 1_700_000_000_000_000
const post = (caption: string, operation: 'create' | 'update' = 'create', rkey = '3kpost') =>
  ({
    kind: 'commit',
    did: ALICE,
    time_us: time++,
    commit: {
      operation,
      collection: VIDEO_POST_COLLECTION,
      rkey,
      cid: operation === 'create' ? CID : CID2,
      record: {
        $type: VIDEO_POST_COLLECTION,
        video: { $type: 'blob', ref: { $link: BLOB }, mimeType: 'video/mp4', size: 1000 },
        durationMs: 5000,
        caption,
        createdAt: '2026-11-02T00:00:00.000Z',
      },
    },
  }) satisfies JetstreamEvent
const like = (rkey: string) =>
  ({
    kind: 'commit',
    did: BOB,
    time_us: time++,
    commit: {
      operation: 'create',
      collection: LIKE_COLLECTION,
      rkey,
      cid: CID,
      record: {
        $type: LIKE_COLLECTION,
        subject: { uri: POST, cid: CID },
        createdAt: '2026-11-02T00:00:00.000Z',
      },
    },
  }) satisfies JetstreamEvent

/**
 * A Jetstream double: serves `/subscribe`, records each connection's query,
 * and replays its log from the requested cursor (inclusive, as Jetstream
 * does) before pushing new events live.
 */
class TestJetstream {
  readonly #server: WebSocketServer
  readonly #log: { time_us: number; data: string }[] = []
  readonly #clients = new Set<WebSocket>()
  readonly requests: URL[] = []

  private constructor(server: WebSocketServer) {
    this.#server = server
    server.on('connection', (socket, req) => {
      const url = new URL(req.url ?? '/', 'ws://jetstream')
      this.requests.push(url)
      this.#clients.add(socket)
      socket.on('close', () => this.#clients.delete(socket))
      const cursor = Number(url.searchParams.get('cursor') ?? '0')
      for (const entry of this.#log) if (entry.time_us >= cursor) socket.send(entry.data)
    })
  }

  static async start(): Promise<TestJetstream> {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await once(server, 'listening')
    return new TestJetstream(server)
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.#server.address() as AddressInfo).port}/subscribe`
  }

  get connections(): number {
    return this.#clients.size
  }

  emit(event: JetstreamEvent): void {
    const data = JSON.stringify(event)
    this.#log.push({ time_us: event.time_us, data })
    for (const client of this.#clients) client.send(data)
  }

  /** Sends a frame that is not logged for replay. */
  sendRaw(data: string): void {
    for (const client of this.#clients) client.send(data)
  }

  disconnectAll(): void {
    for (const client of this.#clients) client.terminate()
  }

  async close(): Promise<void> {
    this.disconnectAll()
    await new Promise<void>((resolve) => this.#server.close(() => resolve()))
  }
}

/** Fails on one record key, as an indexer bug or a database error would. */
class FailingIndexer extends Indexer {
  override async handle(event: JetstreamEvent): Promise<void> {
    if (event.kind === 'commit' && event.commit.rkey === '3kboom') throw new Error('boom')
    return super.handle(event)
  }
}

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/**
 * The AppView's Jetstream subscription against a local WebSocket server and a
 * real Postgres: where it resumes, what it saves, and how it recovers. Runs
 * when TEST_DATABASE_URL is set (see ./db.ts).
 */
describe.skipIf(!hasDb)('Jetstream subscription against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let jetstream: TestJetstream
  let subscription: JetstreamSubscription | undefined

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase('openreel_appview_subscription_test'))
  })

  afterAll(() => drop())

  beforeEach(async () => {
    await sql`truncate actor, video_post, video_media, video_like, video_post_stats, sync_cursor cascade`.execute(
      db,
    )
    jetstream = await TestJetstream.start()
  })

  afterEach(async () => {
    await subscription?.stop()
    subscription = undefined
    await jetstream.close()
    vi.restoreAllMocks()
  })

  const subscribe = async (IndexerClass: typeof Indexer = Indexer) => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const indexer = new IndexerClass(db, { resolve: (did) => Promise.resolve({ did }) })
    subscription = new JetstreamSubscription(jetstream.url, COLLECTIONS, db, indexer)
    await subscription.start()
    await until(() => jetstream.connections === 1, 'connection')
    return subscription
  }

  const savedCursor = async () =>
    (
      await db
        .selectFrom('sync_cursor')
        .select('cursor')
        .where('name', '=', cursorName(COLLECTIONS))
        .executeTakeFirst()
    )?.cursor
  const caption = async () =>
    (await db.selectFrom('video_post').select('caption').where('uri', '=', POST).executeTakeFirst())
      ?.caption
  const likeCount = async () => {
    const row = await db
      .selectFrom('video_like')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow()
    return Number(row.n)
  }

  it('starts at position 1 without saved progress', async () => {
    await subscribe()
    const [first] = jetstream.requests
    expect(first?.pathname).toBe('/subscribe')
    expect(first?.searchParams.get('cursor')).toBe('1')
    expect(first?.searchParams.getAll('wantedCollections')).toEqual(COLLECTIONS)
  })

  it('starts at the saved position when there is one', async () => {
    await db
      .insertInto('sync_cursor')
      .values({ name: cursorName(COLLECTIONS), cursor: 1_234_567 })
      .execute()
    await subscribe()
    expect(jetstream.requests[0]?.searchParams.get('cursor')).toBe('1234567')
  })

  it('indexes updates in order and saves the last completed position', async () => {
    await subscribe()
    const events = [post('first'), post('edited', 'update'), like('3kl1')]
    for (const event of events) jetstream.emit(event)
    await until(async () => (await likeCount()) === 1, 'the like')

    // The edit came after the create, so it wins.
    expect(await caption()).toBe('edited')
    // Saved within a second, and on stop at the latest.
    await until(async () => (await savedCursor()) === events[2]?.time_us, 'saved cursor')
  })

  it('reconnects from the last completed position without duplicating records', async () => {
    await subscribe()
    const first = [post('first'), like('3kl1')]
    for (const event of first) jetstream.emit(event)
    await until(async () => (await likeCount()) === 1, 'the like')

    jetstream.disconnectAll()
    jetstream.emit(like('3kl2')) // written while the AppView was away
    await until(() => jetstream.requests.length === 2 && jetstream.connections === 1, 'reconnect')

    // It resumed from what it had indexed, so the replay overlaps by one event.
    expect(jetstream.requests[1]?.searchParams.get('cursor')).toBe(String(first[1]?.time_us))
    await until(async () => (await likeCount()) === 2, 'the missed like')
    const stats = await db
      .selectFrom('video_post_stats')
      .select('like_count')
      .where('uri', '=', POST)
      .executeTakeFirstOrThrow()
    expect(stats.like_count).toBe(1) // two likes from one account
    expect(await db.selectFrom('video_post').select('uri').execute()).toHaveLength(1)
  })

  it('skips unreadable and failing updates, logging failures, and carries on', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await subscribe(FailingIndexer)

    jetstream.emit(post('first'))
    jetstream.sendRaw('not json')
    jetstream.sendRaw(JSON.stringify({ kind: 'commit', did: BOB })) // no time or commit
    const failing = like('3kboom')
    jetstream.emit(failing)
    // A record that fails validation is skipped by the indexer with a warning.
    const invalid = like('3kbad')
    jetstream.emit({
      ...invalid,
      commit: { ...invalid.commit, record: { $type: LIKE_COLLECTION } },
    })
    const last = like('3kl1')
    jetstream.emit(last)

    await until(async () => (await likeCount()) === 1, 'the like after the failures')
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining(`failed to index event from ${BOB}`),
      expect.objectContaining({ message: 'boom' }),
    )
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining('3kbad'))
    // The unreadable messages get one concise warning, not one per message.
    const dropped = warnings.mock.calls.filter(([message]) =>
      String(message).includes('dropped unparseable Jetstream message'),
    )
    expect(dropped).toEqual([[expect.stringContaining('"not json"')]])
    // Progress moves past the failures rather than wedging on them.
    await subscription?.stop()
    expect(await savedCursor()).toBe(last.time_us)
  })

  it('does not reconnect after it is stopped', async () => {
    await subscribe()
    jetstream.emit(post('first'))
    await until(async () => (await caption()) === 'first', 'the post')

    await subscription?.stop()
    subscription = undefined
    expect(await savedCursor()).toBeDefined()

    // Longer than the reconnect delay.
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(jetstream.requests).toHaveLength(1)
    expect(jetstream.connections).toBe(0)
  })
})
