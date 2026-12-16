import { ids, type SocialOpenreelVideoPost } from '@openreel/lexicons'

import { parseDate, validRecord } from './validate.ts'

/** The columns the indexer derives from a `social.openreel.video.post` record. */
export interface VideoPostFields {
  caption: string | null
  durationMs: number
  videoCid: string
  thumbnailCid: string | null
  aspectWidth: number | null
  aspectHeight: number | null
  createdAt: Date
  /** `visibility` as written; `'public'` when the record has none. */
  visibility: string
}

/**
 * Validates a record from the firehose against the Lexicon and extracts the
 * indexed columns, or returns `undefined` for a record that does not conform.
 */
export function readVideoPost(json: Record<string, unknown>): VideoPostFields | undefined {
  const record = validRecord<SocialOpenreelVideoPost.Record>(ids.SocialOpenreelVideoPost, json)
  if (record === undefined) return undefined
  const createdAt = parseDate(record.createdAt)
  if (createdAt === undefined) return undefined

  return {
    caption: record.caption ?? null,
    durationMs: record.durationMs,
    videoCid: record.video.ref.toString(),
    thumbnailCid: record.thumbnail?.ref.toString() ?? null,
    aspectWidth: record.aspectRatio?.width ?? null,
    aspectHeight: record.aspectRatio?.height ?? null,
    createdAt,
    // Kept as written, so a value added to the Lexicon later is not lost;
    // feeds admit only 'public' (see `listed` in feedgen).
    visibility: record.visibility ?? 'public',
  }
}
