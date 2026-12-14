/** Bluesky's post record. Only posts with a video embed are indexed (ADR-0015). */
export const BLUESKY_POST_COLLECTION = 'app.bsky.feed.post'

/**
 * Whether an AT-URI names a post OpenReel shows as a video, and so a valid
 * subject for an OpenReel like, comment, or watch event: an OpenReel video
 * post, or a Bluesky post (only those with a video are ever indexed, and
 * stats and comments are kept only for indexed posts).
 */
export function isVideoSubject(uri: string): boolean {
  const collection = uri.split('/')[3]
  return collection === 'social.openreel.video.post' || collection === BLUESKY_POST_COLLECTION
}

const VIDEO_EMBED = 'app.bsky.embed.video'
const RECORD_WITH_MEDIA_EMBED = 'app.bsky.embed.recordWithMedia'
/** Upper bounds from Bluesky's Lexicons, used to refuse obviously malformed records. */
const MAX_TEXT_LENGTH = 3000
const MAX_ALT_LENGTH = 10_000
/**
 * A CIDv1 in base32, the form blob refs take in JSON. The CID goes into a CDN
 * URL path, so nothing else is accepted.
 */
const BASE32_CID = /^b[a-z2-7]{20,100}$/

/** The columns the indexer derives from a Bluesky video post. */
export interface BlueskyVideoFields {
  /** The post's `text`. */
  caption: string | null
  /** CID of the video blob on the author's PDS; Bluesky's CDN keys its HLS by it. */
  videoCid: string
  aspectWidth: number | null
  aspectHeight: number | null
  createdAt: Date
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * The `app.bsky.embed.video` of a post, directly or as the media of a quote
 * post (`app.bsky.embed.recordWithMedia`); `undefined` for anything else.
 */
function videoEmbed(embed: unknown): Record<string, unknown> | undefined {
  if (!isRecord(embed)) return undefined
  if (embed['$type'] === VIDEO_EMBED) return embed
  if (embed['$type'] === RECORD_WITH_MEDIA_EMBED) {
    const media = embed['media']
    if (isRecord(media) && media['$type'] === VIDEO_EMBED) return media
  }
  return undefined
}

/** The CID of a blob in its JSON form (`{ $type: 'blob', ref: { $link } }`), if valid. */
function blobCid(blob: unknown): string | undefined {
  if (!isRecord(blob) || blob['$type'] !== 'blob') return undefined
  const mimeType = blob['mimeType']
  if (typeof mimeType !== 'string' || !mimeType.startsWith('video/')) return undefined
  const ref = blob['ref']
  const link = isRecord(ref) ? ref['$link'] : undefined
  return typeof link === 'string' && BASE32_CID.test(link) ? link : undefined
}

/**
 * Checks an `app.bsky.feed.post` from Bluesky and extracts the indexed
 * columns, or returns `undefined` for anything OpenReel does not show:
 *
 * - posts without a video embed (text, images, links, plain quotes), which
 *   is nearly every post;
 * - replies, which only make sense in their thread;
 * - videos Bluesky presents as GIFs (`presentation: 'gif'`): short silent
 *   loops, not reels;
 * - records that do not have the shape Bluesky's Lexicon gives them.
 *
 * `app.bsky.*` Lexicons are not vendored (`@openreel/lexicons` authors only
 * `social.openreel.*`), so, as for follows, the fields the index uses are
 * checked by hand and the rest of the record is kept as written.
 */
export function readBlueskyVideoPost(
  json: Record<string, unknown>,
): BlueskyVideoFields | undefined {
  if (json['$type'] !== undefined && json['$type'] !== BLUESKY_POST_COLLECTION) return undefined
  const { text, createdAt, reply } = json
  if (reply !== undefined) return undefined
  if (typeof text !== 'string' || text.length > MAX_TEXT_LENGTH) return undefined
  if (typeof createdAt !== 'string') return undefined
  const created = new Date(createdAt)
  if (Number.isNaN(created.getTime())) return undefined

  const video = videoEmbed(json['embed'])
  if (video === undefined || video['presentation'] === 'gif') return undefined
  const videoCid = blobCid(video['video'])
  if (videoCid === undefined) return undefined
  const alt = video['alt']
  if (alt !== undefined && (typeof alt !== 'string' || alt.length > MAX_ALT_LENGTH)) {
    return undefined
  }

  const ratio = isRecord(video['aspectRatio']) ? video['aspectRatio'] : undefined
  const width = positiveInt(ratio?.['width'])
  const height = positiveInt(ratio?.['height'])
  return {
    caption: text === '' ? null : text,
    videoCid,
    aspectWidth: width !== undefined && height !== undefined ? width : null,
    aspectHeight: width !== undefined && height !== undefined ? height : null,
    createdAt: created,
  }
}
