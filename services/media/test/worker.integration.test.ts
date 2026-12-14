import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Database } from '@openreel/db'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { FileMediaStore } from '../src/store.ts'
import { transcode } from '../src/transcode.ts'
import { Worker } from '../src/worker.ts'
import { freshDatabase, hasDb, queueVideo } from './support/db.ts'
import { ffmpeg, hasFfmpeg, makeClip } from './support/media.ts'

/**
 * The worker end to end against Postgres, real ffmpeg, and a disk store, with
 * only the PDS download simulated (it copies a local file). Row 72: input that
 * cannot be transcoded is recorded as failed and nothing is published.
 */
const NAME = 'openreel_media_worker_test'
const DID = 'did:plc:author0000000000000000000'

describe.skipIf(!hasDb || !hasFfmpeg)('worker with ffmpeg against Postgres', () => {
  let db: Kysely<Database>
  let drop: () => Promise<void>
  let dir: string
  let root: string
  /** What the simulated PDS returns for each blob CID. */
  const blobs = new Map<string, string>()

  const worker = () =>
    new Worker({
      db,
      identity: { resolve: (did) => Promise.resolve({ did, pds: 'https://pds.example.test' }) },
      blobs: {
        download: async (_pds, _did, cid, dest) => {
          const file = blobs.get(cid)
          if (file === undefined) throw new Error(`no blob ${cid}`)
          await copyFile(file, dest)
        },
      },
      store: new FileMediaStore(root),
      transcode,
      maxAttempts: 3,
      pollIntervalMs: 1_000,
    })

  beforeAll(async () => {
    ;({ db, drop } = await freshDatabase(NAME))
    dir = await mkdtemp(join(tmpdir(), 'openreel-worker-'))
  })

  afterAll(async () => {
    await drop()
    await rm(dir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await sql`truncate video_media, video_post, actor cascade`.execute(db)
    root = await mkdtemp(join(dir, 'media-'))
  })

  async function row(cid: string) {
    return db
      .selectFrom('video_media')
      .selectAll()
      .where('video_cid', '=', cid)
      .executeTakeFirstOrThrow()
  }

  it('publishes a valid clip and marks it ready with its dimensions', async () => {
    const clip = join(dir, 'valid.mp4')
    await makeClip(clip, { width: 1080, height: 1920, audio: true })
    blobs.set('bafkreivalid', clip)
    await queueVideo(db, DID, 'bafkreivalid')

    expect(await worker().runOnce()).toBe(true)

    expect(await row('bafkreivalid')).toMatchObject({
      status: 'ready',
      width: 720,
      height: 1280,
      last_error: null,
    })
    const published = await readdir(join(root, DID, 'bafkreivalid'))
    expect(published.sort()).toEqual(['avc_360', 'avc_720', 'playlist.m3u8', 'poster.jpg'])
    expect(await readdir(join(root, '.work'))).toEqual([])
  }, 120_000)

  it.each([
    ['text renamed .mp4', 'bafkreitext'],
    ['an HLS playlist', 'bafkreihls'],
    ['an audio-only file', 'bafkreiaudio'],
  ])(
    'records a processing error for %s and publishes nothing',
    async (_name, cid) => {
      const file = join(dir, cid)
      if (cid === 'bafkreitext') await writeFile(file, 'not a video\n'.repeat(100))
      if (cid === 'bafkreihls') {
        await writeFile(file, '#EXTM3U\n#EXTINF:4.0,\nhttp://127.0.0.1:9/x.ts\n#EXT-X-ENDLIST\n')
      }
      if (cid === 'bafkreiaudio') {
        const clip = join(dir, 'audio.mp4')
        await makeClip(clip, { width: 320, height: 240, audio: true })
        // Strip the video, keep the container an upload would have.
        await ffmpeg(['-i', clip, '-vn', '-c', 'copy', `${file}.mp4`])
        await copyFile(`${file}.mp4`, file)
      }
      blobs.set(cid, file)
      await queueVideo(db, DID, cid)

      expect(await worker().runOnce()).toBe(true)

      const failed = await row(cid)
      expect(failed.status).toBe('failed')
      expect(failed.ready_at).toBeNull()
      expect(failed.last_error).toMatch(/ffprobe exited|no video stream/)
      expect(await readdir(root)).toEqual(['.work'])
      expect(await readdir(join(root, '.work'))).toEqual([])
    },
    60_000,
  )
})
