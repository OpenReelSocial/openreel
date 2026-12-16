import { ids, type SocialOpenreelEngagementLike } from '@openreel/lexicons'

import { isVideoSubject } from './bluesky-post.ts'
import { parseDate, validRecord } from './validate.ts'

/** The columns the indexer derives from a `social.openreel.engagement.like` record. */
export interface LikeFields {
  subjectUri: string
  subjectCid: string
  createdAt: Date
}

/**
 * Validates a like from the firehose against the Lexicon and extracts the
 * indexed columns, or returns `undefined` for a record that does not conform,
 * or whose subject is not a video post.
 */
export function readLike(json: Record<string, unknown>): LikeFields | undefined {
  const record = validRecord<SocialOpenreelEngagementLike.Record>(
    ids.SocialOpenreelEngagementLike,
    json,
  )
  if (record === undefined) return undefined
  const createdAt = parseDate(record.createdAt)
  if (createdAt === undefined || !isVideoSubject(record.subject.uri)) return undefined

  return { subjectUri: record.subject.uri, subjectCid: record.subject.cid, createdAt }
}
