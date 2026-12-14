import request from 'supertest'
import { describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'
import { EventStore } from '../src/events.ts'

describe('event consumer health and readiness', () => {
  it('is healthy from the start, whatever the event stream is doing', async () => {
    const app = createApp(new EventStore())

    const res = await request(app).get('/health')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ status: 'ok', service: 'event-consumer' })
  })

  it('follows the event-stream connection through a drop and a reconnect', async () => {
    const store = new EventStore()
    const app = createApp(store)
    const ready = async () => (await request(app).get('/ready')).status

    expect(await ready()).toBe(503)

    store.setConnection('connected')
    expect(await ready()).toBe(200)

    store.setConnection('disconnected')
    const down = await request(app).get('/ready')
    expect(down.status).toBe(503)
    expect(down.body).toMatchObject({ connection: 'disconnected' })
    // Liveness does not depend on the stream.
    expect((await request(app).get('/health')).status).toBe(200)

    store.setConnection('connecting')
    expect(await ready()).toBe(503)

    store.setConnection('connected')
    expect(await ready()).toBe(200)
  })
})
