import { purpose, type Database } from '@openreel/db'
import type { SocialOpenreelVideoDefs } from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'

/**
 * A post's screening state as its author sees it
 * (`social.openreel.video.defs#moderationState`). Derived on read from what
 * the AppView already has; nothing stores the state itself:
 *
 * 1. `blocked`: the post or its author is taken down here
 *    (`moderation_takedown`), or the baseline labeler applies `!takedown` or
 *    `!hide` to either.
 * 2. `pending` / `failed`: the media pipeline has not finished, or gave up
 *    (`video_media.status`).
 * 3. `labeled`: the baseline labeler applies any other label to the post (a
 *    moderator confirmed the classifier's `nsfw`, say). Checked before
 *    `safe`, because the label is what viewers see.
 * 4. `approved`: the baseline labeler applies `safe`.
 * 5. The classifier's own outcome (`video_media.screening`, ADR-0013), for
 *    what labels cannot say yet: `review` (reported for a moderator),
 *    `failed` (unclassifiable, reported), `blocked` (taken down in Ozone but
 *    not here yet). Its `safe` waits for the label, so stays `pending`.
 * 6. Otherwise `pending`: not screened yet.
 *
 * Labels follow moderators' later decisions, so they win over the
 * classifier's first verdict. Post labels count when unpinned or pinned to
 * the indexed CID, as in feeds; account labels only when unpinned.
 */
export type ModerationState = SocialOpenreelVideoDefs.ModerationState

const BLOCKING_VALUES = new Set(['!takedown', '!hide'])

/** The DID in an AT-URI's authority, or `undefined` if it is not `at://did:…/`. */
export function uriAuthor(uri: string): string | undefined {
  const match = /^at:\/\/(did:[a-z]+:[a-zA-Z0-9._:%-]+)(\/|$)/.exec(uri)
  return match?.[1]
}

/**
 * States of the given posts by the baseline labeler's labels. Posts the
 * AppView has never indexed are left out, as are Bluesky posts (ADR-0015),
 * which OpenReel does not screen, unless they are taken down here: a
 * taken-down post's row is gone, but its takedown is not.
 *
 * Callers must only pass the requester's own posts.
 */
export async function moderationStates(
  db: Kysely<Database>,
  uris: string[],
  baselineLabeler: string,
): Promise<Map<string, ModerationState>> {
  const states = new Map<string, ModerationState>()
  if (uris.length === 0) return states
  const authors = [
    ...new Set(uris.map(uriAuthor).filter((did): did is string => did !== undefined)),
  ]
  const subjects = [...new Set([...uris, ...authors])]

  const [takedowns, posts, labels] = await Promise.all([
    purpose('Load takedowns of posts and their authors', () =>
      db
        .selectFrom('moderation_takedown')
        .select('subject')
        .where('subject', 'in', subjects)
        .execute(),
    ),
    purpose("Load posts' media and screening status", () =>
      db
        .selectFrom('video_post as p')
        .leftJoin('video_media as m', (join) =>
          join.onRef('m.author_did', '=', 'p.author_did').onRef('m.video_cid', '=', 'p.video_cid'),
        )
        .select(['p.uri', 'p.cid', 'p.author_did', 'p.source', 'm.status', 'm.screening'])
        .where('p.uri', 'in', uris)
        .execute(),
    ),
    purpose("Load the baseline labeler's effective labels on posts and authors", () =>
      db
        .selectFrom('label')
        .select(['uri', 'cid', 'val'])
        .where('src', '=', baselineLabeler)
        .where('uri', 'in', subjects)
        .where('neg', '=', false)
        .where((eb) => eb.or([eb('exp', 'is', null), eb('exp', '>', sql<Date>`now()`)]))
        .execute(),
    ),
  ])

  const takenDown = new Set(takedowns.map((row) => row.subject))
  const byUri = new Map(posts.map((row) => [row.uri, row]))
  const labelsOn = (uri: string, cid: string) =>
    labels.filter((l) => l.uri === uri && (l.cid === '' || l.cid === cid)).map((l) => l.val)

  for (const uri of uris) {
    const author = uriAuthor(uri)
    if (takenDown.has(uri) || (author !== undefined && takenDown.has(author))) {
      states.set(uri, 'blocked')
      continue
    }
    const post = byUri.get(uri)
    if (post?.source !== 'openreel') continue

    const onPost = labelsOn(uri, post.cid)
    const onAuthor = labelsOn(post.author_did, '')
    if ([...onPost, ...onAuthor].some((val) => BLOCKING_VALUES.has(val))) {
      states.set(uri, 'blocked')
    } else if (post.status === 'failed') {
      states.set(uri, 'failed')
    } else if (post.status !== 'ready') {
      states.set(uri, 'pending')
    } else if (onPost.some((val) => val !== 'safe')) {
      states.set(uri, 'labeled')
    } else if (onPost.includes('safe')) {
      states.set(uri, 'approved')
    } else if (post.screening === 'review') {
      states.set(uri, 'review')
    } else if (post.screening === 'failed') {
      states.set(uri, 'failed')
    } else if (post.screening === 'block') {
      states.set(uri, 'blocked')
    } else {
      states.set(uri, 'pending')
    }
  }
  return states
}
