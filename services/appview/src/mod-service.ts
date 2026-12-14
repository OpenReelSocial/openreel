import { purpose, type Database } from '@openreel/db'
import {
  ids,
  lexicons,
  type ComAtprotoAdminDefs,
  type ComAtprotoRepoGetRecord,
} from '@openreel/lexicons'
import {
  AuthError,
  bearerToken,
  serviceIssuers,
  verifyServiceAuth,
  type SigningKeyResolver,
} from '@openreel/service-core'
import type { Express, Request, Response } from 'express'
import type { Kysely } from 'kysely'

import {
  BLUESKY_POST_COLLECTION,
  COMMENT_COLLECTION,
  VIDEO_POST_COLLECTION,
} from './indexer/indexer.ts'

/**
 * The moderation service's view of the AppView (ADR-0009): Ozone reads the
 * accounts and records it is shown reports about, and pushes takedowns,
 * calling with AT Protocol service auth. Only issuers in `MOD_SERVICE_DIDS`
 * are accepted, and only with a token addressed to this AppView's DID
 * (`APPVIEW_DID`) and scoped to the method called.
 */
export class ModServiceAuth {
  readonly #audience: string
  readonly #acceptIssuer: (iss: string) => boolean
  readonly #keys: SigningKeyResolver

  constructor(options: { audience: string; serviceDids: string[]; keys: SigningKeyResolver }) {
    if (options.serviceDids.length === 0) throw new Error('no moderation service DIDs configured')
    this.#audience = options.audience
    this.#acceptIssuer = serviceIssuers(options.serviceDids)
    this.#keys = options.keys
  }

  /**
   * Verifies the request's bearer token for method `lxm` and returns the
   * issuer. Throws `AuthError` (answer 401) for anything else, including no
   * token at all.
   */
  async verify(authorization: string | undefined, lxm: string): Promise<string> {
    const token = bearerToken(authorization)
    if (token === undefined) throw new AuthError('AuthMissing', 'service auth required')
    return verifyServiceAuth(token, {
      audience: this.#audience,
      lxm,
      keys: this.#keys,
      acceptIssuer: this.#acceptIssuer,
    })
  }
}

/** Ozone asks about one page of subjects at a time; this bounds a single query. */
const MAX_DIDS = 250

/** Handle syntax (atproto spec); anything else is reported as `handle.invalid`. */
const HANDLE =
  /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/

function xrpcError(res: Response, status: number, error: string, message: string): void {
  res.status(status).json({ error, message })
}

/**
 * Runs the service-auth check for `lxm`, answering the request itself when it
 * fails. Returns the issuer, or `undefined` if the request was answered.
 */
async function authorize(
  req: Request,
  res: Response,
  auth: ModServiceAuth | undefined,
  lxm: string,
): Promise<string | undefined> {
  if (auth === undefined) {
    xrpcError(res, 501, 'MethodNotImplemented', 'moderation service auth is not configured')
    return undefined
  }
  try {
    return await auth.verify(req.get('authorization'), lxm)
  } catch (error) {
    if (error instanceof AuthError) {
      xrpcError(res, 401, error.error, error.message)
      return undefined
    }
    console.error('[appview] service auth failed:', error)
    xrpcError(res, 500, 'InternalServerError', 'failed to verify service auth')
    return undefined
  }
}

function stringList(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value]
  return values.filter((v): v is string => typeof v === 'string')
}

async function getAccountInfos(
  db: Kysely<Database>,
  dids: string[],
): Promise<ComAtprotoAdminDefs.AccountView[]> {
  const rows = await purpose('Look up accounts for the moderation service', () =>
    db
      .selectFrom('actor')
      .select(['did', 'handle', 'indexed_at'])
      .where('did', 'in', [...new Set(dids)])
      .execute(),
  )
  return rows.map((row) => ({
    did: row.did,
    handle: row.handle !== null && HANDLE.test(row.handle) ? row.handle : 'handle.invalid',
    indexedAt: row.indexed_at.toISOString(),
  }))
}

class RecordNotFoundError extends Error {}

