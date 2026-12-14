#!/usr/bin/env node
// Protocol interoperability (testing plan row 2): OpenReel's backend must
// accept records written by any AT Protocol client, not just the app. This
// script is that other client: it uses plain XRPC (fetch, no OpenReel or
// atproto SDK code) to
//
//   1. write a social.openreel.video.post that is missing its required `video`
//      blob, then a valid one with every optional field, and check that the
//      valid post is indexed, playable, and attributed correctly, and that the
//      invalid one was stored by the PDS but never served by the AppView, so
//      indexing went on past it;
//   2. with PDS2_URL set, create an account on a second PDS and resolve it the
//      way a third party would: handle to DID, DID document (PLC) to the PDS
//      endpoint, and describeRepo on that endpoint. PDS2_POST=1 also posts a
//      video from it and checks it plays, which needs the relay to read that
//      PDS (true on AWS, not for the local throwaway PDS from 'make pds2-up').
//
//   make up && make interop                                # step 1 only
//   make pds2-up && PDS2_URL=http://localhost:3010 make interop && make pds2-down
//   PUBLIC_URL=https://dev.openreel.social PDS_ADMIN_PASSWORD=... \
//     PDS2_URL=https://pds2.dev.openreel.social PDS2_ADMIN_PASSWORD=... PDS2_POST=1 make interop
//
// Endpoints and account as in scripts/smoke.mjs and e2e-upload.mjs. PDS2_URL
// is the second PDS as reachable from here; PDS2_ENDPOINT is what its DID
// documents should name (default PDS2_URL). INTEROP_TIMEOUT_SECONDS (default
// 300) bounds each wait. Needs ffmpeg/ffprobe on PATH.

import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { endpoints, jsonRequest, session, uploadBlob, xrpcPost } from './lib/atproto.mjs'
import { authorFeed, waitForPlayable } from './lib/pipeline.mjs'
import { checkPlayback } from './lib/playback.mjs'
import { createReport } from './lib/report.mjs'
import { generateClip, probe } from './lib/video.mjs'

const { pdsUrl, appviewUrl, plcUrl } = endpoints()
const timeoutMs = Number(process.env.INTEROP_TIMEOUT_SECONDS ?? 300) * 1000
const trim = (url) => url?.replace(/\/+$/, '')
const pds2Url = trim(process.env.PDS2_URL)
const pds2Endpoint = trim(process.env.PDS2_ENDPOINT) ?? pds2Url
const report = createReport()
const workDir = mkdtempSync(join(tmpdir(), 'openreel-interop-'))

const COLLECTION = 'social.openreel.video.post'

function clip(name, frequency) {
  const path = join(workDir, `${name}.mp4`)
  generateClip(path, { source: 'testsrc2=size=1080x1920:rate=30', frequency, seconds: 3 })
  return { bytes: readFileSync(path), probe: probe(path) }
}

/** A record built by hand from the Lexicon, with every optional field set. */
function fullRecord(blob, { durationMs, aspectRatio }, caption) {
  return {
    $type: COLLECTION,
    video: blob,
    caption,
    tags: ['interop', 'openreel'],
    durationMs,
    aspectRatio,
    alt: 'A generated test pattern with a steady tone.',
    langs: ['en'],
    visibility: 'public',
    createdAt: new Date().toISOString(),
  }
}

function createRecord(baseUrl, account, record) {
  return xrpcPost(
    baseUrl,
    'com.atproto.repo.createRecord',
    { repo: account.did, collection: COLLECTION, record },
    account.accessJwt,
  )
}

console.log(`PDS ${pdsUrl}\nAppView ${appviewUrl}\nPLC ${plcUrl}`)
if (pds2Url) console.log(`Second PDS ${pds2Url} (DID documents should name ${pds2Endpoint})`)
console.log('')

const account = await session(pdsUrl)

// --- 1. An invalid record, then a valid one, from a non-app client ---------

let invalidUri
await report.check('PDS stores a video.post missing its video blob', async () => {
  // The PDS does not know OpenReel's Lexicon, so it stores the record as-is
  // and puts it on the firehose; rejecting it is the AppView's job.
  const { uri } = await createRecord(pdsUrl, account, {
    $type: COLLECTION,
    caption: 'interop: this record has no video and must not be indexed',
    durationMs: 3000,
    createdAt: new Date().toISOString(),
  })
  invalidUri = uri
  const rkey = uri.split('/').pop()
  const stored = await jsonRequest(
    `${pdsUrl}/xrpc/com.atproto.repo.getRecord?${new URLSearchParams({ repo: account.did, collection: COLLECTION, rkey })}`,
  )
  if (stored.value.video !== undefined) throw new Error('stored record unexpectedly has a video')
  return uri
})

const valid = clip('valid', 523)
const caption = `interop valid post ${new Date().toISOString()}`
let validUri
await report.check('PDS stores a valid video.post written with plain XRPC', async () => {
  const blob = await uploadBlob(pdsUrl, account, valid.bytes, 'video/mp4')
  const { uri } = await createRecord(pdsUrl, account, fullRecord(blob, valid.probe, caption))
  validUri = uri
  return uri
})

let item
if (validUri) {
  await report.check('valid post is indexed and transcoded after the invalid one', async () => {
    item = await waitForPlayable(appviewUrl, validUri, Date.now() + timeoutMs)
    if (!item) throw new Error(`not in getFeed within ${timeoutMs / 1000} s`)
    return item.playlist
  })
}

