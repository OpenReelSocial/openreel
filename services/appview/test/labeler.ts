import { once } from 'node:events'
import type { AddressInfo } from 'node:net'

import type { Keypair } from '@atproto/crypto'
import { encode, type LexValue } from '@atproto/lex-cbor'
import { WebSocketServer, type WebSocket } from 'ws'

/** A label as a labeler would issue it, before signing. */
export interface UnsignedLabel {
  ver?: number
  src: string
  uri: string
  cid?: string
  val: string
  neg?: boolean
  cts: string
  exp?: string
}

/** Signs a label the way a labeler does: over the DAG-CBOR encoding without `sig`. */
export async function signLabel(
  keypair: Keypair,
  label: UnsignedLabel,
): Promise<UnsignedLabel & { sig: Uint8Array }> {
  return { ...label, sig: await keypair.sign(encode(label as unknown as LexValue)) }
}

/** One event-stream frame: DAG-CBOR header then DAG-CBOR body. */
export function frame(header: Record<string, unknown>, body: Record<string, unknown>): Buffer {
  return Buffer.concat([encode(header as LexValue), encode(body as LexValue)])
}

export function labelsFrame(seq: number, labels: unknown[]): Buffer {
  return frame({ op: 1, t: '#labels' }, { seq, labels })
}

/**
 * A minimal labeler for tests: serves `com.atproto.label.subscribeLabels` over
 * WebSocket from an in-memory log of `#labels` frames, replaying every frame
 * after the client's `cursor` and pushing new ones live, as Ozone does.
 */
export class TestLabeler {
  readonly #server: WebSocketServer
  readonly #log: { seq: number; data: Buffer }[] = []
  readonly #clients = new Set<WebSocket>()
  /** The `cursor` of each connection, in order. */
  readonly cursors: number[] = []

  private constructor(server: WebSocketServer) {
    this.#server = server
    server.on('connection', (socket, req) => {
      const url = new URL(req.url ?? '/', 'http://labeler')
      if (url.pathname !== '/xrpc/com.atproto.label.subscribeLabels') {
        socket.close()
        return
      }
      const cursor = Number(url.searchParams.get('cursor') ?? '0')
      this.cursors.push(cursor)
      this.#clients.add(socket)
      socket.on('close', () => this.#clients.delete(socket))
      for (const entry of this.#log) if (entry.seq > cursor) socket.send(entry.data)
    })
  }

  static async start(): Promise<TestLabeler> {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await once(server, 'listening')
    return new TestLabeler(server)
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`
  }

  get connections(): number {
    return this.#clients.size
  }

  /** Appends a `#labels` frame to the log and pushes it to connected clients. */
  emit(seq: number, labels: unknown[]): void {
    this.send(labelsFrame(seq, labels), seq)
  }

  /** Sends raw bytes; kept for replay only when `seq` is given. */
  send(data: Buffer, seq?: number): void {
    if (seq !== undefined) this.#log.push({ seq, data })
    for (const client of this.#clients) client.send(data)
  }

  /** Drops every connection, as a labeler restart would. */
  disconnectAll(): void {
    for (const client of this.#clients) client.terminate()
  }

  async close(): Promise<void> {
    this.disconnectAll()
    await new Promise<void>((resolve) => this.#server.close(() => resolve()))
  }
}
