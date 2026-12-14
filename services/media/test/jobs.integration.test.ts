import { createDb, type Database, type VideoMediaStatus } from '@openreel/db'
import { sql, type Kysely } from 'kysely'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'
import { claimJob, completeJob, failJob, queueStats, type Job } from '../src/jobs.ts'
import { freshDatabase, hasDb, queueVideo, testDatabaseUrl } from './support/db.ts'

/**
 * The transcode queue (`video_media`) against a real Postgres: claiming,
 * retry backoff, stale-claim recovery, and recorded results.
 */
const NAME = 'openreel_media_jobs_test'
const DID = 'did:plc:author0000000000000000000'
const MAX_ATTEMPTS = 3

describe.skipIf(!hasDb)('media job queue against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  /** A second pool on the same database: another worker process. */
  let other: Kysely<Database>

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase(NAME))
    const url = new URL(testDatabaseUrl)
    url.pathname = `/${NAME}`
    other = createDb(url.toString())
  })

  afterAll(async () => {
    await other.destroy()
    await drop()
  })

  beforeEach(async () => {
    await sql`truncate video_media, video_post, actor cascade`.execute(db)
  })

  async function row(cid: string) {
    return db
      .selectFrom('video_media')
      .selectAll()
      .where('video_cid', '=', cid)
      .executeTakeFirstOrThrow()
  }

  /** Moves a row's last update (the retry clock) into the past. */
  async function ageUpdate(cid: string, seconds: number): Promise<void> {
    await sql`update video_media set updated_at = now() - make_interval(secs => ${seconds})
      where video_cid = ${cid}`.execute(db)
  }

  async function ageClaim(cid: string, seconds: number): Promise<void> {
    await sql`update video_media set claimed_at = now() - make_interval(secs => ${seconds})
      where video_cid = ${cid}`.execute(db)
  }

  describe('claiming (row 74)', () => {
    it('returns nothing from an empty queue', async () => {
      expect(await claimJob(db, MAX_ATTEMPTS)).toBeUndefined()
    })

    it('assigns a waiting job, marks it processing, and counts the attempt', async () => {
      await queueVideo(db, DID, 'bafkreione')

      const job = await claimJob(db, MAX_ATTEMPTS)

      expect(job).toEqual({ authorDid: DID, videoCid: 'bafkreione', attempts: 1 })
      const claimed = await row('bafkreione')
      expect(claimed.status).toBe('processing')
      expect(claimed.attempts).toBe(1)
      expect(claimed.claimed_at).not.toBeNull()
      // Claimed, so not handed out again.
      expect(await claimJob(db, MAX_ATTEMPTS)).toBeUndefined()
    })

    it('hands out the oldest job first', async () => {
      await queueVideo(db, DID, 'bafkreinewer', { created_at: new Date(Date.now() - 1_000) })
      await queueVideo(db, DID, 'bafkreiolder', { created_at: new Date(Date.now() - 60_000) })

      expect((await claimJob(db, MAX_ATTEMPTS))?.videoCid).toBe('bafkreiolder')
      expect((await claimJob(db, MAX_ATTEMPTS))?.videoCid).toBe('bafkreinewer')
    })

    it('gives one job to only one of two workers polling at once', async () => {
      await queueVideo(db, DID, 'bafkreione')

      const claims = await Promise.all([claimJob(db, MAX_ATTEMPTS), claimJob(other, MAX_ATTEMPTS)])

      expect(claims.filter((c) => c !== undefined)).toHaveLength(1)
      expect((await row('bafkreione')).attempts).toBe(1)
    })

    it('never gives the same job to two of many concurrent claims', async () => {
      const cids = Array.from({ length: 8 }, (_, i) => `bafkreijob${i}`)
      for (const cid of cids) await queueVideo(db, DID, cid)

      const claims = await Promise.all(
        Array.from({ length: 12 }, (_, i) => claimJob(i % 2 === 0 ? db : other, MAX_ATTEMPTS)),
      )

      const got = claims.flatMap((c) => (c === undefined ? [] : [c.videoCid]))
      expect(got.sort()).toEqual([...cids].sort())
      const attempts = await db.selectFrom('video_media').select('attempts').execute()
      expect(attempts.every((r) => r.attempts === 1)).toBe(true)
    })

    it('skips a job whose post was deleted', async () => {
      await db
        .insertInto('video_media')
        .values({ author_did: DID, video_cid: 'bafkreiorphan' })
        .execute()

      expect(await claimJob(db, MAX_ATTEMPTS)).toBeUndefined()
      expect((await row('bafkreiorphan')).status).toBe('pending')
    })

    it.each<VideoMediaStatus>(['ready', 'removing'])(
      'does not hand out a %s job',
      async (status) => {
        await queueVideo(db, DID, 'bafkreidone', { status })
        expect(await claimJob(db, MAX_ATTEMPTS)).toBeUndefined()
      },
    )
  })

  describe('retries (row 75)', () => {
    it('backs off a minute per attempt and stops after the third failure', async () => {
      await queueVideo(db, DID, 'bafkreiflaky')

      const first = await claimJob(db, MAX_ATTEMPTS)
      expect(first?.attempts).toBe(1)
      await failJob(db, first as Job, 'attempt 1')

      // One minute after the first failure, and not before.
      expect(await claimJob(db, MAX_ATTEMPTS)).toBeUndefined()
      await ageUpdate('bafkreiflaky', 55)
      expect(await claimJob(db, MAX_ATTEMPTS)).toBeUndefined()
      await ageUpdate('bafkreiflaky', 65)
      const second = await claimJob(db, MAX_ATTEMPTS)
      expect(second?.attempts).toBe(2)
      await failJob(db, second as Job, 'attempt 2')

      // Two minutes after the second.
      await ageUpdate('bafkreiflaky', 65)
      expect(await claimJob(db, MAX_ATTEMPTS)).toBeUndefined()
      await ageUpdate('bafkreiflaky', 115)
      expect(await claimJob(db, MAX_ATTEMPTS)).toBeUndefined()
      await ageUpdate('bafkreiflaky', 125)
      const third = await claimJob(db, MAX_ATTEMPTS)
      expect(third?.attempts).toBe(3)
      await failJob(db, third as Job, 'attempt 3')

      // Out of attempts: never again, however long it waits.
      await ageUpdate('bafkreiflaky', 7 * 24 * 3600)
      expect(await claimJob(db, MAX_ATTEMPTS)).toBeUndefined()
      const final = await row('bafkreiflaky')
      expect(final).toMatchObject({ status: 'failed', attempts: 3, last_error: 'attempt 3' })
    })

    it('does not hold up other jobs while one waits to retry', async () => {
      await queueVideo(db, DID, 'bafkreiflaky', { created_at: new Date(Date.now() - 60_000) })
      await failJob(db, (await claimJob(db, MAX_ATTEMPTS)) as Job, 'boom')
      await queueVideo(db, DID, 'bafkreifresh')

      expect((await claimJob(db, MAX_ATTEMPTS))?.videoCid).toBe('bafkreifresh')
    })
  })

  describe('abandoned jobs (row 76)', () => {
    it('reclaims a job left processing for more than 15 minutes', async () => {
      await queueVideo(db, DID, 'bafkreistale')
      expect((await claimJob(db, MAX_ATTEMPTS))?.attempts).toBe(1)
      await ageClaim('bafkreistale', 16 * 60)

      const recovered = await claimJob(other, MAX_ATTEMPTS)

      expect(recovered).toEqual({ authorDid: DID, videoCid: 'bafkreistale', attempts: 2 })
      const claimed = await row('bafkreistale')
      expect(claimed.status).toBe('processing')
      expect(Date.now() - claimed.claimed_at!.getTime()).toBeLessThan(60_000)
    })

    it('leaves a recently claimed job with its worker', async () => {
      await queueVideo(db, DID, 'bafkreibusy')
      await claimJob(db, MAX_ATTEMPTS)
      await ageClaim('bafkreibusy', 14 * 60)

      expect(await claimJob(other, MAX_ATTEMPTS)).toBeUndefined()
    })

    it('gives an abandoned job to only one of two recovering workers', async () => {
      await queueVideo(db, DID, 'bafkreistale')
      await claimJob(db, MAX_ATTEMPTS)
      await ageClaim('bafkreistale', 16 * 60)

      const claims = await Promise.all([claimJob(db, MAX_ATTEMPTS), claimJob(other, MAX_ATTEMPTS)])

      expect(claims.filter((c) => c !== undefined)).toEqual([
        { authorDid: DID, videoCid: 'bafkreistale', attempts: 2 },
      ])
      expect((await row('bafkreistale')).attempts).toBe(2)
    })

    it('marks a job abandoned on its last attempt failed instead of leaving it processing', async () => {
      await queueVideo(db, DID, 'bafkreilast', { status: 'processing', attempts: MAX_ATTEMPTS })
      await ageClaim('bafkreilast', 14 * 60)

      // Still within the claim window: left with its worker.
      expect(await claimJob(other, MAX_ATTEMPTS)).toBeUndefined()
      expect((await row('bafkreilast')).status).toBe('processing')

      await ageClaim('bafkreilast', 16 * 60)
      expect(await claimJob(other, MAX_ATTEMPTS)).toBeUndefined()

      const final = await row('bafkreilast')
      expect(final.status).toBe('failed')
      expect(final.attempts).toBe(MAX_ATTEMPTS)
      expect(final.last_error).toMatch(/final attempt/)
      expect(await queueStats(db)).toMatchObject({ processing: 0, failed: 1 })
      // Out of attempts, so never handed out again.
      await ageUpdate('bafkreilast', 7 * 24 * 3600)
      expect(await claimJob(db, MAX_ATTEMPTS)).toBeUndefined()
    })

    it('still hands out other work in the same poll that fails an abandoned last attempt', async () => {
      await queueVideo(db, DID, 'bafkreilast', {
        status: 'processing',
        attempts: MAX_ATTEMPTS,
        created_at: new Date(Date.now() - 60_000),
      })
      await ageClaim('bafkreilast', 16 * 60)
      await queueVideo(db, DID, 'bafkreifresh')

      expect((await claimJob(db, MAX_ATTEMPTS))?.videoCid).toBe('bafkreifresh')
      expect((await row('bafkreilast')).status).toBe('failed')
    })
  })

  describe('results and totals (row 77)', () => {
    it('completing a job marks it ready with its dimensions and clears the old error', async () => {
      await queueVideo(db, DID, 'bafkreione')
      const failed = (await claimJob(db, MAX_ATTEMPTS)) as Job
      await failJob(db, failed, 'first try failed')
      await ageUpdate('bafkreione', 120)
      const job = (await claimJob(db, MAX_ATTEMPTS)) as Job

      await completeJob(db, job, { width: 720, height: 1280, durationMs: 3_033 })

      const done = await row('bafkreione')
      expect(done).toMatchObject({
        status: 'ready',
        width: 720,
        height: 1280,
        duration_ms: 3_033,
        last_error: null,
      })
      expect(done.ready_at).not.toBeNull()
    })

    it('failing a job marks it failed and keeps at most 2,000 characters of the error', async () => {
      await queueVideo(db, DID, 'bafkreione')
      const job = (await claimJob(db, MAX_ATTEMPTS)) as Job
      const error = `ffmpeg exited 1: ${'x'.repeat(5_000)}`

      await failJob(db, job, error)

      const failed = await row('bafkreione')
      expect(failed.status).toBe('failed')
      expect(failed.last_error).toBe(error.slice(0, 2_000))
      expect(failed.last_error).toHaveLength(2_000)
    })

    it('leaves a blob queued for removal mid-transcode queued, whether the job succeeds or fails', async () => {
      await queueVideo(db, DID, 'bafkreione')
      await queueVideo(db, DID, 'bafkreitwo')
      const first = (await claimJob(db, MAX_ATTEMPTS)) as Job
      const second = (await claimJob(db, MAX_ATTEMPTS)) as Job
      // The AppView deletes the posts (or the account) while both transcode.
      await sql`update video_media set status = 'removing', claimed_at = null`.execute(db)

      await completeJob(db, first, { width: 720, height: 1280, durationMs: 3_033 })
      await failJob(db, second, 'ffmpeg exited 1')

      expect(await row(first.videoCid)).toMatchObject({ status: 'removing', ready_at: null })
      expect(await row(second.videoCid)).toMatchObject({ status: 'removing', last_error: null })
    })

    it('reports zero in every category for an empty queue', async () => {
      expect(await queueStats(db)).toEqual({
        pending: 0,
        processing: 0,
        ready: 0,
        failed: 0,
        removing: 0,
      })
    })

    it('counts a mixed queue by status, also on the status endpoint', async () => {
      const statuses: VideoMediaStatus[] = [
        'pending',
        'pending',
        'processing',
        'ready',
        'ready',
        'ready',
        'failed',
      ]
      for (const [i, status] of statuses.entries()) {
        await queueVideo(db, DID, `bafkreimix${i}`, { status })
      }
      await db
        .insertInto('video_media')
        .values({ author_did: DID, video_cid: 'bafkreigone', status: 'removing' })
        .execute()

      const expected = { pending: 2, processing: 1, ready: 3, failed: 1, removing: 1 }
      expect(await queueStats(db)).toEqual(expected)
      const res = await request(createApp(db)).get('/status')
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ jobs: expected })
    })
  })
})
