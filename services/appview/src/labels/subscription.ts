import { purpose, type Database } from '@openreel/db'
import type { Kysely, Transaction } from 'kysely'
import WebSocket, { type RawData } from 'ws'

import { BadFrame, parseFrame } from './frames.ts'
import type { LabelerResolver } from './identity.ts'
import { BadLabelSignature, LabelRejected, verifyLabel, type VerifiedLabel } from './verify.ts'

const SUBSCRIBE_LABELS = 'com.atproto.label.subscribeLabels'
/** A labeler sends small frames; anything this large is not one. */
const MAX_FRAME_BYTES = 5 * 1024 * 1024

export interface LabelSubscriptionOptions {
  /** The labeler's DID: whose stream this is, and whose key signs every label in it. */
  did: string
  db: Kysely<Database>
  resolver: LabelerResolver
  /**
   * Base URL to connect to instead of the DID document's `#atproto_labeler`
   * endpoint, for reaching the labeler over a private network. The signing
   * key still comes from the DID document.
   */
  endpoint?: string
  /** Reconnect backoff, doubling from `minDelayMs` up to `maxDelayMs`. */
  minDelayMs?: number
  maxDelayMs?: number
  /** Shortest time between two re-resolutions of the key after a bad signature. */
  keyRefreshMs?: number
  /**
   * Keeps only labels whose subject (`uri`) this accepts; the rest are
   * dropped before their signature is checked. For a labeler that labels a
   * whole network, such as Bluesky's (ADR-0015), when only some accounts
   * matter here.
   */
  accept?: (subject: string) => boolean
  /**
   * With no saved cursor, start at the labeler's live position instead of
   * replaying every label it has issued. For a network-wide labeler, whose
   * history is millions of labels; earlier labels must come some other way.
   */
  startLive?: boolean
}

/** Name of the saved `seq` cursor for one labeler's stream. */
export function labelCursorName(did: string): string {
  return `appview:labels:${did}`
}

/**
 * `wss://host/xrpc/com.atproto.label.subscribeLabels?cursor=N` from a
 * labeler's base URL. Without a cursor the labeler starts live.
 */
export function subscribeLabelsUrl(endpoint: string, cursor: number | undefined): string {
  const url = new URL(`/xrpc/${SUBSCRIBE_LABELS}`, endpoint)
  if (url.protocol === 'https:') url.protocol = 'wss:'
  else if (url.protocol === 'http:') url.protocol = 'ws:'
  if (cursor !== undefined) url.searchParams.set('cursor', String(cursor))
  return url.toString()
}

/** How often a filtered stream saves its cursor when nothing in it is kept. */
const IDLE_CURSOR_SAVE_MS = 10_000

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return data
}

/** Writes one verified label, unless the stored one for its key is newer (by `cts`). */
export async function storeLabel(
  db: Kysely<Database> | Transaction<Database>,
  label: VerifiedLabel,
): Promise<void> {
  const values = {
    neg: label.neg,
    cts: label.cts,
    exp: label.exp ?? null,
    sig: label.sig,
  }
  await db
    .insertInto('label')
    .values({ src: label.src, uri: label.uri, cid: label.cid ?? '', val: label.val, ...values })
    .onConflict((oc) =>
      oc
        .columns(['src', 'uri', 'cid', 'val'])
        .doUpdateSet({ ...values, indexed_at: new Date() })
        // A replayed or late label must not undo a newer one (a negation above all).
        .where('label.cts', '<=', new Date(label.cts)),
    )
    .execute()
}

/**
 * Keeps the AppView subscribed to one labeler's `subscribeLabels` stream.
 *
 * Every label is checked against the labeler's `#atproto_label` key from its
 * DID document before it is stored; unsigned, badly signed, or malformed
 * labels, and labels claiming another `src`, are logged and dropped. Each
 * `#labels` message is stored together with its `seq` in one transaction, so
 * a restart resumes exactly after the last stored message. With no saved
 * cursor it starts at 0, which asks the labeler to replay all its labels.
 */
