import { mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { Database } from '@openreel/db'
import type { Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Job } from '../src/jobs.ts'
import { S3MediaStore } from '../src/s3-store.ts'
import { Worker, type WorkerDeps } from '../src/worker.ts'

/**
 * The worker's stages with the queue, identity, blob fetch, transcode, and
 * store all simulated. The queue functions are mocked at the module so no
 * database is needed; jobs.integration.test.ts covers the SQL.
 */
const jobs = vi.hoisted(() => ({
  claimRemoval: vi.fn(),
  claimJob: vi.fn(),
  completeJob: vi.fn(),
  failJob: vi.fn(),
  completeRemoval: vi.fn(),
}))
vi.mock('../src/jobs.ts', () => jobs)

const DID = 'did:plc:author0000000000000000000'
const CID = 'bafkreivideo'
const JOB: Job = { authorDid: DID, videoCid: CID, attempts: 1 }
const RESULT = { width: 720, height: 1280, durationMs: 3_000 }
const db = {} as Kysely<Database>

type Stage = 'resolve' | 'download' | 'transcode' | 'publish' | 'complete'

/** Simulated dependencies that record the order stages ran in. */
function harness(options: { fail?: Stage; pds?: string | null } = {}) {
  const calls: string[] = []
  const workDirs: string[] = []
  const fail = (stage: Stage): void => {
    calls.push(stage)
    if (options.fail === stage) throw new Error(`${stage} broke`)
  }
  // A real scratch directory, so cleanup can be checked on disk.
  const scratch = new S3MediaStore({ send: () => Promise.resolve({}) }, 'unused')
  const store = {
    name: 's3' as const,
    workDir: async () => {
      const dir = await scratch.workDir()
      workDirs.push(dir)
      return dir
    },
    publish: vi.fn(async (out: string, did: string, cid: string) => {
      expect(await readdir(out)).toContain('playlist.m3u8')
      expect([did, cid]).toEqual([DID, CID])
      fail('publish')
    }),
    discard: vi.fn((dir: string) => scratch.discard(dir)),
    remove: vi.fn(() => Promise.resolve()),
  }
  const resolve = vi.fn(async (did: string) => {
    await Promise.resolve() // a network call, in the real resolver
    fail('resolve')
    return options.pds === null ? { did } : { did, pds: options.pds ?? 'https://pds.example.test' }
  })
  const deps: WorkerDeps = {
    db,
    identity: { resolve },
    blobs: {
      download: vi.fn(async (pds: string, did: string, cid: string, dest: string) => {
        fail('download')
        expect([pds, did, cid]).toEqual([options.pds ?? 'https://pds.example.test', DID, CID])
        await writeFile(dest, 'source bytes')
      }),
    },
    store,
    transcode: vi.fn(async (input: string, out: string) => {
      fail('transcode')
      expect((await stat(input)).isFile()).toBe(true)
      await mkdir(out, { recursive: true })
      await writeFile(join(out, 'playlist.m3u8'), '#EXTM3U')
      return RESULT
    }),
    maxAttempts: 3,
    pollIntervalMs: 1_000,
  }
  jobs.completeJob.mockImplementation(() => {
    fail('complete')
    return Promise.resolve()
  })
  jobs.failJob.mockImplementation((_db: unknown, _job: Job, message: string) => {
    calls.push(`fail: ${message}`)
    return Promise.resolve()
  })
  return { deps, calls, store, workDirs, resolve }
}

async function gone(dir: string): Promise<boolean> {
  return stat(dir).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  )
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  jobs.claimRemoval.mockResolvedValue(undefined)
  jobs.claimJob.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const fn of Object.values(jobs)) fn.mockReset()
})

