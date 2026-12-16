import { ids, type SocialOpenreelEngagementWatchEvent } from '@openreel/lexicons'

import { isVideoSubject } from './bluesky-post.ts'
import { parseDate, validRecord } from './validate.ts'

/** The columns the indexer derives from a `social.openreel.engagement.watchEvent` record. */
export interface WatchEventFields {
  subjectUri: string
  subjectCid: string
  watchDurationMs: number
  /** Fraction of the video watched, capped at 1 when rewatches push it past. */
  completionRate: number
  soundEnabled: boolean | null
  rewatchCount: number | null
  createdAt: Date
}

/**
 * Validates a watch event from the firehose against the Lexicon and extracts
 * the indexed columns, or returns `undefined` for a record that does not
 * conform, or whose subject is not a video post.
 */
export function readWatchEvent(json: Record<string, unknown>): WatchEventFields | undefined {
  const record = validRecord<SocialOpenreelEngagementWatchEvent.Record>(
    ids.SocialOpenreelEngagementWatchEvent,
    json,
  )
  if (record === undefined) return undefined
  const createdAt = parseDate(record.createdAt)
  if (createdAt === undefined || !isVideoSubject(record.subject.uri)) return undefined

  return {
    subjectUri: record.subject.uri,
    subjectCid: record.subject.cid,
    watchDurationMs: record.watchDurationMs,
    completionRate: Math.min(1, record.watchDurationMs / record.videoDurationMs),
    soundEnabled: record.soundEnabled ?? null,
    rewatchCount: record.rewatchCount ?? null,
    createdAt,
  }
}
