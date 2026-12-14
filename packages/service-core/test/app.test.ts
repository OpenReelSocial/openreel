import request from 'supertest'
import { describe, expect, it } from 'vitest'

import { createServiceApp } from '../src/app.ts'
import type { HealthReport } from '../src/health.ts'

describe('createServiceApp', () => {
  it('serves a health report identifying the service', async () => {
    const res = await request(createServiceApp('example')).get('/health')

    expect(res.status).toBe(200)
    const body = res.body as HealthReport
    expect(body).toMatchObject({ status: 'ok', service: 'example' })
    expect(body.uptimeSeconds).toBeGreaterThanOrEqual(0)
  })

  it('reports the deployed version from SERVICE_VERSION, and 0.0.0 without it', async () => {
    const previous = process.env['SERVICE_VERSION']
    try {
      delete process.env['SERVICE_VERSION']
      expect((await request(createServiceApp('example')).get('/health')).body).toMatchObject({
        version: '0.0.0',
      })
      process.env['SERVICE_VERSION'] = 'abc1234'
      expect((await request(createServiceApp('example')).get('/health')).body).toMatchObject({
        version: 'abc1234',
      })
    } finally {
      if (previous === undefined) delete process.env['SERVICE_VERSION']
      else process.env['SERVICE_VERSION'] = previous
    }
  })

  it('reports only liveness fields, nothing from the environment', async () => {
    const res = await request(createServiceApp('example')).get('/health')

    expect(Object.keys(res.body as object).sort()).toEqual([
      'service',
      'status',
      'uptimeSeconds',
      'version',
    ])
  })

  it('does not advertise the server framework', async () => {
    const res = await request(createServiceApp('example')).get('/health')

    expect(res.headers['x-powered-by']).toBeUndefined()
  })

  it('returns 404 for unknown routes', async () => {
    const res = await request(createServiceApp('example')).get('/nope')

    expect(res.status).toBe(404)
  })
})
