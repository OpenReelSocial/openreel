import { purpose, type Database } from '@openreel/db'
import type { SocialOpenreelVideoDefs } from '@openreel/lexicons'
import type { Kysely } from 'kysely'

import { labelSubjects, NO_LABELERS, type AcceptedLabelers } from './labels/views.ts'

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b)
}

/** Public URLs of a blob's renditions; layout matches the media service's store. */
function mediaUrls(
  mediaPublicUrl: string,
  did: string,
  videoCid: string,
): { playlist: string; thumbnail: string } {
  const base = `${mediaPublicUrl}/${encodeURIComponent(did)}/${videoCid}`
  return { playlist: `${base}/playlist.m3u8`, thumbnail: `${base}/poster.jpg` }
}

/**
 * How Bluesky video posts (ADR-0015) are played and moderated. Without it,
 * hydration leaves them out, as when `BLUESKY_VIDEOS` is off.
 */
export interface BlueskyHydration {
  /** URL templates on Bluesky's video CDN; `{did}` and `{cid}` are filled in. */
  playlistUrl: string
  thumbnailUrl: string
  /** Avatar URL template on Bluesky's image CDN, for Bluesky authors' profiles. */
  avatarUrl: string
  /**
   * Bluesky's labeler. Its labels are applied to every Bluesky post as if
   * the client had asked for them with `;redact`: Bluesky's own `!takedown`
   * or `!hide` removes the post, and its other labels are attached for the
   * client to act on.
   */
  labeler?: string | undefined
}

/** Bluesky CDN URLs of a Bluesky post's video, from the configured templates. */
export function blueskyMediaUrls(
  bluesky: BlueskyHydration,
  did: string,
  videoCid: string,
): { playlist: string; thumbnail: string } {
  return {
    playlist: fillBlueskyUrl(bluesky.playlistUrl, did, videoCid),
    thumbnail: fillBlueskyUrl(bluesky.thumbnailUrl, did, videoCid),
  }
}

/** A Bluesky CDN URL template with `{did}` and `{cid}` filled in. */
export function fillBlueskyUrl(template: string, did: string, cid: string): string {
  return template.replaceAll('{did}', encodeURIComponent(did)).replaceAll('{cid}', cid)
}

/**
 * Turns post URIs into playable post views, preserving the given order. Posts
 * that are not indexed, or whose media is not ready, are left out: a client
 * cannot do anything useful with a video post it cannot play.
 *
 * Each view carries the effective labels from the `accepted` labelers on the
 * post or its author, and posts a redacting labeler hides are left out.
 *
 * `listedOnly` also leaves out posts whose author did not make them public
 * (`visibility` unlisted, or a value this AppView does not recognize). Feeds
 * set it, so a generator, ours or anyone's, cannot put an unlisted post in a
 * feed; the author feed does not.
 *
 * Bluesky posts (`source` `bluesky`) are played from Bluesky's CDN, so they
 * have no `video_media` row and are always considered playable; whether the
 * CDN still has the video is something only the client finds out. They are
 * included only with `bluesky`.
 */
export async function hydratePosts(
  db: Kysely<Database>,
  uris: string[],
  mediaPublicUrl: string,
  accepted: AcceptedLabelers = NO_LABELERS,
  {
    listedOnly = false,
    bluesky,
  }: { listedOnly?: boolean; bluesky?: BlueskyHydration | undefined } = {},
): Promise<SocialOpenreelVideoDefs.PostView[]> {
  if (uris.length === 0) return []

  const query = db
    .selectFrom('video_post as p')
    .innerJoin('actor as a', 'a.did', 'p.author_did')
    .leftJoin('video_media as m', (join) =>
      join.onRef('m.author_did', '=', 'p.author_did').onRef('m.video_cid', '=', 'p.video_cid'),
    )
    .leftJoin('video_post_stats as s', 's.uri', 'p.uri')
    .select([
      'p.uri',
      'p.cid',
      'p.author_did',
      'a.handle',
      'p.record',
      'p.video_cid',
      'p.aspect_width',
      'p.aspect_height',
      'p.indexed_at',
      'p.source',
      'm.width',
      'm.height',
      'm.duration_ms',
      's.like_count',
      's.comment_count',
    ])
    .where('p.uri', 'in', uris)
    .where((eb) => {
      const ready = eb.and([eb('p.source', '=', 'openreel'), eb('m.status', '=', 'ready')])
      return bluesky === undefined ? ready : eb.or([ready, eb('p.source', '=', 'bluesky')])
    })
    .$if(listedOnly, (qb) => qb.where('p.visibility', '=', 'public'))
  const rows = await purpose('Hydrate post views for skeleton', () => query.execute())

  const byUri = new Map(rows.map((row) => [row.uri, row]))
  const views: SocialOpenreelVideoDefs.PostView[] = []
  for (const uri of uris) {
    const row = byUri.get(uri)
    if (row === undefined || row.record === null || row.video_cid === null) continue

    const view: SocialOpenreelVideoDefs.PostView = {
      uri: row.uri,
      cid: row.cid,
      author: { did: row.author_did, ...(row.handle === null ? {} : { handle: row.handle }) },
      record: row.record,
      ...(row.source === 'bluesky' && bluesky !== undefined
        ? blueskyMediaUrls(bluesky, row.author_did, row.video_cid)
        : mediaUrls(mediaPublicUrl, row.author_did, row.video_cid)),
      indexedAt: row.indexed_at.toISOString(),
    }
    // The author's declared ratio wins; otherwise derive it from the rendition.
    if (row.aspect_width !== null && row.aspect_height !== null) {
      view.aspectRatio = { width: row.aspect_width, height: row.aspect_height }
    } else if (row.width !== null && row.height !== null) {
      const d = gcd(row.width, row.height)
      view.aspectRatio = { width: row.width / d, height: row.height / d }
    }
    if (row.duration_ms !== null && row.duration_ms > 0) view.durationMs = row.duration_ms
    // A post nobody has watched, liked, or commented on has no stats row yet.
    view.likeCount = row.like_count ?? 0
    view.commentCount = row.comment_count ?? 0
    views.push(view)
  }

  const subject = (view: SocialOpenreelVideoDefs.PostView) => ({
    uri: view.uri,
    cid: view.cid,
    authorDid: view.author.did,
  })
  const fromBluesky = new Set(rows.filter((row) => row.source === 'bluesky').map((row) => row.uri))
  const { labels, hidden } = await labelSubjects(
    db,
    views.filter((view) => !fromBluesky.has(view.uri)).map(subject),
    accepted,
  )
  if (fromBluesky.size > 0) {
    // Bluesky's own moderation always applies to its posts, whatever the
    // client accepts.
    const labeler = bluesky?.labeler
    const forBluesky: AcceptedLabelers =
      labeler === undefined
        ? accepted
        : {
            dids: accepted.dids.includes(labeler) ? accepted.dids : [...accepted.dids, labeler],
            redact: new Set([...accepted.redact, labeler]),
          }
    const extra = await labelSubjects(
      db,
      views.filter((view) => fromBluesky.has(view.uri)).map(subject),
      forBluesky,
    )
    for (const [uri, applied] of extra.labels) labels.set(uri, applied)
    for (const uri of extra.hidden) hidden.add(uri)
  }
  return views
    .filter((view) => !hidden.has(view.uri))
    .map((view) => {
      const applied = labels.get(view.uri) ?? []
      return applied.length === 0 ? view : { ...view, labels: applied }
    })
}