export class LabelSubscription {
  readonly #did: string
  readonly #db: Kysely<Database>
  readonly #resolver: LabelerResolver
  readonly #endpoint: string | undefined
  readonly #minDelayMs: number
  readonly #maxDelayMs: number
  readonly #keyRefreshMs: number
  readonly #cursorName: string
  #socket: WebSocket | undefined
  #stopped = true
  #reconnectTimer: NodeJS.Timeout | undefined
  #delayMs: number
  #queue: Promise<void> = Promise.resolve()
  #cursor: number | undefined
  readonly #accept: ((subject: string) => boolean) | undefined
  readonly #startLive: boolean
  #cursorSavedAt = 0
  #signingKey: string | undefined
  #keyResolvedAt = 0

  constructor(options: LabelSubscriptionOptions) {
    this.#did = options.did
    this.#db = options.db
    this.#resolver = options.resolver
    this.#endpoint = options.endpoint
    this.#minDelayMs = options.minDelayMs ?? 1_000
    this.#maxDelayMs = options.maxDelayMs ?? 60_000
    this.#keyRefreshMs = options.keyRefreshMs ?? 60_000
    this.#delayMs = this.#minDelayMs
    this.#cursorName = labelCursorName(options.did)
    this.#accept = options.accept
    this.#startLive = options.startLive ?? false
    this.#cursor = this.#startLive ? undefined : 0
  }

  /** The `seq` of the last stored message; `undefined` before the first of a live start. */
  get cursor(): number | undefined {
    return this.#cursor
  }

  async start(): Promise<void> {
    if (!this.#stopped) return
    this.#stopped = false
    const row = await purpose('Load labeler cursor', () =>
      this.#db
        .selectFrom('sync_cursor')
        .select('cursor')
        .where('name', '=', this.#cursorName)
        .executeTakeFirst(),
    )
    this.#cursor = row?.cursor ?? (this.#startLive ? undefined : 0)
    void this.#connect()
  }

  async stop(): Promise<void> {
    this.#stopped = true
    if (this.#reconnectTimer !== undefined) clearTimeout(this.#reconnectTimer)
    this.#socket?.close()
    await this.#queue
  }

  #scheduleReconnect(): void {
    if (this.#stopped) return
    const delay = this.#delayMs
    this.#delayMs = Math.min(this.#delayMs * 2, this.#maxDelayMs)
    this.#reconnectTimer = setTimeout(() => {
      // Resume from what has actually been stored, not merely received.
      void this.#queue.then(() => this.#connect())
    }, delay)
  }

  async #resolve(): Promise<{ endpoint: string; key: string }> {
    const identity = await this.#resolver.resolve(this.#did)
    if (identity.signingKey === undefined) {
      throw new Error(`${this.#did} has no #atproto_label key in its DID document`)
    }
    const endpoint = this.#endpoint ?? identity.endpoint
    if (endpoint === undefined) {
      throw new Error(`${this.#did} has no #atproto_labeler service in its DID document`)
    }
    this.#signingKey = identity.signingKey
    this.#keyResolvedAt = Date.now()
    return { endpoint, key: identity.signingKey }
  }

