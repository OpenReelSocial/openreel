import { traceRequests, type Database } from '@openreel/db'
import { ids, lexicons, type SocialOpenreelFeedDefs } from '@openreel/lexicons'
import {
  AuthError,
  bearerToken,
  createServiceApp,
  verifyServiceAuth,
  type SigningKeyResolver,
} from '@openreel/service-core'
import type { Express, Request, Response } from 'express'
import type { Kysely } from 'kysely'

import { buildFeeds } from './build.ts'
import { viewerRecords, type FeedDefinition } from './config.ts'
import { InvalidCursorError, ViewerRequiredError, type Feed, type LabelPolicy } from './feeds.ts'

export const SERVICE_NAME = 'feedgen'
export const DEFAULT_PORT = 3002

const GENERATOR_COLLECTION = 'social.openreel.feed.generator'

export interface FeedgenDeps {
  db: Kysely<Database>
  /** The feeds file's contents; see `loadFeeds`. */
  feeds: FeedDefinition[]
  /**
   * Authority of the feed URIs this generator advertises. Must match the
   * AppView's DEFAULT_FEED_URI so its default feed is one listed here.
   */
  publisher: string
  /**
   * This generator's service DID: the audience a viewer's service-auth token
   * must name, advertised to clients as each feed's `did`.
   */
  serviceDid: string
  /** Resolves a token issuer's signing key (from its DID document). */
  keys: SigningKeyResolver
  /** How the baseline labeler's labels shape discovery feeds; none by default. */
  labels?: LabelPolicy
}

function xrpcError(res: Response, status: number, error: string, message: string): void {
  res.status(status).json({ error, message })
}

/**
 * Feeds are matched on the generator record's collection and rkey. The
 * publishing account is not checked yet: no generator record has been
 * published, so there is no DID to pin to.
 */
function feedFor(feeds: Record<string, Feed>, feedUri: string): Feed | undefined {
  const [, , , collection, rkey] = feedUri.split('/')
  if (collection !== GENERATOR_COLLECTION || rkey === undefined) return undefined
  return Object.hasOwn(feeds, rkey) ? feeds[rkey] : undefined
}

/**
 * What clients are shown about a feed: its URI, method, weights in basis
 * points, and which of the viewer's record collections it reads.
 */
export function generatorView(
  def: FeedDefinition,
  publisher: string,
  serviceDid: string,
): SocialOpenreelFeedDefs.GeneratorView {
  const records = viewerRecords(def.ranking)
  return {
    uri: `at://${publisher}/${GENERATOR_COLLECTION}/${def.id}`,
    did: serviceDid,
    displayName: def.displayName,
    ...(def.description === undefined ? {} : { description: def.description }),
    rankingCriteria: def.rankingCriteria,
    ...(def.ranking.type === 'weighted'
      ? {
          weights: def.ranking.weights.map((w) => ({
            signal: w.signal,
            weightBps: Math.round(w.weight * 10_000),
            ...(w.halfLifeHours === undefined ? {} : { halfLifeHours: w.halfLifeHours }),
          })),
        }
      : {}),
    ...(records.length === 0 ? {} : { viewerRecords: records }),
  }
}

/** Builds the feed generator: ranked post URIs only; the AppView hydrates them. */
export function createApp(deps: FeedgenDeps): Express {
  const app = createServiceApp(SERVICE_NAME)
  app.use(traceRequests())
  const feeds = buildFeeds(deps.feeds, deps.labels)
  const views = deps.feeds.map((def) => generatorView(def, deps.publisher, deps.serviceDid))

  app.get(
    `/xrpc/${ids.SocialOpenreelFeedDescribeFeedGenerator}`,
    (_req: Request, res: Response) => {
      res.status(200).json({ feeds: views })
    },
  )

  app.get(`/xrpc/${ids.SocialOpenreelFeedGetFeedSkeleton}`, async (req: Request, res: Response) => {
    const raw: Record<string, unknown> = {}
    for (const name of ['feed', 'cursor', 'limit']) {
      const value = req.query[name]
      if (typeof value === 'string') {
        raw[name] = name === 'limit' && /^\d+$/.test(value) ? Number(value) : value
      }
    }

    let params: { feed: string; limit?: number; cursor?: string }
    try {
      params = lexicons.assertValidXrpcParams(ids.SocialOpenreelFeedGetFeedSkeleton, raw) as {
        feed: string
        limit?: number
        cursor?: string
      }
    } catch (error) {
      xrpcError(res, 400, 'InvalidRequest', (error as Error).message)
      return
    }

    const feed = feedFor(feeds, params.feed)
    if (feed === undefined) {
      xrpcError(res, 400, 'UnknownFeed', `unknown feed: ${params.feed}`)
      return
    }

    // Anonymous requests are fine for feeds that do not depend on the viewer;
    // a token that is present must verify.
    let viewer: string | undefined
    try {
      const token = bearerToken(req.headers.authorization)
      if (token !== undefined) {
        viewer = await verifyServiceAuth(token, {
          audience: deps.serviceDid,
          lxm: ids.SocialOpenreelFeedGetFeedSkeleton,
          keys: deps.keys,
        })
      }
    } catch (error) {
      if (error instanceof AuthError) {
        xrpcError(res, 401, error.error, error.message)
        return
      }
      throw error
    }

    try {
      res.status(200).json(await feed.page(deps.db, params.limit ?? 30, params.cursor, viewer))
    } catch (error) {
      if (error instanceof InvalidCursorError) {
        xrpcError(res, 400, 'InvalidRequest', error.message)
        return
      }
      if (error instanceof ViewerRequiredError) {
        xrpcError(res, 401, 'AuthenticationRequired', error.message)
        return
      }
      console.error('[feedgen] getFeedSkeleton failed:', error)
      xrpcError(res, 500, 'InternalServerError', 'failed to build feed')
    }
  })

  return app
}
