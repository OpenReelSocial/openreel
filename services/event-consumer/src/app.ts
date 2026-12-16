import { createServiceApp } from '@openreel/service-core'
import type { Express, Request, Response } from 'express'

import type { EventFilter, EventStore } from './events.ts'

export const SERVICE_NAME = 'event-consumer'
export const DEFAULT_PORT = 3004

export function createApp(store: EventStore): Express {
  const app = createServiceApp(SERVICE_NAME)

  app.get('/events/status', (_req: Request, res: Response) => {
    res.status(200).json(store.status())
  })

  app.get('/ready', (_req: Request, res: Response) => {
    const status = store.status()
    res.status(status.connection === 'connected' ? 200 : 503).json(status)
  })

  app.get('/events', (req: Request, res: Response) => {
    const filters: EventFilter = {}
    for (const key of ['did', 'collection', 'rkey'] as const) {
      const value = req.query[key]
      if (typeof value === 'string') filters[key] = value
    }
    res.status(200).json({ events: store.find(filters) })
  })

  return app
}
