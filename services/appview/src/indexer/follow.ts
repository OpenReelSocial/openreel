import { parseDate } from './validate.ts'

/** The columns the indexer derives from an `app.bsky.graph.follow` record. */
export interface FollowFields {
  subjectDid: string
  createdAt: Date
}

// The DID syntax from the AT Protocol specification (https://atproto.com/specs/did).
const DID = /^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$/

/**
 * Checks a follow from the firehose and extracts the indexed columns, or
 * returns `undefined` for a record that is not a follow of a DID.
 *
 * `app.bsky.graph.follow` is Bluesky's Lexicon, which `@openreel/lexicons`
 * does not vendor (it authors only `social.openreel.*`), so this checks the
 * two fields the index uses by hand rather than validating the whole record:
 * `subject` is a DID and `createdAt` a datetime. Other fields (`via`, or any
 * Bluesky adds later) are ignored.
 */
export function readFollow(json: Record<string, unknown>): FollowFields | undefined {
  const { subject, createdAt } = json
  if (typeof subject !== 'string' || subject.length > 2048 || !DID.test(subject)) {
    return undefined
  }
  const created = typeof createdAt === 'string' ? parseDate(createdAt) : undefined
  if (created === undefined) return undefined
  return { subjectDid: subject, createdAt: created }
}
