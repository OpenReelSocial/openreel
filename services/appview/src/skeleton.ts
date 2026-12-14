import { traceHeaders, traceStep } from '@openreel/db'
import type { SocialOpenreelFeedDefs, SocialOpenreelFeedGetFeedSkeleton } from '@openreel/lexicons'

/** An XRPC error from the feed generator, relayed to the AppView's caller. */
export class SkeletonError extends Error {
  readonly status: number
  readonly error: string

  constructor(status: number, error: string, message: string) {
    super(message)
    this.status = status
    this.error = error
  }
}

/** Per-request context for a skeleton fetch. */
export interface SkeletonRequest {
  /**
   * The viewer's `Authorization` header (a service-auth token whose audience
   * is the generator), passed through untouched. Only our own generator
   * receives it; see `RoutingSkeletonSource`.
   */
  authorization?: string | undefined
}

export interface SkeletonSource {
  getFeedSkeleton(
    params: SocialOpenreelFeedGetFeedSkeleton.QueryParams,
    request?: SkeletonRequest,
  ): Promise<SocialOpenreelFeedGetFeedSkeleton.OutputSchema>
  /** The generator's feeds, from `social.openreel.feed.describeFeedGenerator`. */
  describeFeeds(): Promise<SocialOpenreelFeedDefs.GeneratorView[]>
}

/**
 * `fetch`, with a generator that cannot be reached (refused, reset, timed out)
 * reported as the AppView's upstream failure rather than an internal error.
 */
async function reach(url: string | URL, init: RequestInit): Promise<globalThis.Response> {
  try {
    return await fetch(url, init)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new SkeletonError(502, 'UpstreamFailure', `feed generator unreachable: ${message}`)
  }
}

/** Calls a feed generator's `social.openreel.feed.getFeedSkeleton` over HTTP. */
export class HttpSkeletonSource implements SkeletonSource {
  readonly #baseUrl: string

  constructor(baseUrl: string) {
    this.#baseUrl = baseUrl
  }

  async describeFeeds(): Promise<SocialOpenreelFeedDefs.GeneratorView[]> {
    const path = '/xrpc/social.openreel.feed.describeFeedGenerator'
    const res = await traceStep(
      'Describe feed generator',
      { kind: 'call', target: 'feedgen', method: 'GET', path },
      async (note) => {
        const res = await reach(`${this.#baseUrl}${path}`, {
          headers: traceHeaders(),
          signal: AbortSignal.timeout(5_000),
        })
        note({ status: res.status })
        return res
      },
    )
    if (!res.ok) {
      throw new SkeletonError(502, 'UpstreamFailure', `feed generator returned HTTP ${res.status}`)
    }
    const body = (await res.json()) as { feeds?: SocialOpenreelFeedDefs.GeneratorView[] }
    return body.feeds ?? []
  }

  async getFeedSkeleton(
    params: SocialOpenreelFeedGetFeedSkeleton.QueryParams,
    request: SkeletonRequest = {},
  ): Promise<SocialOpenreelFeedGetFeedSkeleton.OutputSchema> {
    const url = new URL(`${this.#baseUrl}/xrpc/social.openreel.feed.getFeedSkeleton`)
    url.searchParams.set('feed', params.feed)
    if (params.limit !== undefined) url.searchParams.set('limit', String(params.limit))
    if (params.cursor !== undefined) url.searchParams.set('cursor', params.cursor)

    const res = await traceStep(
      'Fetch feed skeleton from feed generator',
      { kind: 'call', target: 'feedgen', method: 'GET', path: url.pathname + url.search },
      async (note) => {
        const res = await reach(url, {
          headers: {
            ...traceHeaders(),
            ...(request.authorization === undefined
              ? {}
              : { authorization: request.authorization }),
          },
          signal: AbortSignal.timeout(5_000),
        })
        note({ status: res.status })
        return res
      },
    )
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
      // Client errors (UnknownFeed, bad cursor) pass through; anything else is
      // the generator failing, which is the AppView's upstream problem.
      if (res.status >= 400 && res.status < 500 && typeof body['error'] === 'string') {
        const message = typeof body['message'] === 'string' ? body['message'] : body['error']
        // A rejected or missing viewer token stays a 401, so the client knows to sign in.
        throw new SkeletonError(res.status === 401 ? 401 : 400, body['error'], message)
      }
      throw new SkeletonError(502, 'UpstreamFailure', `feed generator returned HTTP ${res.status}`)
    }
    return body as unknown as SocialOpenreelFeedGetFeedSkeleton.OutputSchema
  }
}
