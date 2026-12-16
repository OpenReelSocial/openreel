import { ids, type SocialOpenreelVideoComment } from '@openreel/lexicons'

import { isVideoSubject } from './bluesky-post.ts'
import { parseDate, validRecord } from './validate.ts'

/** The columns the indexer derives from a `social.openreel.video.comment` record. */
export interface CommentFields {
  subjectUri: string
  subjectCid: string
  /** The top-level comment a reply belongs to; `null` for a top-level comment. */
  parentUri: string | null
  text: string
  createdAt: Date
}

/**
 * Validates a comment from the firehose against the Lexicon and extracts the
 * indexed columns, or returns `undefined` for a record that does not conform,
 * whose subject is not a video post, or whose parent is not a comment.
 */
export function readComment(json: Record<string, unknown>): CommentFields | undefined {
  const record = validRecord<SocialOpenreelVideoComment.Record>(
    ids.SocialOpenreelVideoComment,
    json,
  )
  if (record === undefined) return undefined
  const createdAt = parseDate(record.createdAt)
  if (createdAt === undefined || !isVideoSubject(record.subject.uri)) return undefined
  if (
    record.parent !== undefined &&
    record.parent.uri.split('/')[3] !== ids.SocialOpenreelVideoComment
  ) {
    return undefined
  }

  return {
    subjectUri: record.subject.uri,
    subjectCid: record.subject.cid,
    parentUri: record.parent?.uri ?? null,
    text: record.text,
    createdAt,
  }
}
