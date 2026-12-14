import { purpose, type Database } from '@openreel/db'
import { sql, type Kysely } from 'kysely'

export interface Job {
  authorDid: string
  videoCid: string
  attempts: number
}

/** How long a claimed job may run before another worker assumes it died. */
const STALE_CLAIM = sql`interval '15 minutes'`

/**
 * Claims the oldest runnable job: pending, failed but due a retry (backing off
 * a minute per attempt), or claimed by a worker that went quiet. `SKIP LOCKED`
 * lets several workers poll the same table without blocking each other. Blobs
 * no post references any more (deleted before transcoding) are skipped.
 *
 * A worker that went quiet on a job's last attempt has used up its retries, so
 * that job is marked failed first rather than left `processing` forever.
 */
export async function claimJob(
  db: Kysely<Database>,
  maxAttempts: number,
): Promise<Job | undefined> {
  await failAbandoned(db, maxAttempts)

  const query = sql<{ author_did: string; video_cid: string; attempts: number }>`
    update video_media
    set status = 'processing', claimed_at = now(), attempts = attempts + 1, updated_at = now()
    where (author_did, video_cid) = (
      select m.author_did, m.video_cid from video_media m
      where (
          m.status = 'pending'
          or (m.status = 'failed' and m.attempts < ${maxAttempts}
              and m.updated_at < now() - m.attempts * interval '1 minute')
          or (m.status = 'processing' and m.attempts < ${maxAttempts}
              and m.claimed_at < now() - ${STALE_CLAIM})
        )
        and exists (
          select 1 from video_post p
          where p.author_did = m.author_did and p.video_cid = m.video_cid
        )
      order by m.created_at
      limit 1
      for update skip locked
    )
    returning author_did, video_cid, attempts
  `
  const result = await purpose('Poll transcode queue', () => query.execute(db))

  const row = result.rows[0]
  return row && { authorDid: row.author_did, videoCid: row.video_cid, attempts: row.attempts }
}

/** Marks failed every job abandoned (stale `processing`) on its last attempt. */
async function failAbandoned(db: Kysely<Database>, maxAttempts: number): Promise<void> {
  const query = sql`
    update video_media
    set status = 'failed',
        last_error = 'Worker stopped responding during the final attempt (claim older than 15 minutes)',
        updated_at = now()
    where (author_did, video_cid) in (
      select m.author_did, m.video_cid from video_media m
      where m.status = 'processing' and m.attempts >= ${maxAttempts}
        and m.claimed_at < now() - ${STALE_CLAIM}
      for update skip locked
    )
  `
  await purpose('Fail abandoned final attempts', () => query.execute(db))
}

/** Renditions of a blob no indexed post uses any more, to delete. */
export interface Removal {
  authorDid: string
  videoCid: string
}

/**
 * Claims the oldest blob queued for removal (status `removing`, set by the
 * AppView when its last post goes), unless another worker claimed it
 * recently. The row stays `removing` until {@link completeRemoval}.
 */
export async function claimRemoval(db: Kysely<Database>): Promise<Removal | undefined> {
  const query = sql<{ author_did: string; video_cid: string }>`
    update video_media
    set claimed_at = now(), updated_at = now()
    where (author_did, video_cid) = (
      select m.author_did, m.video_cid from video_media m
      where m.status = 'removing'
        and (m.claimed_at is null or m.claimed_at < now() - ${STALE_CLAIM})
      order by m.updated_at
      limit 1
      for update skip locked
    )
    returning author_did, video_cid
  `
  const result = await purpose('Poll removal queue', () => query.execute(db))
  const row = result.rows[0]
  return row && { authorDid: row.author_did, videoCid: row.video_cid }
}

/**
 * Forgets a blob whose renditions are gone. If a post started using the blob
 * again meanwhile, the AppView has set it back to `pending` and the row stays
 * to be transcoded afresh.
 */
export async function completeRemoval(db: Kysely<Database>, removal: Removal): Promise<void> {
  await purpose('Forget removed renditions', () =>
    db
      .deleteFrom('video_media')
      .where('author_did', '=', removal.authorDid)
      .where('video_cid', '=', removal.videoCid)
      .where('status', '=', 'removing')
      .execute(),
  )
}

export async function completeJob(
  db: Kysely<Database>,
  job: Job,
  media: { width: number; height: number; durationMs: number },
): Promise<void> {
  const query = db
    .updateTable('video_media')
    .set({
      status: 'ready',
      width: media.width,
      height: media.height,
      duration_ms: media.durationMs,
      last_error: null,
      ready_at: new Date(),
      updated_at: new Date(),
    })
    .where('author_did', '=', job.authorDid)
    .where('video_cid', '=', job.videoCid)
    // A blob whose posts were deleted (or whose account was) while it was
    // transcoding is now `removing`; it stays so, and the removal deletes
    // what was just published.
    .where('status', '=', 'processing')
  await purpose('Mark renditions ready', () => query.execute())
}

export async function failJob(db: Kysely<Database>, job: Job, error: string): Promise<void> {
  await purpose('Record transcode failure', () =>
    db
      .updateTable('video_media')
      .set({ status: 'failed', last_error: error.slice(0, 2_000), updated_at: new Date() })
      .where('author_did', '=', job.authorDid)
      .where('video_cid', '=', job.videoCid)
      // As in completeJob: a blob queued for removal meanwhile stays queued.
      .where('status', '=', 'processing')
      .execute(),
  )
}

/** Job counts by status, for the status endpoint. */
export async function queueStats(db: Kysely<Database>): Promise<Record<string, number>> {
  const rows = await purpose('Count transcode jobs by status', () =>
    db
      .selectFrom('video_media')
      .select(['status', db.fn.countAll<number>().as('count')])
      .groupBy('status')
      .execute(),
  )
  const stats: Record<string, number> = {
    pending: 0,
    processing: 0,
    ready: 0,
    failed: 0,
    removing: 0,
  }
  for (const row of rows) stats[row.status] = Number(row.count)
  return stats
}
