#!/usr/bin/env node
// Upload-to-playback timing (testing plan row 1) against a running deployment.
// For each clip length and queue depth it posts one measured clip, optionally
// right behind N other clips so the media worker has a queue, and records:
//
//   upload      uploadBlob of the measured clip
//   processing  createRecord until getFeed lists it with a playlist (indexing
//               from the firehose plus transcoding; not separable from outside)
//   total       start of upload until the playlist, a segment, and the
//               thumbnail have been fetched
//
// Failed attempts are listed separately and left out of the timing table.
// Writes a Markdown results table to PERF_OUT (default: a file in the OS temp
// directory) and prints it.
//
//   make up && make perf-upload                     # local stack
//   PERF_CLIPS=3 PERF_QUEUE=0 PERF_RUNS=3 make perf-upload
//
// Endpoints and account as in scripts/e2e-upload.mjs (PUBLIC_URL, APPVIEW_URL,
// SEED_HANDLE/SEED_PASSWORD or a new account). PERF_CLIPS: clip lengths in
// seconds (default 3,30). PERF_QUEUE: clips posted just ahead of the measured
// one (default 0,3). PERF_RUNS: attempts per combination (default 1).
// PERF_TIMEOUT_SECONDS: per attempt (default 300). MEDIA_STATUS_URL (local:
// http://localhost:3005/status, the default for a local PDS) adds the media queue depth before each attempt.
// Each attempt waits for its queued clips to finish, so the next one starts
// with an empty queue. This times the backend only; the on-device part (tap
// Post to playback) is manual (docs/testing/manual-ios.md).

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createVideoPost, endpoints, session, uploadBlob } from './lib/atproto.mjs'
import { mediaQueue, waitForPlayable } from './lib/pipeline.mjs'
import { checkPlayback } from './lib/playback.mjs'
import { createReport } from './lib/report.mjs'
import { generateClip, probe } from './lib/video.mjs'

