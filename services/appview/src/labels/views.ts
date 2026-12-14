import { purpose, type Database } from '@openreel/db'
import type { ComAtprotoLabelDefs } from '@openreel/lexicons'
import type { Request, Response } from 'express'
import { sql, type Kysely } from 'kysely'

/** Request header naming the labelers whose labels a client wants. */
export const ACCEPT_LABELERS_HEADER = 'atproto-accept-labelers'
/** Response header naming the labelers whose labels were applied. */
export const CONTENT_LABELERS_HEADER = 'atproto-content-labelers'

/** Labels that, from a redacting labeler, remove the subject from the response. */
const REDACTING_VALUES = new Set(['!hide', '!takedown'])

/** At most this many labelers are honored from one header, as Bluesky's AppView does. */
const MAX_LABELERS = 20

/** The labelers whose labels a response carries, and which of them redact. */
export interface AcceptedLabelers {
  dids: string[]
  redact: Set<string>
}

export const NO_LABELERS: AcceptedLabelers = { dids: [], redact: new Set() }

/**
 * Parses `atproto-accept-labelers`: a comma-separated list of DIDs, each with
 * optional `;`-separated parameters, of which `redact` (or `redact=?1`, its
 * structured-field form) asks for content that labeler hides to be left out
 * rather than sent labeled. Entries that are not DIDs are ignored, as are
 * labelers this AppView does not subscribe to (`supported`): it has no
 * labels from them to attach.
 */
export function parseAcceptLabelers(
  header: string | string[] | undefined,
  supported: ReadonlySet<string>,
): AcceptedLabelers {
  if (header === undefined || supported.size === 0) return NO_LABELERS
  const value = Array.isArray(header) ? header.join(',') : header
  const dids: string[] = []
  const redact = new Set<string>()
  for (const item of value.split(',')) {
    const [rawDid = '', ...params] = item.split(';').map((part) => part.trim())
    const did = rawDid.replace(/^"(.*)"$/, '$1')
    if (!/^did:[a-z]+:[a-zA-Z0-9._:%-]+$/.test(did) || !supported.has(did)) continue
    if (!dids.includes(did)) {
      if (dids.length >= MAX_LABELERS) break
      dids.push(did)
    }
    if (params.some((p) => p === 'redact' || p === 'redact=?1')) redact.add(did)
  }
  return { dids, redact }
}

/** `atproto-content-labelers` for a response: the labelers applied, `;redact` where it applied. */
export function formatContentLabelers(accepted: AcceptedLabelers): string {
  return accepted.dids.map((did) => (accepted.redact.has(did) ? `${did};redact` : did)).join(',')
}

/**
 * Reads the labelers a request accepts and announces them on the response
 * (`atproto-content-labelers`), so a client knows whose labels it was sent
 * and whose redaction was applied. Nothing is announced when none apply.
 */
export function acceptLabelers(
  req: Request,
  res: Response,
  supported: ReadonlySet<string>,
): AcceptedLabelers {
  // The response depends on the header, so caches must key on it.
  res.vary(ACCEPT_LABELERS_HEADER)
  const accepted = parseAcceptLabelers(req.headers[ACCEPT_LABELERS_HEADER], supported)
  if (accepted.dids.length > 0)
    res.setHeader(CONTENT_LABELERS_HEADER, formatContentLabelers(accepted))
  return accepted
}

/** One subject to label: a record (URI and CID) and the account that wrote it. */
export interface LabelSubject {
  uri: string
  cid: string
  authorDid: string
}

/**
 * Effective labels for a page of subjects from the accepted labelers. Each
 * subject gets the labels on its record (unpinned, or pinned to the CID
 * served) and on its author's account. `hidden` holds the subjects a
 * redacting labeler marked `!hide` or `!takedown`; callers leave them out.
 *
 * Effective means the stored row for (labeler, subject, value) is not a
 * negation and has not expired, so the labels returned are already resolved.
 */
export async function labelSubjects(
  db: Kysely<Database>,
  subjects: LabelSubject[],
  accepted: AcceptedLabelers,
): Promise<{ labels: Map<string, ComAtprotoLabelDefs.Label[]>; hidden: Set<string> }> {
  const labels = new Map<string, ComAtprotoLabelDefs.Label[]>()
  const hidden = new Set<string>()
  if (subjects.length === 0 || accepted.dids.length === 0) return { labels, hidden }

  const uris = [...new Set(subjects.flatMap((s) => [s.uri, s.authorDid]))]
  const rows = await purpose('Load effective labels from accepted labelers', () =>
    db
      .selectFrom('label')
      .select(['src', 'uri', 'cid', 'val', 'cts', 'exp'])
      .where('uri', 'in', uris)
      .where('src', 'in', accepted.dids)
      .where('neg', '=', false)
      .where((eb) => eb.or([eb('exp', 'is', null), eb('exp', '>', sql<Date>`now()`)]))
      .orderBy('cts')
      .execute(),
  )

  const bySubject = new Map<string, typeof rows>()
  for (const row of rows) {
    const list = bySubject.get(row.uri) ?? []
    list.push(row)
    bySubject.set(row.uri, list)
  }

  for (const subject of subjects) {
    const applying = [
      ...(bySubject.get(subject.uri) ?? []).filter((r) => r.cid === '' || r.cid === subject.cid),
      ...(bySubject.get(subject.authorDid) ?? []).filter((r) => r.cid === ''),
    ]
    if (applying.some((r) => accepted.redact.has(r.src) && REDACTING_VALUES.has(r.val))) {
      hidden.add(subject.uri)
    }
    labels.set(
      subject.uri,
      applying.map((r) => ({
        src: r.src,
        uri: r.uri,
        ...(r.cid === '' ? {} : { cid: r.cid }),
        val: r.val,
        cts: r.cts.toISOString(),
        ...(r.exp === null ? {} : { exp: r.exp.toISOString() }),
      })),
    )
  }
  return { labels, hidden }
}
