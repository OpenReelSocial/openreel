import { createServer, type Server } from 'node:http'

import { closeDb, createDb, migrateToLatest, type Database } from '@openreel/db'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { createApp } from '../src/app.ts'
import type { StatusReport } from '../src/checks.ts'
import { TraceFeed } from '../src/debug.ts'
import type { Target } from '../src/targets.ts'

/** A health endpoint that can be stopped and started again on the same port. */
class StubService {
  #server: Server | undefined
  port = 0
  constructor(readonly body: Record<string, unknown> = { status: 'ok', version: '1.0.0' }) {}

  async start(): Promise<void> {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
      res.end(JSON.stringify(this.body))
    })
    await new Promise<void>((resolve) => server.listen(this.port, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    this.port = address.port
    this.#server = server
  }

  async stop(): Promise<void> {
    const server = this.#server
    this.#server = undefined
    if (server === undefined) return
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  target(name: string): Target {
    return {
      name,
      role: `${name} role`,
      probe: { kind: 'http', url: `http://127.0.0.1:${this.port}/health` },
    }
  }
}

describe('status page across an outage', () => {
  const appview = new StubService({ status: 'ok', version: '2.0.0' })
  const feedgen = new StubService({ status: 'ok', version: '3.0.0' })
  const pds = new StubService({ status: 'ok', version: '0.4.219' })
  let targets: Target[]

  beforeAll(async () => {
    await Promise.all([appview.start(), feedgen.start(), pds.start()])
    targets = [appview.target('appview'), feedgen.target('feedgen'), pds.target('pds')]
  })

  afterAll(async () => {
    await Promise.all([appview.stop(), feedgen.stop(), pds.stop()])
  })

  it('shows every service up with 200, marks only the stopped one down with 503, and recovers', async () => {
    const app = createApp(targets)

    const healthy = await request(app).get('/api/status')
    expect(healthy.status).toBe(200)
    expect((healthy.body as StatusReport).results.map((r) => [r.name, r.status, r.detail])).toEqual(
      [
        ['appview', 'up', 'v2.0.0'],
        ['feedgen', 'up', 'v3.0.0'],
        ['pds', 'up', 'v0.4.219'],
      ],
    )
    expect((await request(app).get('/')).text).toContain('All services operational')

    await feedgen.stop()
    const degraded = await request(app).get('/api/status')
    expect(degraded.status).toBe(503)
    const report = degraded.body as StatusReport
    expect(report.allUp).toBe(false)
    expect(report.results.map((r) => [r.name, r.status, r.detail])).toEqual([
      ['appview', 'up', 'v2.0.0'],
      ['feedgen', 'down', 'unreachable'],
      ['pds', 'up', 'v0.4.219'],
    ])
    const page = await request(app).get('/')
    // A degraded backend is not an admin error: the page stays 200 and says so.
    expect(page.status).toBe(200)
    expect(page.text).toContain('1 of 3 services down')
    expect(page.text).toContain('v2.0.0')

    await feedgen.start()
    const recovered = await request(app).get('/api/status')
    expect(recovered.status).toBe(200)
    expect((recovered.body as StatusReport).results.every((r) => r.status === 'up')).toBe(true)
    expect((await request(app).get('/')).text).toContain('All services operational')
  })
})

describe('status page with markup in a service response', () => {
  const evil = new StubService({ status: 'ok', version: '<script>alert(1)</script>' })

  beforeAll(() => evil.start())
  afterAll(() => evil.stop())

  it('shows what the service reported as text, not markup', async () => {
    const res = await request(createApp([evil.target('appview')])).get('/')

    expect(res.status).toBe(200)
    expect(res.text).not.toContain('<script>alert(1)</script>')
    expect(res.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
  })
})

describe('database diagnostics', () => {
  const up = new StubService()

  beforeAll(() => up.start())
  afterAll(() => up.stop())
  afterEach(() => vi.restoreAllMocks())

  it('answers NotConfigured without a database, while the status page keeps working', async () => {
    const app = createApp([up.target('appview')])

    const snapshot = await request(app).get('/debug/api/snapshot')
    expect(snapshot.status).toBe(503)
    expect(snapshot.body).toEqual({ error: 'NotConfigured', message: 'admin has no DATABASE_URL' })
    expect((await request(app).get('/debug/api/stream')).status).toBe(503)

    expect((await request(app).get('/')).status).toBe(200)
    const status = await request(app).get('/api/status')
    expect(status.status).toBe(200)
    expect(status.body).toMatchObject({ allUp: true, results: [{ name: 'appview', status: 'up' }] })
  })

  it('reports the database as unavailable when its query fails, keeping the other results', async () => {
    const logged: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '))
    })
    // Refuses connections at once; the password must not surface anywhere.
    const db = createDb('postgres://openreel:diag-db-password@127.0.0.1:1/openreel')
    try {
      const app = createApp([up.target('appview')], { db, traces: new TraceFeed() })

      const snapshot = await request(app).get('/debug/api/snapshot')
      expect(snapshot.status).toBe(503)
      expect(snapshot.body).toEqual({
        error: 'DatabaseUnavailable',
        message: 'database details are unavailable',
      })

      const status = await request(app).get('/api/status')
      expect(status.status).toBe(200)
      expect(status.body).toMatchObject({ results: [{ name: 'appview', status: 'up' }] })
      expect((await request(app).get('/debug')).status).toBe(200)

      expect(logged.join('\n')).toContain('[admin] snapshot failed')
      for (const text of [snapshot.text, status.text, logged.join('\n')]) {
        expect(text).not.toContain('diag-db-password')
      }
    } finally {
      await closeDb(db)
    }
  })
})

