// The example's one feed: recent videos no longer than a set length, newest
// first. It needs no database. Candidates come from an AppView's public
// Latest feed (social.openreel.feed.getFeed), which any generator can read.
// A real generator would more likely index the firehose itself; the shape of
// the answer (a ranked list of post URIs) is the same either way.

import type { ExampleFeed } from './generator.ts'

export interface ShortClipsOptions {
  /** Base URL of an AppView, e.g. `https://dev.openreel.social/appview`. */
  appviewUrl: string
  /** Longest video the feed includes, in milliseconds. */
  maxDurationMs: number
  /** Latest pages to read per refresh (up to 100 posts each). */
  pages?: number
  /** How long to reuse a candidate list before reading Latest again. */
  cacheMs?: number
  /** Swaps `fetch` for tests. */
  fetch?: typeof fetch
}

/** The fields of `social.openreel.video.defs#postView` this feed reads. */
interface PostView {
  uri: string
  durationMs?: number
}

export function shortClipsFeed(options: ShortClipsOptions): ExampleFeed {
  const doFetch = options.fetch ?? fetch
  const pages = options.pages ?? 3
  const cacheMs = options.cacheMs ?? 60_000
  let cached: { at: number; posts: Promise<string[]> } | undefined

  async function load(): Promise<string[]> {
    const posts: string[] = []
    let cursor: string | undefined
    for (let i = 0; i < pages; i++) {
      const url = new URL(`${options.appviewUrl}/xrpc/social.openreel.feed.getFeed`)
      url.searchParams.set('limit', '100')
      if (cursor !== undefined) url.searchParams.set('cursor', cursor)
      const res = await doFetch(url, { signal: AbortSignal.timeout(4_000) })
      if (!res.ok) throw new Error(`AppView getFeed returned HTTP ${res.status}`)
      const body = (await res.json()) as { feed?: PostView[]; cursor?: string }
      for (const post of body.feed ?? []) {
        // The AppView measured the duration when it transcoded the video.
        if (post.durationMs !== undefined && post.durationMs <= options.maxDurationMs) {
          posts.push(post.uri)
        }
      }
      if (body.cursor === undefined) break
      cursor = body.cursor
    }
    return posts
  }

  const seconds = Math.round(options.maxDurationMs / 1000)
  return {
    rkey: 'short-clips',
    displayName: 'Short clips',
    description: `Recent videos up to ${seconds} seconds long, newest first. An example third-party feed.`,
    rankingCriteria: 'chronological',
    posts() {
      const now = Date.now()
      if (cached === undefined || now - cached.at > cacheMs) {
        const posts = load()
        cached = { at: now, posts }
        // Do not keep a failed refresh: try again on the next request.
        posts.catch(() => {
          if (cached?.posts === posts) cached = undefined
        })
      }
      return cached.posts
    },
  }
}
