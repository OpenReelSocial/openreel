import { purpose, type Database } from '@openreel/db'
import type { SocialOpenreelVideoDefs } from '@openreel/lexicons'
import type { Kysely } from 'kysely'

import { decodeCursor, encodeCursor } from './cursor.ts'
import { hydratePosts, type BlueskyHydration } from './hydrate.ts'
import { NO_LABELERS, type AcceptedLabelers } from './labels/views.ts'
import { moderationStates } from './moderation-state.ts'

export interface AuthorFeedQuery {
  /** DID or handle. */
  actor: string
  limit: number
  cursor?: string
}

export interface AuthorFeedPage {
  feed: SocialOpenreelVideoDefs.PostView[]
  cursor?: string
}

/**
 * Who asked, when the request carried valid service auth, and whose labels
 * decide screening states. When `viewer` is the account whose feed it is,
 * each view carries its `moderationState`; for anyone else, never.
 */
export interface AuthorFeedViewer {
  viewer: string
  baselineLabeler: string
}

/** A handle the AppView has not seen, so it cannot be turned into a DID. */
export class UnknownActorError extends Error {}

/**
 * One page of an account's playable video posts, newest first by the same
 * `sort_at` the chronological feed uses. Paging happens before hydration, over
 * posts whose media is ready, so every page but the last is full. A DID with
 * nothing indexed (new, or taken down) is an empty feed, not an error.
 * Posts a redacting labeler hides are dropped after paging, so a page can be
 * short without being the last.
 */
export async function getAuthorFeed(
  db: Kysely<Database>,
  params: AuthorFeedQuery,
  mediaPublicUrl: string,
  accepted: AcceptedLabelers = NO_LABELERS,
  bluesky?: BlueskyHydration,
  asViewer?: AuthorFeedViewer,
): Promise<AuthorFeedPage> {
  const after = params.cursor === undefined ? undefined : decodeCursor(params.cursor)
  const did = params.actor.startsWith('did:') ? params.actor : await resolveHandle(db, params.actor)

  let query = db
    .selectFrom('video_post as p')
    .leftJoin('video_media as m', (join) =>
      join.onRef('m.author_did', '=', 'p.author_did').onRef('m.video_cid', '=', 'p.video_cid'),
    )
    .select(['p.uri', 'p.sort_at'])
    .where('p.author_did', '=', did)
    // Bluesky posts (ADR-0015) have no renditions of ours; they play from Bluesky.
    .where((eb) =>
      bluesky === undefined
        ? eb.and([eb('p.source', '=', 'openreel'), eb('m.status', '=', 'ready')])
        : eb.or([
            eb.and([eb('p.source', '=', 'openreel'), eb('m.status', '=', 'ready')]),
            eb('p.source', '=', 'bluesky'),
          ]),
    )
    .orderBy('p.sort_at', 'desc')
    .orderBy('p.uri', 'desc')
    .limit(params.limit)
  if (after !== undefined) {
    query = query.where((eb) =>
      eb.or([
        eb('p.sort_at', '<', after.sortAt),
        eb.and([eb('p.sort_at', '=', after.sortAt), eb('p.uri', '<', after.uri)]),
      ]),
    )
  }

  const rows = await purpose("Select an author's playable posts, newest first", () =>
    query.execute(),
  )
  const feed = await hydratePosts(
    db,
    rows.map((row) => row.uri),
    mediaPublicUrl,
    accepted,
    { bluesky },
  )
  const last = rows.at(-1)
  return {
    feed:
      asViewer?.viewer === did
        ? await withModerationStates(db, feed, asViewer.baselineLabeler)
        : feed,
    // A short page is the end.
    ...(last !== undefined && rows.length === params.limit
      ? { cursor: encodeCursor(last.sort_at, last.uri) }
      : {}),
  }
}

/** The author's own views, each with its screening state (Bluesky posts have none). */
async function withModerationStates(
  db: Kysely<Database>,
  feed: SocialOpenreelVideoDefs.PostView[],
  baselineLabeler: string,
): Promise<SocialOpenreelVideoDefs.PostView[]> {
  const states = await moderationStates(
    db,
    feed.map((view) => view.uri),
    baselineLabeler,
  )
  return feed.map((view) => {
    const moderationState = states.get(view.uri)
    return moderationState === undefined ? view : { ...view, moderationState }
  })
}

async function resolveHandle(db: Kysely<Database>, handle: string): Promise<string> {
  const row = await purpose('Look up actor by handle', () =>
    db
      .selectFrom('actor')
      .select('did')
      .where('handle', '=', handle.toLowerCase())
      .executeTakeFirst(),
  )
  if (row === undefined) throw new UnknownActorError(`unknown handle ${handle}`)
  return row.did
}