describe('Worker.runOnce stages (row 78)', () => {
  it('resolves, downloads, transcodes, publishes, then completes, in that order', async () => {
    jobs.claimJob.mockResolvedValueOnce(JOB)
    const { deps, calls, workDirs } = harness()

    expect(await new Worker(deps).runOnce()).toBe(true)

    expect(calls).toEqual(['resolve', 'download', 'transcode', 'publish', 'complete'])
    expect(jobs.claimJob).toHaveBeenCalledWith(db, 3)
    expect(jobs.completeJob).toHaveBeenCalledWith(db, JOB, RESULT)
    expect(jobs.failJob).not.toHaveBeenCalled()
    expect(workDirs).toHaveLength(1)
    expect(await gone(workDirs[0] ?? '')).toBe(true)
  })

  it.each<[Stage, string[]]>([
    ['resolve', ['resolve']],
    ['download', ['resolve', 'download']],
    ['transcode', ['resolve', 'download', 'transcode']],
    ['publish', ['resolve', 'download', 'transcode', 'publish']],
  ])(
    'when %s fails: records the error, skips later steps, removes scratch files',
    async (stage, ran) => {
      jobs.claimJob.mockResolvedValueOnce(JOB)
      const { deps, calls, workDirs, store } = harness({ fail: stage })

      expect(await new Worker(deps).runOnce()).toBe(true)

      expect(calls).toEqual([...ran, `fail: ${stage} broke`])
      // Never marked ready unless publishing succeeded.
      expect(jobs.completeJob).not.toHaveBeenCalled()
      expect(jobs.failJob).toHaveBeenCalledWith(db, JOB, `${stage} broke`)
      expect(store.discard).toHaveBeenCalledWith(workDirs[0])
      expect(await gone(workDirs[0] ?? '')).toBe(true)
    },
  )

  it('records a failure for an author with no PDS, without downloading', async () => {
    jobs.claimJob.mockResolvedValueOnce(JOB)
    const { deps, calls, workDirs } = harness({ pds: null })

    await new Worker(deps).runOnce()

    expect(calls).toEqual(['resolve', `fail: ${DID} has no PDS endpoint`])
    expect(await gone(workDirs[0] ?? '')).toBe(true)
  })

  it('records a failure and cleans up when marking ready fails', async () => {
    jobs.claimJob.mockResolvedValueOnce(JOB)
    const { deps, calls, workDirs } = harness({ fail: 'complete' })

    await new Worker(deps).runOnce()

    expect(calls).toEqual([
      'resolve',
      'download',
      'transcode',
      'publish',
      'complete',
      'fail: complete broke',
    ])
    expect(await gone(workDirs[0] ?? '')).toBe(true)
  })

  it('runs no stage when the queue is empty', async () => {
    const { deps, calls, store, resolve } = harness()

    expect(await new Worker(deps).runOnce()).toBe(false)

    expect(calls).toEqual([])
    expect(resolve).not.toHaveBeenCalled()
    expect(deps.blobs.download).not.toHaveBeenCalled()
    expect(deps.transcode).not.toHaveBeenCalled()
    expect(store.publish).not.toHaveBeenCalled()
    expect(jobs.completeJob).not.toHaveBeenCalled()
    expect(jobs.failJob).not.toHaveBeenCalled()
  })

  it('handles a queued removal before claiming a transcode', async () => {
    jobs.claimRemoval.mockResolvedValueOnce({ authorDid: DID, videoCid: CID })
    jobs.claimJob.mockResolvedValue(JOB)
    const { deps, calls, store } = harness()

    expect(await new Worker(deps).runOnce()).toBe(true)

    expect(store.remove).toHaveBeenCalledWith(DID, CID)
    expect(jobs.completeRemoval).toHaveBeenCalled()
    expect(jobs.claimJob).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })
})

describe('Worker loop (row 79)', () => {
  it('starting twice runs a single loop', async () => {
    vi.useFakeTimers()
    const { deps } = harness()
    const worker = new Worker(deps)

    worker.start()
    worker.start()
    await vi.advanceTimersByTimeAsync(0)
    // One poll per loop so far; a second loop would have polled too.
    expect(jobs.claimRemoval).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(deps.pollIntervalMs)
    expect(jobs.claimRemoval).toHaveBeenCalledTimes(2)

    await worker.stop()
  })

  it('stopping while idle returns without waiting out the poll interval', async () => {
    const { deps } = harness()
    const worker = new Worker({ ...deps, pollIntervalMs: 60 * 60_000 })
    worker.start()
    await vi.waitFor(() => expect(jobs.claimJob).toHaveBeenCalledTimes(1))

    const started = Date.now()
    await worker.stop()

    expect(Date.now() - started).toBeLessThan(1_000)
    expect(jobs.claimRemoval).toHaveBeenCalledTimes(1)
  })

  it('stopping mid-job lets the job finish, then ends the loop', async () => {
    let finish: () => void = () => undefined
    jobs.claimJob.mockResolvedValueOnce(JOB)
    const { deps } = harness()
    deps.transcode = vi.fn(async (_input: string, out: string) => {
      await new Promise<void>((resolve) => (finish = resolve))
      await mkdir(out, { recursive: true })
      await writeFile(join(out, 'playlist.m3u8'), '#EXTM3U')
      return RESULT
    })
    jobs.completeJob.mockResolvedValue(undefined)
    const worker = new Worker(deps)
    worker.start()
    await vi.waitFor(() => expect(deps.transcode).toHaveBeenCalled())

    const stopped = worker.stop()
    finish()
    await stopped

    expect(jobs.completeJob).toHaveBeenCalledWith(db, JOB, RESULT)
    expect(jobs.claimJob).toHaveBeenCalledTimes(1)
  })

  it('logs a queue error and polls again after the normal delay', async () => {
    vi.useFakeTimers()
    jobs.claimRemoval.mockRejectedValueOnce(new Error('connection reset'))
    const { deps } = harness()
    const worker = new Worker(deps)

    worker.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(console.error).toHaveBeenCalledWith(
      '[media] queue error:',
      expect.objectContaining({ message: 'connection reset' }),
    )
    expect(jobs.claimRemoval).toHaveBeenCalledTimes(1)

    // Not retried in a tight loop...
    await vi.advanceTimersByTimeAsync(deps.pollIntervalMs - 1)
    expect(jobs.claimRemoval).toHaveBeenCalledTimes(1)
    // ...but after the poll interval, and then it carries on normally.
    await vi.advanceTimersByTimeAsync(1)
    expect(jobs.claimRemoval).toHaveBeenCalledTimes(2)
    expect(jobs.claimJob).toHaveBeenCalledTimes(1)

    await worker.stop()
  })

  it('keeps working without a pause while jobs are waiting', async () => {
    vi.useFakeTimers()
    jobs.claimJob.mockResolvedValueOnce(JOB).mockResolvedValueOnce({ ...JOB, videoCid: CID })
    const { deps } = harness()
    const worker = new Worker(deps)

    worker.start()
    await vi.waitFor(() => expect(jobs.claimJob).toHaveBeenCalledTimes(3))
    expect(jobs.completeJob).toHaveBeenCalledTimes(2)

    await worker.stop()
  })
})
