import { createServer, type Server, type Socket } from 'node:net'

import { closeDb, createDb, migrateToLatest, type Database } from '@openreel/db'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'

describe('media GET /status without a database', () => {
  it('answers 503 without revealing the connection string', async () => {
    // Port 1 refuses connections at once.
    const db = createDb('postgres://openreel:status-test-password@127.0.0.1:1/openreel')
    try {
      const res = await request(createApp(db)).get('/status')

      expect(res.status).toBe(503)
      expect((res.body as { error?: unknown }).error).toBeTypeOf('string')
      expect(res.text).not.toContain('status-test-password')
      // The process itself is still up.
      expect((await request(createApp(db)).get('/health')).status).toBe(200)
    } finally {
      await closeDb(db)
    }
  })
})

/**
 * Runs when TEST_DATABASE_URL is set (see packages/db/test/integration.test.ts),
 * in its own database. The service reaches Postgres through a TCP relay this
 * test can cut and restore, which is what a database restart looks like to it.
 */
const url = process.env['TEST_DATABASE_URL'] ?? ''
const NAME = 'openreel_media_status_test'

describe.skipIf(url === '')('media GET /status against Postgres', () => {
  let admin: Kysely<Database>
  let direct: Kysely<Database>
  let viaRelay: Kysely<Database>
  const relay = new Relay()

  beforeAll(async () => {
    admin = createDb(url)
    await sql`drop database if exists ${sql.id(NAME)}`.execute(admin)
    await sql`create database ${sql.id(NAME)}`.execute(admin)
    const own = new URL(url)
    own.pathname = `/${NAME}`
    direct = createDb(own.toString())
    await migrateToLatest(direct)
    await relay.start(own.hostname, Number(own.port || 5432))
    own.hostname = '127.0.0.1'
    own.port = String(relay.port)
    viaRelay = createDb(own.toString())
  })

  afterAll(async () => {
    await closeDb(viaRelay)
    await relay.stop()
    await closeDb(direct)
    await sql`drop database if exists ${sql.id(NAME)}`.execute(admin)
    await closeDb(admin)
  })

  it('reports job counts by status with 200', async () => {
    await direct
      .insertInto('video_media')
      .values([
        { author_did: 'did:plc:a', video_cid: 'v1' },
        { author_did: 'did:plc:a', video_cid: 'v2' },
        { author_did: 'did:plc:a', video_cid: 'v3', status: 'ready' },
        { author_did: 'did:plc:a', video_cid: 'v4', status: 'failed' },
      ])
      .execute()

    const res = await request(createApp(viaRelay)).get('/status')

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      jobs: { pending: 2, processing: 0, ready: 1, failed: 1, removing: 0 },
    })
  })

  it('answers 503 while the database is unreachable, and 200 again once it is back', async () => {
    const app = createApp(viaRelay)
    expect((await request(app).get('/status')).status).toBe(200)

    await relay.stop()
    const down = await request(app).get('/status')
    expect(down.status).toBe(503)
    expect((await request(app).get('/health')).status).toBe(200)

    await relay.start()
    const up = await request(app).get('/status')
    expect(up.status).toBe(200)
    expect(up.body).toMatchObject({ jobs: { pending: 2, ready: 1 } })
  })
})

/** Forwards TCP connections to a target; stopping it drops every open connection. */
class Relay {
  #server: Server | undefined
  #sockets = new Set<Socket>()
  #target: { host: string; port: number } | undefined
  port = 0

  async start(host?: string, port?: number): Promise<void> {
    if (host !== undefined && port !== undefined) this.#target = { host, port }
    const target = this.#target
    if (target === undefined) throw new Error('no relay target')
    const server = createServer((client) => {
      const upstream = new (client.constructor as typeof Socket)()
      upstream.connect(target.port, target.host)
      for (const socket of [client, upstream]) {
        this.#sockets.add(socket)
        socket.on('close', () => this.#sockets.delete(socket))
        socket.on('error', () => socket.destroy())
      }
      client.pipe(upstream).pipe(client)
      client.on('close', () => upstream.destroy())
      upstream.on('close', () => client.destroy())
    })
    await new Promise<void>((resolve) => server.listen(this.port, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('relay has no port')
    this.port = address.port
    this.#server = server
  }

  async stop(): Promise<void> {
    const server = this.#server
    this.#server = undefined
    for (const socket of this.#sockets) socket.destroy()
    if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
