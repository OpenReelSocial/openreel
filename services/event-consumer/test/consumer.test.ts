import { once } from 'node:events'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'

import { JetstreamConsumer } from '../src/consumer.ts'
import { EventStore } from '../src/events.ts'

let time = 1_725_911_162_329_308
const commit = (rkey: string) => ({
  did: 'did:plc:sample',
  time_us: time++,
  kind: 'commit',
  commit: {
    rev: '3l3qo2vutsw2b',
    operation: 'create',
    collection: 'app.bsky.actor.profile',
    rkey,
  },
})

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** The development consumer against a local Jetstream stand-in. */
describe('JetstreamConsumer', () => {
  let server: WebSocketServer
  let clients: Set<WebSocket>
  let urls: string[]
  let store: EventStore
  let consumer: JetstreamConsumer

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await once(server, 'listening')
    clients = new Set()
    urls = []
    server.on('connection', (socket, req) => {
      urls.push(req.url ?? '')
      clients.add(socket)
      socket.on('close', () => clients.delete(socket))
    })
    store = new EventStore()
    const { port } = server.address() as AddressInfo
    consumer = new JetstreamConsumer(`ws://127.0.0.1:${port}/subscribe?wantedCollections=x`, store)
  })

  afterEach(async () => {
    consumer.stop()
    for (const client of clients) client.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    vi.restoreAllMocks()
  })

  const send = (data: unknown) => {
    for (const client of clients)
      client.send(typeof data === 'string' ? data : JSON.stringify(data))
  }

  it('connects to the configured URL and reports when it is connected', async () => {
    expect(store.status().connection).toBe('connecting')
    consumer.start()
    await until(() => store.status().connection === 'connected', 'connected')
    expect(urls).toEqual(['/subscribe?wantedCollections=x'])
  })

  it('keeps commit events in the order they arrive, skipping frames it cannot read', async () => {
    consumer.start()
    await until(() => clients.size === 1, 'connection')
    send(commit('one'))
    send('not json')
    send({ kind: 'identity', did: 'did:plc:sample', time_us: time++ })
    const noRev = commit('no-rev')
    send({ ...noRev, commit: { ...noRev.commit, rev: undefined } })
    send(commit('two'))

    await until(() => store.status().observedEvents === 2, 'two events')
    expect(store.find({}).map((event) => event.commit.rkey)).toEqual(['one', 'two'])
  })

  it('reconnects after the stream drops', async () => {
    consumer.start()
    await until(() => clients.size === 1, 'connection')
    for (const client of clients) client.terminate()
    await until(() => store.status().connection === 'disconnected', 'disconnected')

    await until(() => urls.length === 2 && store.status().connection === 'connected', 'reconnect')
    send(commit('after'))
    await until(() => store.find({ rkey: 'after' }).length === 1, 'event after reconnecting')
  })

  it('does not reconnect after it is stopped', async () => {
    consumer.start()
    await until(() => clients.size === 1, 'connection')
    consumer.stop()
    expect(store.status().connection).toBe('disconnected')

    // Longer than the reconnect delay.
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(urls).toHaveLength(1)
    expect(clients.size).toBe(0)
    expect(store.status().connection).toBe('disconnected')
  })
})
