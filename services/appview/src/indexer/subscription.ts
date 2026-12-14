import { purpose, traceRoot, type Database } from '@openreel/db'
import type { Kysely } from 'kysely'
import WebSocket, { type RawData } from 'ws'

import { parseEvent, type JetstreamEvent } from './events.ts'
import type { Indexer } from './indexer.ts'

const RECONNECT_DELAY_MS = 1_000
const CURSOR_FLUSH_MS = 1_000
const UNPARSEABLE_WARN_INTERVAL_MS = 60_000
const UNPARSEABLE_PREFIX_CHARS = 80

/**
 * Name of the saved cursor for a set of collections. Subscribing to a new
 * collection starts a new cursor, so the first run replays everything
 * Jetstream still retains (24 hours by default) and picks up records written
 * before the AppView indexed that collection. Replays are idempotent.
 */
export function cursorName(collections: string[]): string {
  return `appview:jetstream:${[...collections].sort().join(',')}`
}

function decode(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString('utf8')
  return data.toString('utf8')
}

/**
 * Warns about Jetstream messages that are not events at all (bad JSON,
 * missing fields, unknown kinds): the first at once, then at most one line per
 * interval, counting the ones skipped in between. Only a short prefix of the
 * message is logged; firehose messages carry public repository data.
 */
export class UnparseableLog {
  readonly #intervalMs: number
  readonly #now: () => number
  readonly #warn: (message: string) => void
  #lastWarnedAt: number | undefined
  #suppressed = 0

  constructor({
    intervalMs = UNPARSEABLE_WARN_INTERVAL_MS,
    now = Date.now,
    warn = (message: string) => console.warn(message),
  }: { intervalMs?: number; now?: () => number; warn?: (message: string) => void } = {}) {
    this.#intervalMs = intervalMs
    this.#now = now
    this.#warn = warn
  }

  dropped(payload: string): void {
    const now = this.#now()
    if (this.#lastWarnedAt !== undefined && now - this.#lastWarnedAt < this.#intervalMs) {
      this.#suppressed++
      return
    }
    const prefix = JSON.stringify(payload.slice(0, UNPARSEABLE_PREFIX_CHARS))
    const more =
      this.#suppressed > 0 ? `; ${this.#suppressed} more dropped since the last warning` : ''
    this.#warn(
      `[appview] dropped unparseable Jetstream message (${payload.length} chars): ${prefix}${more}`,
    )
    this.#lastWarnedAt = now
    this.#suppressed = 0
  }
}

/** How the system map shows an event: what changed, and how long it took to reach us. */
function traceFields(event: JetstreamEvent) {
  const relayMs = Math.max(0, Math.round(Date.now() - event.time_us / 1000))
  if (event.kind !== 'commit') {
    return { kind: 'firehose', event: event.kind, did: event.did, relayMs } as const
  }
  const { operation, collection, rkey } = event.commit
  return {
    kind: 'firehose',
    event: 'commit',
    did: event.did,
    op: operation,
    collection,
    uri: `at://${event.did}/${collection}/${rkey}`,
    relayMs,
  } as const
}

/**
 * Builds the subscribe URL: only the collections the AppView indexes, resuming
 * from `cursor`. With no saved cursor it starts from the oldest event Jetstream
 * still retains rather than live, so a fresh index picks up existing posts.
 */
export function subscribeUrl(
  base: string,
  collections: string[],
  cursor: number | undefined,
): string {
  const url = new URL(base)
  url.searchParams.delete('wantedCollections')
  for (const collection of collections) url.searchParams.append('wantedCollections', collection)
  url.searchParams.set('cursor', String(cursor ?? 1))
  return url.toString()
}

/**
 * Keeps the AppView subscribed to Jetstream and feeds events to the indexer one
 * at a time, in order. The cursor of the last indexed event is saved every
 * second and used on reconnect, so restarts replay rather than skip.
 */
export class JetstreamSubscription {
  readonly #baseUrl: string
  readonly #collections: string[]
  readonly #cursorName: string
  readonly #db: Kysely<Database>
  readonly #indexer: Indexer
  #socket: WebSocket | undefined
  #stopped = true
  #reconnectTimer: NodeJS.Timeout | undefined
  #flushTimer: NodeJS.Timeout | undefined
  #queue: Promise<void> = Promise.resolve()
  #cursor: number | undefined
  #savedCursor: number | undefined
  readonly #unparseable = new UnparseableLog()

  constructor(baseUrl: string, collections: string[], db: Kysely<Database>, indexer: Indexer) {
    this.#baseUrl = baseUrl
    this.#collections = collections
    this.#cursorName = cursorName(collections)
    this.#db = db
    this.#indexer = indexer
  }

  async start(): Promise<void> {
    if (!this.#stopped) return
    this.#stopped = false
    const row = await purpose('Load Jetstream cursor', () =>
      this.#db
        .selectFrom('sync_cursor')
        .select('cursor')
        .where('name', '=', this.#cursorName)
        .executeTakeFirst(),
    )
    this.#cursor = row?.cursor
    this.#savedCursor = row?.cursor
    this.#flushTimer = setInterval(() => void this.#flush(), CURSOR_FLUSH_MS)
    this.#connect()
  }

  async stop(): Promise<void> {
    this.#stopped = true
    if (this.#reconnectTimer !== undefined) clearTimeout(this.#reconnectTimer)
    clearInterval(this.#flushTimer)
    this.#socket?.close()
    await this.#queue
    await this.#flush()
  }

  #connect(): void {
    if (this.#stopped) return
    const url = subscribeUrl(this.#baseUrl, this.#collections, this.#cursor)
    const socket = new WebSocket(url)
    this.#socket = socket

    socket.on('open', () => console.log(`[appview] indexing from ${url}`))
    socket.on('message', (data: RawData) => {
      const payload = decode(data)
      const event = parseEvent(payload)
      if (event === undefined) {
        this.#unparseable.dropped(payload)
        return
      }
      this.#queue = this.#queue.then(async () => {
        try {
          await traceRoot(traceFields(event), () => this.#indexer.handle(event))
        } catch (error) {
          // Skip rather than wedge the stream on one bad event; it is logged
          // and a replay (or the next edit of the record) can fix it.
          console.error(`[appview] failed to index event from ${event.did}:`, error)
        }
        this.#cursor = event.time_us
      })
    })
    socket.on('error', (error) => console.error(`[appview] Jetstream error: ${error.message}`))
    socket.on('close', () => {
      if (this.#socket === socket) this.#socket = undefined
      if (!this.#stopped) {
        this.#reconnectTimer = setTimeout(() => {
          // Resume from what has actually been indexed, not merely received.
          void this.#queue.then(() => this.#connect())
        }, RECONNECT_DELAY_MS)
      }
    })
  }

  async #flush(): Promise<void> {
    const cursor = this.#cursor
    if (cursor === undefined || cursor === this.#savedCursor) return
    try {
      await purpose('Persist Jetstream cursor', () =>
        this.#db
          .insertInto('sync_cursor')
          .values({ name: this.#cursorName, cursor })
          .onConflict((oc) => oc.column('name').doUpdateSet({ cursor, updated_at: new Date() }))
          .execute(),
      )
      this.#savedCursor = cursor
    } catch (error) {
      console.error('[appview] failed to save Jetstream cursor:', error)
    }
  }
}
