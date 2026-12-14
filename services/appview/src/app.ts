import { traceRequests, type Database } from '@openreel/db'
import { ids, lexicons } from '@openreel/lexicons'
import { AuthError, createServiceApp } from '@openreel/service-core'
import type { Express, Request, Response } from 'express'
import type { Kysely } from 'kysely'

import { mountAdmin, type Takedowns } from './admin.ts'
import { getAuthorFeed, UnknownActorError } from './author-feed.ts'
import { CommentsNotFoundError, getComments } from './comments.ts'
import { InvalidCursorError } from './cursor.ts'
import { getProfile, getRelationships, ProfileNotFoundError } from './graph.ts'
import { hydratePosts, type BlueskyHydration } from './hydrate.ts'
import { mountModService, type ModServiceAuth } from './mod-service.ts'
import { acceptLabelers } from './labels/views.ts'
import { moderationStates, uriAuthor } from './moderation-state.ts'
import { SkeletonError, type SkeletonSource } from './skeleton.ts'
import type { ViewerAuth } from './viewer-auth.ts'

export const SERVICE_NAME = 'appview'
export const DEFAULT_PORT = 3001

export interface AppViewDeps {
  db: Kysely<Database>
  skeleton: SkeletonSource
  defaultFeedUri: string
  mediaPublicUrl: string
  /** Applies takedowns from `com.atproto.admin.updateSubjectStatus`. */
  takedowns?: Takedowns
  /** Password for the admin method (Basic auth). */
  adminPassword?: string
  /**
   * Verifies the moderation service's service auth (ADR-0009), for the
   * `com.atproto.*` methods it calls; without it they are not offered.
   */
  modService?: ModServiceAuth
  /**
   * Labelers whose labels the AppView stores (`LABELERS`); only these can be
   * accepted with `atproto-accept-labelers`. None: no labels are attached.
   */
  labelers?: ReadonlySet<string>
  /** Serve Bluesky video posts (ADR-0015); without it they are left out of every response. */
  bluesky?: BlueskyHydration
  /**
   * Verifies accounts' service auth addressed to this AppView (`APPVIEW_DID`).
   * With `baselineLabeler`, authors are shown their own posts' screening
   * state; without either, nobody is.
   */
  viewerAuth?: ViewerAuth
  /** The labeler whose labels decide screening states (`BASELINE_LABELER`). */
  baselineLabeler?: string
}

function xrpcError(res: Response, status: number, error: string, message: string): void {
  res.status(status).json({ error, message })
}

/**
 * Query-string values arrive as strings; coerce the integer ones before
 * validating. Array parameters (`arrays`) are repeated keys (`others=a&others=b`)
 * and are always passed as arrays, even with one value.
 */
function readParams(req: Request, names: string[], arrays: string[] = []): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  for (const name of names) {
    const value = req.query[name]
    if (arrays.includes(name)) {
      const values = Array.isArray(value) ? value : [value]
      const strings = values.filter((v): v is string => typeof v === 'string')
      if (strings.length > 0) params[name] = strings
      continue
    }
    if (typeof value !== 'string') continue
    params[name] = name === 'limit' && /^\d+$/.test(value) ? Number(value) : value
  }
  return params
}