  async #connect(): Promise<void> {
    if (this.#stopped) return
    let endpoint: string
    try {
      ;({ endpoint } = await this.#resolve())
    } catch (error) {
      console.error(`[appview] cannot resolve labeler ${this.#did}: ${(error as Error).message}`)
      this.#scheduleReconnect()
      return
    }
    if (this.#stopped) return

    const url = subscribeLabelsUrl(endpoint, this.#cursor)
    const socket = new WebSocket(url, { maxPayload: MAX_FRAME_BYTES })
    this.#socket = socket

    socket.on('open', () => {
      console.log(`[appview] subscribed to labels from ${this.#did} at ${url}`)
    })
    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (!isBinary) return
      const bytes = toBytes(data)
      this.#queue = this.#queue
        .then(() => this.#handle(bytes, socket))
        .catch((error: unknown) => {
          console.error(`[appview] failed to handle a frame from labeler ${this.#did}:`, error)
          socket.close()
        })
    })
    socket.on('error', (error) => {
      console.error(`[appview] labeler ${this.#did} stream error: ${error.message}`)
    })
    socket.on('close', () => {
      if (this.#socket === socket) this.#socket = undefined
      this.#scheduleReconnect()
    })
  }

  async #handle(bytes: Uint8Array, socket: WebSocket): Promise<void> {
    // After a failure closes the socket, frames already queued behind it are
    // dropped, so the cursor never moves past a message that was not stored.
    if (socket.readyState !== WebSocket.OPEN) return
    let frame
    try {
      frame = parseFrame(bytes)
    } catch (error) {
      if (!(error instanceof BadFrame)) throw error
      console.error(`[appview] bad frame from labeler ${this.#did}: ${error.message}`)
      socket.close()
      return
    }

    switch (frame.type) {
      case 'error':
        console.error(
          `[appview] labeler ${this.#did} ended the stream: ${frame.error}${frame.message === undefined ? '' : ` (${frame.message})`}`,
        )
        socket.close()
        return
      case 'info':
        // OutdatedCursor: the labeler cannot replay from our cursor and starts later.
        console.warn(
          `[appview] labeler ${this.#did}: ${frame.name}${frame.message === undefined ? '' : ` (${frame.message})`}`,
        )
        return
      case 'unknown':
        return
      case 'labels':
        break
    }

    const accept = this.#accept
    const wanted =
      accept === undefined
        ? frame.labels
        : frame.labels.filter((raw) => {
            const uri = (raw as { uri?: unknown } | null)?.uri
            return typeof uri === 'string' && accept(uri)
          })
    const seq = frame.seq
    if (wanted.length === 0 && accept !== undefined) {
      // Nothing here for us: move on, saving the position now and then
      // rather than writing once per message of a busy stream.
      this.#cursor = seq
      if (Date.now() - this.#cursorSavedAt >= IDLE_CURSOR_SAVE_MS) {
        this.#cursorSavedAt = Date.now()
        try {
          await this.#saveCursor(this.#db, seq)
        } catch (error) {
          console.error(`[appview] failed to save the cursor for ${this.#did}:`, error)
        }
      }
      return
    }
    const accepted: VerifiedLabel[] = []
    for (const raw of wanted) {
      try {
        accepted.push(await this.#verify(raw))
      } catch (error) {
        if (!(error instanceof LabelRejected)) throw error
        console.warn(`[appview] rejected label from ${this.#did}: ${error.message}`)
      }
    }

    try {
      await purpose(`Store ${accepted.length} labels from a labeler`, () =>
        this.#db.transaction().execute(async (tx) => {
          for (const label of accepted) await storeLabel(tx, label)
          await this.#saveCursor(tx, seq)
        }),
      )
      this.#cursorSavedAt = Date.now()
      this.#cursor = seq
      this.#delayMs = this.#minDelayMs
    } catch (error) {
      // Reconnect from the last stored seq rather than skip this message.
      console.error(`[appview] failed to store labels from ${this.#did}:`, error)
      socket.close()
    }
  }

  async #saveCursor(db: Kysely<Database> | Transaction<Database>, seq: number): Promise<void> {
    await db
      .insertInto('sync_cursor')
      .values({ name: this.#cursorName, cursor: seq })
      .onConflict((oc) => oc.column('name').doUpdateSet({ cursor: seq, updated_at: new Date() }))
      .execute()
  }

  async #verify(raw: unknown): Promise<VerifiedLabel> {
    const key = this.#signingKey ?? (await this.#resolve()).key
    try {
      return await verifyLabel(raw, this.#did, key)
    } catch (error) {
      // The labeler may have rotated its key: look it up again, at most once a minute.
      if (!(error instanceof BadLabelSignature)) throw error
      if (Date.now() - this.#keyResolvedAt < this.#keyRefreshMs) throw error
      let fresh: string
      try {
        fresh = (await this.#resolve()).key
      } catch {
        throw error
      }
      if (fresh === key) throw error
      return verifyLabel(raw, this.#did, fresh)
    }
  }
}
