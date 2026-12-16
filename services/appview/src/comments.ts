import { purpose, type Database } from '@openreel/db'
import type { SocialOpenreelVideoDefs } from '@openreel/lexicons'
import type { Kysely } from 'kysely'

import { decodeCursor, encodeCursor } from './cursor.ts'
import { labelSubjects, NO_LABELERS, type AcceptedLabelers } from './labels/views.ts'

export interface CommentsQuery {
  /** AT-URI of the video post. */
  uri: string
  /** A top-level comment on the video: page its replies instead. */
  parent?: string
  limit: number
  cursor?: string
}

export interface CommentsPage {
  comments: SocialOpenreelVideoDefs.CommentView[]
  cursor?: string
}

/** The video, or the parent comment asked for, is not indexed. */
export class CommentsNotFoundError extends Error {}

/**
 * One page of a video's comments: top-level comments newest first, or with
 * `parent` that comment's replies oldest first, so a thread reads top down.
 * Throws {@link CommentsNotFoundError} for a video, or parent, that is not
 * indexed (never was, deleted, or removed by moderation), and for a video a
 * redacting labeler among `accepted` hides. Comments carry the effective
 * labels from `accepted` on the comment or its author; comments a redacting
 * labeler hides are left out after paging, so a page can be short without
 * being the last.
 */
export async function getComments(
  db: Kysely<Database>,
  params: CommentsQuery,
  accepted: AcceptedLabelers = NO_LABELERS,
): Promise<CommentsPage> {
  const after = params.cursor === undefined ? undefined : decodeCursor(params.cursor)

  const video = await purpose('Look up video for comments', () =>
    db
      .selectFrom('video_post')
      .select(['uri', 'cid', 'author_did'])
      .where('uri', '=', params.uri)
      .executeTakeFirst(),
  )
  if (video === undefined) throw new CommentsNotFoundError('video not found')
  if (accepted.redact.size > 0) {
    const { hidden } = await labelSubjects(
      db,
      [{ uri: video.uri, cid: video.cid, authorDid: video.author_did }],
      accepted,
    )
    if (hidden.has(video.uri)) throw new CommentsNotFoundError('video not found')
  }

  const { parent } = params
  if (parent !== undefined) {
    const found = await purpose('Look up parent comment', () =>
      db
        .selectFrom('video_comment')
        .select('uri')
        .where('uri', '=', parent)
        .where('subject_uri', '=', params.uri)
        .where('parent_uri', 'is', null)
        .executeTakeFirst(),
    )
    if (found === undefined) throw new CommentsNotFoundError('comment not found')
  }

  const replies = parent !== undefined
  const direction = replies ? 'asc' : 'desc'
  let query = db
    .selectFrom('video_comment as c')
    .innerJoin('actor as a', 'a.did', 'c.author_did')
    .select([
      'c.uri',
      'c.cid',
      'c.author_did',
      'a.handle',
      'c.record',
      'c.indexed_at',
      'c.sort_at',
      (eb) =>
        eb
          .selectFrom('video_comment as r')
          .select((r) => r.fn.countAll<number>().as('n'))
          .whereRef('r.parent_uri', '=', 'c.uri')
          .as('reply_count'),
    ])
    .orderBy('c.sort_at', direction)
    .orderBy('c.uri', direction)
    .limit(params.limit)
  query =
    parent !== undefined
      ? query.where('c.parent_uri', '=', parent)
      : query.where('c.subject_uri', '=', params.uri).where('c.parent_uri', 'is', null)
  if (after !== undefined) {
    const op = replies ? '>' : '<'
    query = query.where((eb) =>
      eb.or([
        eb('c.sort_at', op, after.sortAt),
        eb.and([eb('c.sort_at', '=', after.sortAt), eb('c.uri', op, after.uri)]),
      ]),
    )
  }

  const rows = await purpose(
    replies ? 'Select replies, oldest first' : 'Select comments, newest first',
    () => query.execute(),
  )
  const { labels, hidden } = await labelSubjects(
    db,
    rows.map((row) => ({ uri: row.uri, cid: row.cid, authorDid: row.author_did })),
    accepted,
  )
  const comments = rows
    .filter((row) => !hidden.has(row.uri))
    .map((row): SocialOpenreelVideoDefs.CommentView => {
      const applied = labels.get(row.uri) ?? []
      return {
        uri: row.uri,
        cid: row.cid,
        author: { did: row.author_did, ...(row.handle === null ? {} : { handle: row.handle }) },
        record: row.record,
        // Replies cannot have replies; only top-level comments carry a count.
        ...(replies ? {} : { replyCount: row.reply_count ?? 0 }),
        indexedAt: row.indexed_at.toISOString(),
        ...(applied.length === 0 ? {} : { labels: applied }),
      }
    })
  const last = rows.at(-1)
  return {
    comments,
    // A short page is the end.
    ...(last !== undefined && rows.length === params.limit
      ? { cursor: encodeCursor(last.sort_at, last.uri) }
      : {}),
  }
}