/** Builds the AppView application: firehose-indexed reads over XRPC. */
export function createApp(deps: AppViewDeps): Express {
  const app = createServiceApp(SERVICE_NAME)
  app.use(traceRequests())
  const labelers = deps.labelers ?? new Set<string>()

  app.get(`/xrpc/${ids.SocialOpenreelFeedGetFeed}`, async (req: Request, res: Response) => {
    let params: { feed?: string; limit?: number; cursor?: string }
    try {
      params = lexicons.assertValidXrpcParams(
        ids.SocialOpenreelFeedGetFeed,
        readParams(req, ['feed', 'cursor', 'limit']),
      ) as {
        feed?: string
        limit?: number
        cursor?: string
      }
    } catch (error) {
      xrpcError(res, 400, 'InvalidRequest', (error as Error).message)
      return
    }

    try {
      const skeleton = await deps.skeleton.getFeedSkeleton(
        {
          feed: params.feed ?? deps.defaultFeedUri,
          limit: params.limit ?? 30,
          ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
        },
        // Not verified here: the AppView is not the token's audience. The
        // generator verifies it.
        { authorization: req.headers.authorization },
      )
      const feed = await hydratePosts(
        deps.db,
        skeleton.feed.map((item) => item.post),
        deps.mediaPublicUrl,
        acceptLabelers(req, res, labelers),
        // Unlisted posts are on the author feed only, whatever the generator returns.
        { listedOnly: true, bluesky: deps.bluesky },
      )
      res.status(200).json({
        feed,
        ...(skeleton.cursor === undefined ? {} : { cursor: skeleton.cursor }),
      })
    } catch (error) {
      if (error instanceof SkeletonError) {
        xrpcError(res, error.status, error.error, error.message)
        return
      }
      console.error('[appview] getFeed failed:', error)
      xrpcError(res, 500, 'InternalServerError', 'failed to load feed')
    }
  })

  app.get(
    `/xrpc/${ids.SocialOpenreelFeedGetSuggestedFeeds}`,
    async (_req: Request, res: Response) => {
      try {
        const feeds = await deps.skeleton.describeFeeds()
        // The default feed leads, so a client that shows the first tab selected
        // starts where getFeed without a `feed` parameter would.
        const index = feeds.findIndex((feed) => feed.uri === deps.defaultFeedUri)
        if (index > 0) feeds.unshift(...feeds.splice(index, 1))
        res.status(200).json({ feeds })
      } catch (error) {
        if (error instanceof SkeletonError) {
          xrpcError(res, error.status, error.error, error.message)
          return
        }
        console.error('[appview] getSuggestedFeeds failed:', error)
        xrpcError(res, 500, 'InternalServerError', 'failed to list feeds')
      }
    },
  )

  const screening =
    deps.viewerAuth === undefined || deps.baselineLabeler === undefined
      ? undefined
      : { auth: deps.viewerAuth, baselineLabeler: deps.baselineLabeler }

  /**
   * The requesting account for method `lxm`, or `undefined` for an anonymous
   * request; `null` when it has answered the request itself (401 for a token
   * that does not verify). Responses that depend on it must not be shared by
   * caches.
   */
  async function viewerOf(
    req: Request,
    res: Response,
    auth: ViewerAuth,
    lxm: string,
  ): Promise<string | undefined | null> {
    res.vary('Authorization')
    try {
      const viewer = await auth.viewer(req.get('authorization'), lxm)
      if (viewer !== undefined) res.setHeader('Cache-Control', 'private, no-store')
      return viewer
    } catch (error) {
      if (error instanceof AuthError) {
        xrpcError(res, 401, error.error, error.message)
        return null
      }
      throw error
    }
  }

  app.get(`/xrpc/${ids.SocialOpenreelFeedGetAuthorFeed}`, async (req: Request, res: Response) => {
    let params: { actor: string; limit?: number; cursor?: string }
    try {
      params = lexicons.assertValidXrpcParams(
        ids.SocialOpenreelFeedGetAuthorFeed,
        readParams(req, ['actor', 'cursor', 'limit']),
      ) as { actor: string; limit?: number; cursor?: string }
    } catch (error) {
      xrpcError(res, 400, 'InvalidRequest', (error as Error).message)
      return
    }

    try {
      // Anonymous is the norm; a signed-in author also gets screening states.
      // Without screening configured the header is ignored, as before.
      let viewer: string | undefined
      if (screening !== undefined) {
        const found = await viewerOf(req, res, screening.auth, ids.SocialOpenreelFeedGetAuthorFeed)
        if (found === null) return
        viewer = found
      }
      const page = await getAuthorFeed(
        deps.db,
        {
          actor: params.actor,
          limit: params.limit ?? 30,
          ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
        },
        deps.mediaPublicUrl,
        acceptLabelers(req, res, labelers),
        deps.bluesky,
        viewer === undefined || screening === undefined
          ? undefined
          : { viewer, baselineLabeler: screening.baselineLabeler },
      )
      res.status(200).json(page)
    } catch (error) {
      if (error instanceof UnknownActorError) {
        xrpcError(res, 404, 'NotFound', error.message)
        return
      }
      if (error instanceof InvalidCursorError) {
        xrpcError(res, 400, 'InvalidRequest', error.message)
        return
      }
      console.error('[appview] getAuthorFeed failed:', error)
      xrpcError(res, 500, 'InternalServerError', 'failed to load author feed')
    }
  })

  app.get(
    `/xrpc/${ids.SocialOpenreelVideoGetModerationStates}`,
    async (req: Request, res: Response) => {
      if (screening === undefined) {
        xrpcError(res, 501, 'MethodNotImplemented', 'this AppView does not screen posts')
        return
      }
      let params: { uris: string[] }
      try {
        params = lexicons.assertValidXrpcParams(
          ids.SocialOpenreelVideoGetModerationStates,
          readParams(req, ['uris'], ['uris']),
        ) as { uris: string[] }
      } catch (error) {
        xrpcError(res, 400, 'InvalidRequest', (error as Error).message)
        return
      }

      try {
        const viewer = await viewerOf(
          req,
          res,
          screening.auth,
          ids.SocialOpenreelVideoGetModerationStates,
        )
        if (viewer === null) return
        if (viewer === undefined) {
          xrpcError(res, 401, 'AuthenticationRequired', 'service auth from your PDS is required')
          return
        }
        // Only the requester's own posts; anyone else's are left out silently.
        const own = [...new Set(params.uris)].filter((uri) => uriAuthor(uri) === viewer)
        const states = await moderationStates(deps.db, own, screening.baselineLabeler)
        res.status(200).json({
          states: own.flatMap((uri) => {
            const state = states.get(uri)
            return state === undefined ? [] : [{ uri, state }]
          }),
        })
      } catch (error) {
        console.error('[appview] getModerationStates failed:', error)
        xrpcError(res, 500, 'InternalServerError', 'failed to load moderation states')
      }
    },
  )

  app.get(`/xrpc/${ids.SocialOpenreelVideoGetComments}`, async (req: Request, res: Response) => {
    let params: { uri: string; parent?: string; limit?: number; cursor?: string }
    try {
      params = lexicons.assertValidXrpcParams(
        ids.SocialOpenreelVideoGetComments,
        readParams(req, ['uri', 'parent', 'cursor', 'limit']),
      ) as { uri: string; parent?: string; limit?: number; cursor?: string }
    } catch (error) {
      xrpcError(res, 400, 'InvalidRequest', (error as Error).message)
      return
    }

    try {
      const page = await getComments(
        deps.db,
        {
          uri: params.uri,
          limit: params.limit ?? 30,
          ...(params.parent === undefined ? {} : { parent: params.parent }),
          ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
        },
        acceptLabelers(req, res, labelers),
      )
      res.status(200).json(page)
    } catch (error) {
      if (error instanceof CommentsNotFoundError) {
        xrpcError(res, 404, 'NotFound', error.message)
        return
      }
      if (error instanceof InvalidCursorError) {
        xrpcError(res, 400, 'InvalidRequest', error.message)
        return
      }
      console.error('[appview] getComments failed:', error)
      xrpcError(res, 500, 'InternalServerError', 'failed to load comments')
    }
  })

  app.get(`/xrpc/${ids.SocialOpenreelActorGetProfile}`, async (req: Request, res: Response) => {
    let params: { actor: string }
    try {
      params = lexicons.assertValidXrpcParams(
        ids.SocialOpenreelActorGetProfile,
        readParams(req, ['actor']),
      ) as { actor: string }
    } catch (error) {
      xrpcError(res, 400, 'InvalidRequest', (error as Error).message)
      return
    }

    try {
      res.status(200).json(await getProfile(deps.db, params.actor))
    } catch (error) {
      if (error instanceof ProfileNotFoundError) {
        xrpcError(res, 404, 'NotFound', error.message)
        return
      }
      console.error('[appview] getProfile failed:', error)
      xrpcError(res, 500, 'InternalServerError', 'failed to load profile')
    }
  })

  app.get(
    `/xrpc/${ids.SocialOpenreelGraphGetRelationships}`,
    async (req: Request, res: Response) => {
      let params: { actor: string; others?: string[] }
      try {
        params = lexicons.assertValidXrpcParams(
          ids.SocialOpenreelGraphGetRelationships,
          readParams(req, ['actor', 'others'], ['others']),
        ) as { actor: string; others?: string[] }
      } catch (error) {
        xrpcError(res, 400, 'InvalidRequest', (error as Error).message)
        return
      }

      try {
        res.status(200).json(await getRelationships(deps.db, params.actor, params.others ?? []))
      } catch (error) {
        if (error instanceof ProfileNotFoundError) {
          xrpcError(res, 404, 'NotFound', error.message)
          return
        }
        console.error('[appview] getRelationships failed:', error)
        xrpcError(res, 500, 'InternalServerError', 'failed to load relationships')
      }
    },
  )

  mountModService(app, deps.db, deps.modService)
  if (deps.takedowns !== undefined) {
    mountAdmin(app, deps.takedowns, { password: deps.adminPassword, modService: deps.modService })
  }

  return app
}
