import { createDb } from '@openreel/db'
import request from 'supertest'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

import { createApp, requireDebugPassword } from '../src/app.ts'
import { TraceFeed } from '../src/debug.ts'

const PASSWORD = 'correct horse:battery staple'
const DEBUG_PATHS = ['/debug', '/debug/api/snapshot', '/debug/api/stream']

const basic = (credentials: string) => `Basic ${Buffer.from(credentials).toString('base64')}`

// Never connects for the routes below except the snapshot, which then fails fast.
const db = createDb('postgres://openreel:access-db-password@127.0.0.1:1/openreel')
const app = createApp([], { db, traces: new TraceFeed(), password: PASSWORD })

afterAll(() => db.destroy())
afterEach(() => vi.restoreAllMocks())

describe('debug access with a password set', () => {
  it('lets admin with the password reach the page and the APIs', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const auth = basic(`admin:${PASSWORD}`)

    const page = await request(app).get('/debug').set('authorization', auth)
    expect(page.status).toBe(200)
    // Past auth; the snapshot then reports the unreachable database.
    const snapshot = await request(app).get('/debug/api/snapshot').set('authorization', auth)
    expect(snapshot.status).toBe(503)
    expect(snapshot.body).toMatchObject({ error: 'DatabaseUnavailable' })
  })

  it.each([
    ['no credentials', undefined],
    ['a wrong user', basic(`root:${PASSWORD}`)],
    ['a wrong password', basic('admin:wrong-guess-123')],
    ['the password with a different case', basic(`admin:${PASSWORD.toUpperCase()}`)],
    ['a password prefix', basic(`admin:${PASSWORD.slice(0, -1)}`)],
    ['an empty password', basic('admin:')],
    ['no separator', basic('admin')],
    ['a bearer token', `Bearer ${PASSWORD}`],
    ['garbage', 'Basic !!!not-base64'],
  ])('answers 401 to %s on the page and every API', async (_label, header) => {
    for (const path of DEBUG_PATHS) {
      const req = request(app).get(path)
      const res = await (header === undefined ? req : req.set('authorization', header))
      expect(res.status, path).toBe(401)
      expect(res.headers['www-authenticate'], path).toMatch(/^Basic realm=/)
    }
  })

  it('protects paths under /debug that do not exist too', async () => {
    expect((await request(app).get('/debug/api/other')).status).toBe(401)
    expect((await request(app).get('/debug/')).status).toBe(401)
  })

  it('leaves the status page, status API, and health check open', async () => {
    for (const path of ['/', '/api/status', '/health']) {
      expect((await request(app).get(path)).status, path).toBe(200)
    }
  })

  it('treats an unset or empty password as no authentication', async () => {
    for (const password of [undefined, '']) {
      const open = createApp([], {
        db,
        traces: new TraceFeed(),
        ...(password === undefined ? {} : { password }),
      })
      expect((await request(open).get('/debug')).status).toBe(200)
    }
  })
})

describe('secrets in debug access errors', () => {
  it('never echoes the password or the attempted credentials', async () => {
    const res = await request(app)
      .get('/debug')
      .set('authorization', basic('admin:wrong-guess-123'))

    expect(res.status).toBe(401)
    const everything = `${JSON.stringify(res.headers)}\n${res.text}`
    expect(everything).not.toContain(PASSWORD)
    expect(everything).not.toContain('wrong-guess-123')
  })

  it('logs nothing about a failed sign-in', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    )
    await request(app).get('/debug').set('authorization', basic(`admin:wrong-guess-123`))
    await request(app).get('/debug/api/snapshot')

    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  it('compares the password without throwing on a length mismatch', () => {
    const next = vi.fn()
    const res = { set: vi.fn(), status: vi.fn(() => res), send: vi.fn() }
    const check = requireDebugPassword('short')
    check(
      { get: () => basic('admin:a much longer guess than the password') } as never,
      res as never,
      next,
    )
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(401)
  })
})
