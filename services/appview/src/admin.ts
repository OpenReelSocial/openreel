import { timingSafeEqual } from 'node:crypto'

import { AuthError } from '@openreel/service-core'
import type { Express, Request, Response } from 'express'

import type { ModServiceAuth } from './mod-service.ts'

export const UPDATE_SUBJECT_STATUS = 'com.atproto.admin.updateSubjectStatus'

/** What the admin route needs from the indexer. */
export interface Takedowns {
  takedown(subject: string, ref: string): Promise<void>
  liftTakedown(subject: string): Promise<void>
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** HTTP Basic auth as `admin:<password>`, as the PDS's admin methods use. */
function isAdmin(req: Request, password: string): boolean {
  const header = req.get('authorization') ?? ''
  if (!header.startsWith('Basic ')) return false
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
  const separator = decoded.indexOf(':')
  return (
    separator > 0 &&
    decoded.slice(0, separator) === 'admin' &&
    sameSecret(decoded.slice(separator + 1), password)
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The subject of an updateSubjectStatus call: a DID for
 * `com.atproto.admin.defs#repoRef`, an AT-URI for `com.atproto.repo.strongRef`.
 * Blob subjects (`com.atproto.admin.defs#repoBlobRef`, `{ did, cid }`) are not
 * supported, and must never be read as their account: take down the record
 * that uses the blob, which removes its renditions.
 */
function readSubject(subject: unknown): string | undefined {
  if (!isRecord(subject)) return undefined
  if (subject['$type'] === 'com.atproto.admin.defs#repoBlobRef') return undefined
  if ('uri' in subject) {
    const uri = subject['uri']
    return typeof uri === 'string' &&
      /^at:\/\/did:[a-z]+:[a-zA-Z0-9._:%-]+\/[a-zA-Z0-9.-]+\/[a-zA-Z0-9._:~-]+$/.test(uri)
      ? uri
      : undefined
  }
  // A repoRef has only a did; a did with a cid is a blob.
  if ('cid' in subject) return undefined
  const did = subject['did']
  return typeof did === 'string' && /^did:[a-z]+:[a-zA-Z0-9._:%-]+$/.test(did) ? did : undefined
}

/**
 * Mounts `com.atproto.admin.updateSubjectStatus` (#120). Two callers use it,
 * each with its own credential:
 *
 * - the operator's takedown tool (`make takedown`), with HTTP Basic auth as
 *   `admin:<ADMIN_PASSWORD>`. It calls the PDS too, because a record takedown
 *   on the PDS emits nothing on the firehose.
 * - the moderation service (Ozone, ADR-0009), with service auth from a listed
 *   issuer (see `ModServiceAuth`), when a moderator takes a subject down or
 *   reverses a takedown.
 *
 * A Bearer token is only ever checked as service auth, and anything else only
 * as Basic auth; neither falls back to the other. Takedowns apply at once.
 * With neither credential configured the method is not offered.
 */
export function mountAdmin(
  app: Express,
  takedowns: Takedowns,
  auth: { password?: string | undefined; modService?: ModServiceAuth | undefined },
): void {
  const password = auth.password === '' ? undefined : auth.password
  const modService = auth.modService
  app.post(`/xrpc/${UPDATE_SUBJECT_STATUS}`, async (req: Request, res: Response) => {
    if (password === undefined && modService === undefined) {
      res.status(501).json({ error: 'MethodNotImplemented', message: 'admin is not configured' })
      return
    }

    let caller: string
    const header = req.get('authorization') ?? ''
    if (/^Bearer\s/i.test(header)) {
      if (modService === undefined) {
        res.status(401).json({ error: 'AuthRequired', message: 'service auth is not accepted' })
        return
      }
      try {
        caller = await modService.verify(header, UPDATE_SUBJECT_STATUS)
      } catch (error) {
        if (error instanceof AuthError) {
          res.status(401).json({ error: error.error, message: error.message })
          return
        }
        console.error('[appview] service auth failed:', error)
        res.status(500).json({ error: 'InternalServerError', message: 'failed to verify auth' })
        return
      }
    } else if (password !== undefined && isAdmin(req, password)) {
      caller = 'admin'
    } else {
      res.status(401).json({ error: 'AuthRequired', message: 'admin credentials required' })
      return
    }

    const body: unknown = req.body
    const subject = isRecord(body) ? readSubject(body['subject']) : undefined
    const takedown = isRecord(body) && isRecord(body['takedown']) ? body['takedown'] : undefined
    if (
      subject === undefined ||
      takedown === undefined ||
      typeof takedown['applied'] !== 'boolean'
    ) {
      res.status(400).json({
        error: 'InvalidRequest',
        message:
          'expected { subject: { did } | { uri, cid }, takedown: { applied, ref? } }; blob subjects are not supported',
      })
      return
    }

    try {
      if (takedown['applied']) {
        const ref = typeof takedown['ref'] === 'string' ? takedown['ref'] : new Date().toISOString()
        await takedowns.takedown(subject, ref)
      } else {
        await takedowns.liftTakedown(subject)
      }
      console.log(
        `[appview] takedown ${takedown['applied'] ? 'applied to' : 'lifted from'} ${subject} by ${caller}`,
      )
      res.status(200).json({ subject: (body as Record<string, unknown>)['subject'], takedown })
    } catch (error) {
      console.error('[appview] updateSubjectStatus failed:', error)
      res.status(500).json({ error: 'InternalServerError', message: 'failed to apply takedown' })
    }
  })
}
