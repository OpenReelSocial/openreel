import { jsonToLex } from '@atproto/lexicon'
import { purpose, type Database } from '@openreel/db'
import type { Kysely } from 'kysely'

import { BLUESKY_POST_COLLECTION, readBlueskyVideoPost } from '../indexer/bluesky-post.ts'
import type { IdentityResolver, Indexer } from '../indexer/indexer.ts'
import type { LabelerResolver } from '../labels/identity.ts'
import { storeLabel } from '../labels/subscription.ts'
import { LabelRejected, verifyLabel, type VerifiedLabel } from '../labels/verify.ts'
import type { PublicJsonFetch } from '../public-http.ts'

/** Records read from an author's repository when they enter the scope: one page, newest first. */
export const BACKFILL_RECORDS = 100
/** Pages of an author's labels read from Bluesky's labeler when they enter the scope. */
const LABEL_PAGES = 4
const LABEL_PAGE_SIZE = 250

const RKEY = /^[a-zA-Z0-9._:~-]{1,512}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Indexes the video posts among an author's newest {@link BACKFILL_RECORDS}
 * posts, read with `com.atproto.repo.listRecords` from the PDS their DID
 * document names. This is how an author who has just been followed (or
 * allow-listed) arrives with recent videos rather than only future ones;
 * Jetstream carries only what happens after they enter the scope.
 *
 * The PDS is chosen by the author, so it is fetched only through the
 * public-only client. Records are trusted as far as Jetstream's are: neither
 * path checks the repository signature. Returns how many videos were indexed.
 */
export async function backfillPosts(
  did: string,
  deps: { identity: IdentityResolver; fetchJson: PublicJsonFetch; indexer: Indexer },
): Promise<number> {
  const identity = await deps.identity.resolve(did)
  if (identity.pds === undefined) throw new Error(`${did} names no PDS`)
  const url = new URL('/xrpc/com.atproto.repo.listRecords', identity.pds)
  url.searchParams.set('repo', did)
  url.searchParams.set('collection', BLUESKY_POST_COLLECTION)
  url.searchParams.set('limit', String(BACKFILL_RECORDS))
  const res = await deps.fetchJson(url)
  if (res.status !== 200 || !isRecord(res.body) || !Array.isArray(res.body['records'])) {
    throw new Error(`listRecords for ${did} answered HTTP ${res.status}`)
  }

  let indexed = 0
  const prefix = `at://${did}/${BLUESKY_POST_COLLECTION}/`
  for (const item of res.body['records']) {
    if (!isRecord(item) || !isRecord(item['value'])) continue
    const { uri, cid, value } = item
    if (typeof uri !== 'string' || !uri.startsWith(prefix) || typeof cid !== 'string') continue
    const rkey = uri.slice(prefix.length)
    // Most posts have no video; skip them before touching the database.
    if (!RKEY.test(rkey) || readBlueskyVideoPost(value) === undefined) continue
    await deps.indexer.handle({
      kind: 'commit',
      did,
      time_us: Date.now() * 1000,
      commit: {
        operation: 'create',
        collection: BLUESKY_POST_COLLECTION,
        rkey,
        cid,
        record: value,
      },
    })
    indexed++
  }
  return indexed
}

/**
 * Stores the labels Bluesky's labeler has already issued on an author's
 * account and records, read with `com.atproto.label.queryLabels`, so a post
 * Bluesky labeled before the author entered the scope is not shown
 * unlabeled. The label stream (which starts live and keeps only in-scope
 * subjects) covers everything after. Every label is verified against the
 * labeler's key, exactly as on the stream. Returns how many were stored.
 */
export async function backfillLabels(
  did: string,
  deps: {
    db: Kysely<Database>
    labeler: string
    resolver: LabelerResolver
    fetchJson: PublicJsonFetch
  },
): Promise<number> {
  const labeler = await deps.resolver.resolve(deps.labeler)
  if (labeler.endpoint === undefined || labeler.signingKey === undefined) {
    throw new Error(`${deps.labeler} has no labeler endpoint or label key`)
  }
  const accepted: VerifiedLabel[] = []
  let cursor: string | undefined
  for (let page = 0; page < LABEL_PAGES; page++) {
    const url = new URL('/xrpc/com.atproto.label.queryLabels', labeler.endpoint)
    url.searchParams.append('uriPatterns', did)
    url.searchParams.append('uriPatterns', `at://${did}/*`)
    url.searchParams.set('sources', deps.labeler)
    url.searchParams.set('limit', String(LABEL_PAGE_SIZE))
    if (cursor !== undefined) url.searchParams.set('cursor', cursor)
    const res = await deps.fetchJson(url)
    if (res.status !== 200 || !isRecord(res.body) || !Array.isArray(res.body['labels'])) {
      throw new Error(`queryLabels for ${did} answered HTTP ${res.status}`)
    }
    for (const raw of res.body['labels']) {
      // The labeler answers patterns, but check the subject is really this author's.
      const uri = isRecord(raw) ? raw['uri'] : undefined
      if (typeof uri !== 'string' || (uri !== did && !uri.startsWith(`at://${did}/`))) continue
      try {
        accepted.push(await verifyLabel(jsonToLex(raw), deps.labeler, labeler.signingKey))
      } catch (error) {
        if (!(error instanceof LabelRejected)) throw error
        console.warn(`[bluesky] rejected label from ${deps.labeler}: ${error.message}`)
      }
    }
    const next = res.body['cursor']
    if (typeof next !== 'string' || next === '' || res.body['labels'].length < LABEL_PAGE_SIZE) {
      break
    }
    cursor = next
  }
  if (accepted.length > 0) {
    await purpose(`Store ${accepted.length} backfilled Bluesky labels`, () =>
      deps.db.transaction().execute(async (tx) => {
        for (const label of accepted) await storeLabel(tx, label)
      }),
    )
  }
  return accepted.length
}