if (item) {
  await report.check('valid post keeps its author, caption, and tags', async () => {
    if (item.author?.did !== account.did) throw new Error(`author ${item.author?.did}`)
    if (item.record?.caption !== caption) throw new Error(`caption ${item.record?.caption}`)
    if (item.record?.tags?.join(',') !== 'interop,openreel') {
      throw new Error(`tags ${JSON.stringify(item.record?.tags)}`)
    }
    const { width, height } = item.aspectRatio ?? {}
    if (width !== 9 || height !== 16) throw new Error(`aspectRatio ${width}:${height}`)
    return `${item.author.handle ?? item.author.did}, 9:16`
  })
  await checkPlayback(report, item, 'valid post')
}

if (invalidUri) {
  await report.check('invalid post is in neither getFeed nor getAuthorFeed', async () => {
    // The valid post was written after it, so by now the indexer has passed it.
    const feed = (await jsonRequest(`${appviewUrl}/xrpc/social.openreel.feed.getFeed?limit=100`))
      .feed
    const author = await authorFeed(appviewUrl, account.did)
    if (feed.some((p) => p.uri === invalidUri)) throw new Error('getFeed serves it')
    if (author.some((p) => p.uri === invalidUri)) throw new Error('getAuthorFeed serves it')
    if (item && !author.some((p) => p.uri === validUri)) {
      throw new Error('getAuthorFeed lacks the valid post')
    }
    return `author feed has ${author.length} post(s)`
  })
}

// --- 2. An account on a second PDS -----------------------------------------

if (!pds2Url) {
  report.warn('second PDS', 'PDS2_URL is unset, so resolving an account on it is not checked')
} else {
  const env2 = {
    ...process.env,
    SEED_HANDLE: process.env.PDS2_HANDLE,
    SEED_PASSWORD: process.env.PDS2_PASSWORD,
    PDS_ADMIN_PASSWORD: process.env.PDS2_ADMIN_PASSWORD,
    HANDLE_DOMAIN: process.env.PDS2_HANDLE_DOMAIN,
    HANDLE_PREFIX: 'interop',
  }
  let account2
  await report.check('second PDS: sign in or create an account', async () => {
    account2 = await session(pds2Url, env2)
    return `${account2.handle} ${account2.did}`
  })

  if (account2) {
    await report.check('second PDS: handle resolves to the DID', async () => {
      // The PDS answers authoritatively for its own handle domain. A handle on
      // a public domain also resolves through DNS or /.well-known/atproto-did,
      // checked from here when HANDLE_WELL_KNOWN=1 (AWS).
      const { did } = await jsonRequest(
        `${pds2Url}/xrpc/com.atproto.identity.resolveHandle?handle=${account2.handle}`,
      )
      if (did !== account2.did) throw new Error(`resolveHandle gave ${did}`)
      if (process.env.HANDLE_WELL_KNOWN === '1') {
        const res = await fetch(`https://${account2.handle}/.well-known/atproto-did`)
        const text = (await res.text()).trim()
        if (text !== account2.did) throw new Error(`well-known gave ${res.status} ${text}`)
      }
      return did
    })

    await report.check('second PDS: DID document names the account and that server', async () => {
      const doc = await jsonRequest(`${plcUrl}/${account2.did}`)
      if (!doc.alsoKnownAs?.includes(`at://${account2.handle}`)) {
        throw new Error(`alsoKnownAs ${JSON.stringify(doc.alsoKnownAs)}`)
      }
      const service = doc.service?.find(
        (s) => s.id === '#atproto_pds' || s.id === `${account2.did}#atproto_pds`,
      )
      const endpoint = trim(service?.serviceEndpoint)
      if (endpoint !== pds2Endpoint) {
        throw new Error(`#atproto_pds is ${endpoint}, expected ${pds2Endpoint}`)
      }
      return endpoint
    })

    await report.check('second PDS: describeRepo confirms the handle', async () => {
      const repo = await jsonRequest(
        `${pds2Url}/xrpc/com.atproto.repo.describeRepo?repo=${account2.did}`,
      )
      if (repo.did !== account2.did || repo.handle !== account2.handle) {
        throw new Error(`describeRepo gave ${repo.did} ${repo.handle}`)
      }
      if (repo.handleIsCorrect !== true) throw new Error('handleIsCorrect is not true')
      return `${repo.handle}, handleIsCorrect`
    })

    if (process.env.PDS2_POST === '1') {
      const other = clip('pds2', 659)
      let uri2
      await report.check('second PDS: post a video', async () => {
        const blob = await uploadBlob(pds2Url, account2, other.bytes, 'video/mp4')
        uri2 = (
          await createRecord(pds2Url, account2, fullRecord(blob, other.probe, 'interop pds2'))
        ).uri
        return uri2
      })
      if (uri2) {
        let item2
        await report.check('second PDS: post is indexed and playable', async () => {
          item2 = await waitForPlayable(appviewUrl, uri2, Date.now() + timeoutMs)
          if (!item2) throw new Error(`not in getFeed within ${timeoutMs / 1000} s`)
          if (item2.author?.did !== account2.did) throw new Error(`author ${item2.author?.did}`)
          return item2.playlist
        })
        if (item2) await checkPlayback(report, item2, 'second PDS post')
      }
    }
  }
}

console.log(
  report.failures === 0 ? '\nAll checks passed.' : `\n${report.failures} check(s) failed.`,
)
process.exitCode = report.failures === 0 ? 0 : 1