/**
 * Runs when TEST_DATABASE_URL is set (see packages/db/test/integration.test.ts),
 * in databases of its own.
 */
const url = process.env['TEST_DATABASE_URL'] ?? ''
const MIGRATED = 'openreel_admin_diag_test'
const EMPTY = 'openreel_admin_diag_empty_test'

describe.skipIf(url === '')('database diagnostics against Postgres', () => {
  let admin: Kysely<Database>
  let migrated: Kysely<Database>
  let empty: Kysely<Database>

  const own = (name: string): string => {
    const u = new URL(url)
    u.pathname = `/${name}`
    return u.toString()
  }

  beforeAll(async () => {
    admin = createDb(url)
    for (const name of [MIGRATED, EMPTY]) {
      await sql`drop database if exists ${sql.id(name)}`.execute(admin)
      await sql`create database ${sql.id(name)}`.execute(admin)
    }
    migrated = createDb(own(MIGRATED))
    await migrateToLatest(migrated)
    empty = createDb(own(EMPTY))
  })

  afterAll(async () => {
    await closeDb(migrated)
    await closeDb(empty)
    for (const name of [MIGRATED, EMPTY]) {
      await sql`drop database if exists ${sql.id(name)}`.execute(admin)
    }
    await closeDb(admin)
  })

  it('returns table counts from a working database', async () => {
    const did = 'did:plc:admindiagtest0000000000001'
    await migrated.insertInto('actor').values({ did }).execute()
    await migrated
      .insertInto('video_post')
      .values({ uri: `at://${did}/p/1`, cid: 'c', author_did: did, created_at: new Date() })
      .execute()

    const res = await request(createApp([], { db: migrated, traces: new TraceFeed() })).get(
      '/debug/api/snapshot',
    )

    expect(res.status).toBe(200)
    const body = res.body as { at: unknown; tables: unknown }
    expect(body.at).toBeTypeOf('string')
    expect(body).toMatchObject({
      tables: {
        actor: 1,
        video_post: 1,
        video_like: 0,
        watch_event: 0,
        video_post_stats: 0,
        video_media: 0,
      },
    })
  })

  it('reports a failing query (no schema) as unavailable without schema details', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await request(createApp([], { db: empty, traces: new TraceFeed() })).get(
      '/debug/api/snapshot',
    )

    expect(res.status).toBe(503)
    expect(res.body).toMatchObject({ error: 'DatabaseUnavailable' })
    expect(res.text).not.toContain('relation')
    vi.restoreAllMocks()
  })
})