async function getRecord(
  db: Kysely<Database>,
  params: ComAtprotoRepoGetRecord.QueryParams,
): Promise<ComAtprotoRepoGetRecord.OutputSchema> {
  let did = params.repo
  if (!did.startsWith('did:')) {
    const actor = await purpose('Look up actor by handle', () =>
      db
        .selectFrom('actor')
        .select('did')
        .where('handle', '=', params.repo.toLowerCase())
        .executeTakeFirst(),
    )
    if (actor === undefined) throw new RecordNotFoundError()
    did = actor.did
  }
  const uri = `at://${did}/${params.collection}/${params.rkey}`

  // Only posts and comments are stored whole; for anything else the
  // moderation service falls back to the author's PDS.
  let row: { cid: string; record: Record<string, unknown> | null } | undefined
  // Bluesky video posts (ADR-0015) are in video_post too; their PDS is in the
  // public PLC directory, which Ozone may not resolve.
  if (
    params.collection === VIDEO_POST_COLLECTION ||
    params.collection === BLUESKY_POST_COLLECTION
  ) {
    row = await purpose('Look up post for the moderation service', () =>
      db
        .selectFrom('video_post')
        .select(['cid', 'record'])
        .where('uri', '=', uri)
        .executeTakeFirst(),
    )
  } else if (params.collection === COMMENT_COLLECTION) {
    row = await purpose('Look up comment for the moderation service', () =>
      db
        .selectFrom('video_comment')
        .select(['cid', 'record'])
        .where('uri', '=', uri)
        .executeTakeFirst(),
    )
  }
  if (row?.record == null || (params.cid !== undefined && params.cid !== row.cid)) {
    throw new RecordNotFoundError()
  }
  return { uri, cid: row.cid, value: row.record }
}

/**
 * Mounts the read methods the moderation service needs (ADR-0009):
 *
 * - `com.atproto.admin.getAccountInfos`: the accounts the index knows of.
 *   Unknown DIDs are left out, and handles that do not resolve are
 *   `handle.invalid`.
 * - `com.atproto.repo.getRecord`: an indexed post or comment as it was
 *   indexed, or `RecordNotFound` (also for taken-down records, which the index
 *   no longer holds), so Ozone falls back to the author's PDS.
 *
 * Both answer only the listed moderation services. The records are public on
 * their PDSs, but this is not offered as a general read API.
 */
export function mountModService(
  app: Express,
  db: Kysely<Database>,
  auth: ModServiceAuth | undefined,
): void {
  app.get(`/xrpc/${ids.ComAtprotoAdminGetAccountInfos}`, async (req: Request, res: Response) => {
    if ((await authorize(req, res, auth, ids.ComAtprotoAdminGetAccountInfos)) === undefined) return

    let dids: string[]
    try {
      ;({ dids } = lexicons.assertValidXrpcParams(ids.ComAtprotoAdminGetAccountInfos, {
        dids: stringList(req.query['dids']),
      }) as { dids: string[] })
    } catch (error) {
      xrpcError(res, 400, 'InvalidRequest', (error as Error).message)
      return
    }
    if (dids.length > MAX_DIDS) {
      xrpcError(res, 400, 'InvalidRequest', `at most ${MAX_DIDS} dids per request`)
      return
    }

    try {
      res.status(200).json({ infos: dids.length === 0 ? [] : await getAccountInfos(db, dids) })
    } catch (error) {
      console.error('[appview] getAccountInfos failed:', error)
      xrpcError(res, 500, 'InternalServerError', 'failed to load accounts')
    }
  })

  app.get(`/xrpc/${ids.ComAtprotoRepoGetRecord}`, async (req: Request, res: Response) => {
    if ((await authorize(req, res, auth, ids.ComAtprotoRepoGetRecord)) === undefined) return

    let params: ComAtprotoRepoGetRecord.QueryParams
    try {
      const raw: Record<string, unknown> = {}
      for (const name of ['repo', 'collection', 'rkey', 'cid']) {
        const value = req.query[name]
        if (typeof value === 'string') raw[name] = value
      }
      params = lexicons.assertValidXrpcParams(
        ids.ComAtprotoRepoGetRecord,
        raw,
      ) as ComAtprotoRepoGetRecord.QueryParams
    } catch (error) {
      xrpcError(res, 400, 'InvalidRequest', (error as Error).message)
      return
    }

    try {
      res.status(200).json(await getRecord(db, params))
    } catch (error) {
      if (error instanceof RecordNotFoundError) {
        // 400 with this error name, as upstream services answer it.
        xrpcError(res, 400, 'RecordNotFound', 'record not found in the index')
        return
      }
      console.error('[appview] getRecord failed:', error)
      xrpcError(res, 500, 'InternalServerError', 'failed to load record')
    }
  })
}