const list = (value, fallback) =>
  (value ?? fallback)
    .split(',')
    .map((v) => Number(v.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0)

const { pdsUrl, appviewUrl } = endpoints()
const clipLengths = list(process.env.PERF_CLIPS, '3,30')
const queueDepths = list(process.env.PERF_QUEUE, '0,3')
const runs = Number(process.env.PERF_RUNS ?? 1)
const timeoutMs = Number(process.env.PERF_TIMEOUT_SECONDS ?? 300) * 1000
const workDir = mkdtempSync(join(tmpdir(), 'openreel-perf-'))
const outPath = process.env.PERF_OUT ?? join(workDir, 'perf-upload.md')
// The local stack publishes the media worker's queue on loopback.
const mediaEnv = {
  MEDIA_STATUS_URL:
    process.env.MEDIA_STATUS_URL ??
    (pdsUrl.startsWith('https://')
      ? undefined
      : `http://localhost:${process.env.MEDIA_PORT ?? 3005}/status`),
}

const seconds = (ms) => (ms === undefined ? '-' : `${(ms / 1000).toFixed(1)} s`)
let clipCounter = 0

/** A distinct clip (its own blob CID) of the given length. */
function makeClip(lengthSeconds) {
  clipCounter += 1
  const path = join(workDir, `clip-${clipCounter}.mp4`)
  generateClip(path, {
    source: 'testsrc2=size=1080x1920:rate=30',
    // A different tone per clip makes every file, and so every blob, unique.
    frequency: 220 + clipCounter * 7,
    seconds: lengthSeconds,
  })
  return { path, bytes: readFileSync(path), probe: probe(path) }
}

async function post(account, clip, caption) {
  const blob = await uploadBlob(pdsUrl, account, clip.bytes, 'video/mp4')
  return createVideoPost(pdsUrl, account, { blob, caption, probe: clip.probe })
}

console.log(`PDS ${pdsUrl}\nAppView ${appviewUrl}\n`)
const account = await session(pdsUrl)
const results = []
const failures = []

for (const length of clipLengths) {
  for (const queue of queueDepths) {
    for (let run = 1; run <= runs; run += 1) {
      const label = `${length} s clip, ${queue} queued, run ${run}`
      // Clip generation is setup, not part of any timing.
      const queued = Array.from({ length: queue }, () => makeClip(length))
      const clip = makeClip(length)
      const before = await mediaQueue(mediaEnv)
      const attempt = { length, queue, run, mb: clip.bytes.length / 1e6, before }
      let stageName = 'queue clips'
      try {
        const queuedUris = []
        for (const [i, q] of queued.entries()) {
          queuedUris.push(await post(account, q, `perf queued ${i + 1} (${label})`))
        }

        stageName = 'upload'
        const t0 = performance.now()
        const blob = await uploadBlob(pdsUrl, account, clip.bytes, 'video/mp4')
        const t1 = performance.now()
        stageName = 'post record'
        const uri = await createVideoPost(pdsUrl, account, {
          blob,
          caption: `perf measured (${label})`,
          probe: clip.probe,
        })
        const t2 = performance.now()
        stageName = 'processing'
        const deadline = Date.now() + timeoutMs
        const item = await waitForPlayable(appviewUrl, uri, deadline, { intervalMs: 500 })
        if (!item) throw new Error(`not playable within ${seconds(timeoutMs)}`)
        const t3 = performance.now()
        stageName = 'playback fetch'
        const report = createReport()
        await checkPlayback(report, item, `    ${label}`)
        if (report.failures > 0) throw new Error(`${report.failures} playback check(s) failed`)
        const t4 = performance.now()
        Object.assign(attempt, { upload: t1 - t0, processing: t3 - t2, total: t4 - t0 })
        results.push(attempt)
        console.log(
          `${label}: upload ${seconds(attempt.upload)}, processing ${seconds(attempt.processing)}, total ${seconds(attempt.total)}`,
        )

        // Drain the queued clips so the next attempt starts with an empty queue.
        stageName = 'drain queue'
        for (const queuedUri of queuedUris) {
          if (!(await waitForPlayable(appviewUrl, queuedUri, Date.now() + timeoutMs))) {
            throw new Error(`queued post ${queuedUri} never became playable`)
          }
        }
      } catch (error) {
        failures.push({ ...attempt, stage: stageName, error: error.message })
        console.error(`FAIL ${label} at ${stageName}: ${error.message}`)
      }
    }
  }
}

const queueNote = (q) => (q ? `${q.pending} pending, ${q.processing} processing` : 'n/a')
const lines = [
  `# Upload-to-playback timing`,
  '',
  `- When: ${new Date().toISOString()}`,
  `- PDS: ${pdsUrl}`,
  `- AppView: ${appviewUrl}`,
  `- Clips: generated 1080x1920 H.264/AAC, lengths ${clipLengths.join(', ')} s`,
  '',
  '| Clip | Queued ahead | Run | Size | Upload | Processing | Total | Media queue before |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ...results.map(
    (r) =>
      `| ${r.length} s | ${r.queue} | ${r.run} | ${r.mb.toFixed(2)} MB | ${seconds(r.upload)} | ${seconds(r.processing)} | ${seconds(r.total)} | ${queueNote(r.before)} |`,
  ),
  '',
  `## Failed attempts (${failures.length})`,
  '',
  ...(failures.length === 0
    ? ['None.']
    : [
        '| Clip | Queued ahead | Run | Stage | Error |',
        '| --- | --- | --- | --- | --- |',
        ...failures.map(
          (f) =>
            `| ${f.length} s | ${f.queue} | ${f.run} | ${f.stage} | ${f.error.replaceAll('|', '\\|')} |`,
        ),
      ]),
  '',
]
writeFileSync(outPath, lines.join('\n'))
console.log(`\n${lines.join('\n')}\nWrote ${outPath}`)
process.exitCode = failures.length === 0 ? 0 : 1
