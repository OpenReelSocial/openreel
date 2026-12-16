import type { Express, Request, Response } from 'express'

export interface HealthReport {
  status: 'ok'
  service: string
  version: string
  uptimeSeconds: number
}

/**
 * A 200 means only that the process is serving; dependencies are not checked,
 * so it stays usable as a container healthcheck and load-balancer probe.
 */
export function mountHealth(app: Express, serviceName: string): void {
  const startedAt = Date.now()

  app.get('/health', (_req: Request, res: Response) => {
    const report: HealthReport = {
      status: 'ok',
      service: serviceName,
      version: process.env['SERVICE_VERSION'] ?? '0.0.0',
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    }
    res.status(200).json(report)
  })
}
