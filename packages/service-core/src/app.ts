import express, { type Express } from 'express'

import { mountHealth } from './health.ts'

/** The shared Express setup for every OpenReel service, unbound so tests can drive it in-process. */
export function createServiceApp(serviceName: string): Express {
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json())
  mountHealth(app, serviceName)
  return app
}
