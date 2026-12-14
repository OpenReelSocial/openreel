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
 * still retains rather than live, so a fresh index picks up existing posts;
 * `startLive` starts at the live tail instead (the Bluesky source, whose
 * history comes from backfill). `requireHello` makes Jetstream wait for an
 * `options_update` message before sending anything, which is how a DID filter
 * too long for a URL is set.
 */
export function subscribeUrl(
  base: string,
  collections: string[],
  cursor: number | undefined,
  { startLive = false, requireHello = false }: { startLive?: boolean; requireHello?: boolean } = {},
): string {
  const url = new URL(base)
  url.searchParams.delete('wantedCollections')
  for (const collection of collections) url.searchParams.append('wantedCollections', collection)
  if (cursor !== undefined || !startLive) url.searchParams.set('cursor', String(cursor ?? 1))
  else url.searchParams.delete('cursor')
  if (requireHello) url.searchParams.set('requireHello', 'true')
  return url.toString()
}

/**
 * Jetstream's subscriber message replacing a connection's filters. An empty
 * `wantedDids` means every account, so callers never send one.
 */
export function optionsUpdate(collections: string[], dids: readonly string[]): string {
  return JSON.stringify({
    type: 'options_update',
    payload: { wantedCollections: collections, wantedDids: dids, maxMessageSizeBytes: 0 },
  })
}

export interface JetstreamSubscriptionOptions {
  /** Saved-cursor name; defaults to {@link cursorName} of the collections. */
  cursorName?: string
  /** With no saved cursor, start at the live tail rather than the oldest retained event. */
  startLive?: boolean
  /**
   * Restrict the stream to these accounts (Jetstream's `wantedDids`, sent as
   * an `options_update`). While the list is empty the subscription stays
   * disconnected, because an empty filter would mean every account.
   * {@link JetstreamSubscription.updateFilter} applies a changed list.
   */
  dids?: () => readonly string[]
  /** Events for which this returns false are skipped (the cursor still advances). */
  accept?: (event: JetstreamEvent) => boolean
  /** Prefix for log lines. */
  name?: string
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
  readonly #options: JetstreamSubscriptionOptions
  readonly #name: string
  #cursor: number | undefined
  #savedCursor: number | undefined
  readonly #unparseable = new UnparseableLog()

  constructor(
    baseUrl: string,
    collections: string[],
    db: Kysely<Database>,
    indexer: Indexer,
    options: JetstreamSubscriptionOptions = {},
  ) {
    this.#baseUrl = baseUrl
    this.#collections = collections
    this.#cursorName = options.cursorName ?? cursorName(collections)
    this.#db = db
    this.#indexer = indexer
    this.#options = options
    this.#name = options.name ?? 'appview'
  }

  /** Whether a socket is open or opening. */
  get connected(): boolean {
    return this.#socket !== undefined
  }

  /**
   * Applies a changed `dids` list: sends it to the open connection, connects
   * if the list was empty before, or disconnects if it is empty now.
   */
  updateFilter(): void {
    if (this.#stopped || this.#options.dids === undefined) return
    const dids = this.#options.dids()
    const socket = this.#socket
    if (socket === undefined) {
      if (dids.length > 0 && this.#reconnectTimer === undefined) this.#connect()
      return
    }
    if (dids.length === 0) {
      socket.close()
      return
    }
    if (socket.readyState === WebSocket.OPEN) socket.send(optionsUpdate(this.#collections, dids))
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
    this.#reconnectTimer = undefined
    clearInterval(this.#flushTimer)
    this.#socket?.close()
    await this.#queue
    await this.#flush()
  }

  #connect(): void {
    if (this.#stopped) return
    const filter = this.#options.dids
    // An empty DID filter would mean the whole network; wait for updateFilter.
    if (filter !== undefined && filter().length === 0) return
    const url = subscribeUrl(this.#baseUrl, this.#collections, this.#cursor, {
      startLive: this.#options.startLive ?? false,
      requireHello: filter !== undefined,
    })
    const socket = new WebSocket(url)
    this.#socket = socket

    socket.on('open', () => {
      if (filter !== undefined) {
        const dids = filter()
        if (dids.length === 0) {
          socket.close()
          return
        }
        socket.send(optionsUpdate(this.#collections, dids))
        console.log(`[${this.#name}] indexing ${dids.length} accounts from ${url}`)
      } else {
        console.log(`[${this.#name}] indexing from ${url}`)
      }
    })
    socket.on('message', (data: RawData) => {
      const payload = decode(data)
      const event = parseEvent(payload)
      if (event === undefined) {
        this.#unparseable.dropped(payload)
        return
      }
      this.#queue = this.#queue.then(async () => {
        if (this.#options.accept !== undefined && !this.#options.accept(event)) {
          this.#cursor = event.time_us
          return
        }
        try {
          await traceRoot(traceFields(event), () => this.#indexer.handle(event))
        } catch (error) {
          // Skip rather than wedge the stream on one bad event; it is logged
          // and a replay (or the next edit of the record) can fix it.
          console.error(`[${this.#name}] failed to index event from ${event.did}:`, error)
        }
        this.#cursor = event.time_us
      })
    })
    socket.on('error', (error) =>
      console.error(`[${this.#name}] Jetstream error: ${error.message}`),
    )
    socket.on('close', () => {
      if (this.#socket === socket) this.#socket = undefined
      if (!this.#stopped) {
        this.#reconnectTimer = setTimeout(() => {
          this.#reconnectTimer = undefined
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
