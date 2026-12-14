import { purpose, type Database } from '@openreel/db'
import { sql, type Kysely } from 'kysely'

import type { FeedDefinition, SignalWeight } from './config.ts'

export interface SkeletonPage {
  feed: { post: string }[]
  cursor?: string
}

/** A feed this generator serves, keyed by its generator record's rkey. */
export interface Feed {
  /**
   * Returns one page; `cursor` is whatever the previous page returned.
   * `viewer` is the requesting account's DID when the request carried valid
   * service auth.
   */
  page(
    db: Kysely<Database>,
    limit: number,
    cursor: string | undefined,
    viewer?: string,
  ): Promise<SkeletonPage>
}

/**
 * How the baseline labeler's labels shape discovery feeds (every feed but
 * Following). Labels are the ones the AppView ingested into `label`, so the
 * AppView must subscribe to the same labeler (`LABELERS`).
 */
export interface LabelPolicy {
  /** DID of the baseline labeler; unset ignores labels entirely. */
  baselineLabeler?: string
  /**
   * Admit only posts the baseline labeler labeled `safe` (project plan
   * 5.8.1, safe-by-default). Off by default: nothing issues `safe` yet.
   */
  safeOnly?: boolean
}

export const NO_LABEL_POLICY: LabelPolicy = {}

/**
 * Whether the baseline labeler currently applies `val` to post `p` (alias
 * `p`), counting the post's record and, when `author`, its author's account.
 * Current means the stored label is not a negation and has not expired.
 */
function baselineLabel(labeler: string, val: string, author: boolean) {
  const subject = author
    ? sql`((l.uri = p.uri and (l.cid = '' or l.cid = p.cid)) or (l.uri = p.author_did and l.cid = ''))`
    : sql`(l.uri = p.uri and (l.cid = '' or l.cid = p.cid))`
  return sql<boolean>`exists (
    select 1 from label as l
    where l.src = ${labeler} and l.val = ${val} and not l.neg
      and (l.exp is null or l.exp > now()) and ${subject})`
}

/** `spam` from the baseline labeler on the post or its author; always false without one. */
function spamExpression(policy: LabelPolicy) {
  return policy.baselineLabeler === undefined
    ? sql<boolean>`false`
    : baselineLabel(policy.baselineLabeler, 'spam', true)
}

/**
 * Whether post `p` is listed: its author left `visibility` unset or set it to
 * `public`. Unlisted posts, and posts with a value this generator does not
 * recognize, stay out of every feed (Following included) but remain on the
 * author feed. {@link playablePosts} applies it, so every feed does.
 */
const listedPost = sql<boolean>`p.visibility = 'public'`

/**
 * Every listed, indexed post whose media is ready to play, aliased `p` (and
 * its media `m`). Every feed starts here, so a condition added here applies
 * to all of them.
 */
function playablePosts(db: Kysely<Database>) {
  return db
    .selectFrom('video_post as p')
    .innerJoin('video_media as m', (join) =>
      join.onRef('m.author_did', '=', 'p.author_did').onRef('m.video_cid', '=', 'p.video_cid'),
    )
    .where('m.status', '=', 'ready')
    .where(listedPost)
}

/** Thrown for a cursor this generator did not issue. */
export class InvalidCursorError extends Error {}

/** Thrown by a feed that depends on who is asking when the request is anonymous. */
export class ViewerRequiredError extends Error {}

/**
 * Cursor for (sort_at, uri) keyset paging: `<epoch ms>::<uri>`. The URI breaks
 * ties between posts with the same timestamp. sort_at is written from a JS Date
 * in the indexer, so millisecond precision loses nothing.
 */
export function encodeCursor(sortAt: Date, uri: string): string {
  return `${sortAt.getTime()}::${uri}`
}

export function decodeCursor(cursor: string): { sortAt: Date; uri: string } {
  const sep = cursor.indexOf('::')
  const ms = Number(cursor.slice(0, sep))
  const uri = cursor.slice(sep + 2)
  if (sep < 1 || !Number.isSafeInteger(ms) || !uri.startsWith('at://')) {
    throw new InvalidCursorError('malformed cursor')
  }
  return { sortAt: new Date(ms), uri }
}

/** Prefix of a chronological cursor once paging has reached the deprioritized spam. */
const SPAM_CURSOR = 'spam::'

/**
 * Newest first, no ranking: every indexed video whose media is ready to play.
 *
 * With a baseline labeler, posts it labeled `spam` come after every other
 * post (still newest first among themselves), and with `safeOnly` only posts
 * it labeled `safe` are admitted. The cursor keeps the keyset form; once
 * paging reaches the spam posts it is prefixed with `spam::`.
 */
export function chronological(policy: LabelPolicy = NO_LABEL_POLICY): Feed {
  const spam = spamExpression(policy)
  return {
    async page(db, limit, cursor) {
      let query = playablePosts(db)
        .select(['p.uri', 'p.sort_at', spam.as('spam')])
        .$if(policy.baselineLabeler !== undefined, (qb) => qb.orderBy(spam))
        .orderBy('p.sort_at', 'desc')
        .orderBy('p.uri', 'desc')
        .limit(limit)
      if (policy.safeOnly === true && policy.baselineLabeler !== undefined) {
        query = query.where(baselineLabel(policy.baselineLabeler, 'safe', false))
      }

      if (cursor !== undefined) {
        const inSpam = cursor.startsWith(SPAM_CURSOR)
        const after = decodeCursor(inSpam ? cursor.slice(SPAM_CURSOR.length) : cursor)
        query = query.where((eb) => {
          const older = eb.or([
            eb('p.sort_at', '<', after.sortAt),
            eb.and([eb('p.sort_at', '=', after.sortAt), eb('p.uri', '<', after.uri)]),
          ])
          if (policy.baselineLabeler === undefined) return older
          // Past the cursor in (spam, sort_at desc, uri desc) order.
          return inSpam ? eb.and([spam, older]) : eb.or([eb.and([eb.not(spam), older]), spam])
        })
      }

      const rows = await purpose('Select playable posts, newest first', () => query.execute())
      const last = rows.at(-1)
      return {
        feed: rows.map((row) => ({ post: row.uri })),
        // A short page is the end of the feed.
        ...(last !== undefined && rows.length === limit
          ? {
              cursor: `${last.spam ? SPAM_CURSOR : ''}${encodeCursor(last.sort_at, last.uri)}`,
            }
          : {}),
      }
    },
  }
}

/**
 * Newest first among the accounts the viewer follows (`app.bsky.graph.follow`
 * records the AppView indexed): plan tier 1, ranked by time alone. The
 * viewer's own posts are not included. Pages by the same keyset as
 * {@link chronological}.
 */
export const following: Feed = {
  async page(db, limit, cursor, viewer) {
    if (viewer === undefined) {
      throw new ViewerRequiredError('sign in to see videos from accounts you follow')
    }
    let query = playablePosts(db)
      .select(['p.uri', 'p.sort_at'])
      .where('p.author_did', 'in', (eb) =>
        eb.selectFrom('follow as f').select('f.subject_did').where('f.actor_did', '=', viewer),
      )
      .orderBy('p.sort_at', 'desc')
      .orderBy('p.uri', 'desc')
      .limit(limit)

    if (cursor !== undefined) {
      const after = decodeCursor(cursor)
      query = query.where((eb) =>
        eb.or([
          eb('p.sort_at', '<', after.sortAt),
          eb.and([eb('p.sort_at', '=', after.sortAt), eb('p.uri', '<', after.uri)]),
        ]),
      )
    }

    const rows = await purpose('Select playable posts by accounts the viewer follows', () =>
      query.execute(),
    )
    const last = rows.at(-1)
    return {
      feed: rows.map((row) => ({ post: row.uri })),
      ...(last !== undefined && rows.length === limit
        ? { cursor: encodeCursor(last.sort_at, last.uri) }
        : {}),
    }
  },
}

/** Deepest offset a weighted feed pages to; past this a cursor is rejected. */
const MAX_OFFSET = 10_000

function decodeOffset(cursor: string): number {
  const offset = /^\d{1,5}$/.test(cursor) ? Number(cursor) : NaN
  if (!(offset >= 0 && offset <= MAX_OFFSET)) throw new InvalidCursorError('malformed cursor')
  return offset
}

/**
 * Pseudo-views that pull a post's completion and like ratio toward the site-wide
 * mean, so a post with one view at 100% (or one viewer who liked it) does not
 * outrank one with dozens of views. A post with this many views is weighted half
 * its own rate, half the site's.
 */
export const PRIOR_VIEWS = 10

/**
 * Scores every playable post as a weighted sum of signals, each normalized to
 * 0-1 (project plan 5.5.4):
 *
 * - `views`: the post's view count over the highest view count of any
 *   playable post, so the most-viewed post scores 1;
 * - `likes`: likewise for the post's like count;
 * - `recency`: 1 when posted, halving every `halfLifeHours`;
 * - `completion`: the post's mean completion rate, smoothed toward the site's
 *   mean by {@link PRIOR_VIEWS};
 * - `likeRatio`: the share of accounts that shared a watch of the post that
 *   also like it, smoothed the same way. Only sharing accounts count on both
 *   sides: views are opt-in and likes are not, so likes over views would favor
 *   posts whose audience does not share watch history.
 *
 * A post with no views scores the site mean on the last two (0 when nothing on
 * the site has views).
 * Ties fall back to newest first. Scores move as views and likes arrive, so the cursor
 * is an offset rather than a keyset: a page can repeat or skip a post whose
 * rank changed since the previous page. Clients already drop repeats.
 */
export function weighted(weights: SignalWeight[], policy: LabelPolicy = NO_LABEL_POLICY): Feed {
  const spam = spamExpression(policy)
  const term = (w: SignalWeight) => {
    switch (w.signal) {
      case 'views':
        return sql<number>`${w.weight} * c.views`
      case 'likes':
        return sql<number>`${w.weight} * c.likes`
      case 'completion':
        return sql<number>`${w.weight} * c.completion`
      case 'likeRatio':
        return sql<number>`${w.weight} * c.like_ratio`
      case 'recency':
        return sql<number>`${w.weight} * exp(-ln(2) * extract(epoch from (now() - c.sort_at)) / 3600 / ${w.halfLifeHours ?? 24})`
    }
  }
  const score = sql.join(weights.map(term), sql` + `)
  const signals = new Intl.ListFormat('en').format(weights.map((w) => w.signal))

  return {
    async page(db, limit, cursor) {
      const offset = cursor === undefined ? 0 : decodeOffset(cursor)
      const candidates = playablePosts(db)
        .leftJoin('video_post_stats as s', 's.uri', 'p.uri')
        .select([
          'p.uri',
          'p.sort_at',
          sql<number>`coalesce(s.view_count, 0)::float8 / greatest(max(coalesce(s.view_count, 0)) over (), 1)`.as(
            'views',
          ),
          sql<number>`coalesce(s.like_count, 0)::float8 / greatest(max(coalesce(s.like_count, 0)) over (), 1)`.as(
            'likes',
          ),
          sql<number>`(coalesce(s.avg_completion_rate, 0) * coalesce(s.view_count, 0)
            + ${sql.lit(PRIOR_VIEWS)} * coalesce(
              sum(coalesce(s.avg_completion_rate, 0) * coalesce(s.view_count, 0)) over ()
                / nullif(sum(coalesce(s.view_count, 0)) over (), 0),
              0))::float8
            / (coalesce(s.view_count, 0) + ${sql.lit(PRIOR_VIEWS)})`.as('completion'),
          sql<number>`(coalesce(s.viewer_like_count, 0)
            + ${sql.lit(PRIOR_VIEWS)} * coalesce(
              (sum(coalesce(s.viewer_like_count, 0)) over ())::float8
                / nullif(sum(coalesce(s.viewer_count, 0)) over (), 0),
              0))::float8
            / (coalesce(s.viewer_count, 0) + ${sql.lit(PRIOR_VIEWS)})`.as('like_ratio'),
        ])
        .select(spam.as('spam'))
        .$if(policy.safeOnly === true && policy.baselineLabeler !== undefined, (qb) =>
          qb.where(baselineLabel(policy.baselineLabeler ?? '', 'safe', false)),
        )

      const rows = await purpose(`Score and rank playable posts by ${signals}`, () =>
        db
          .selectFrom(candidates.as('c'))
          .select(['c.uri', sql<number>`${score}`.as('score')])
          // Spam from the baseline labeler ranks below everything else.
          .orderBy('c.spam')
          .orderBy('score', 'desc')
          .orderBy('c.sort_at', 'desc')
          .orderBy('c.uri', 'desc')
          .limit(limit)
          .offset(offset)
          .execute(),
      )

      const next = offset + rows.length
      return {
        feed: rows.map((row) => ({ post: row.uri })),
        ...(rows.length === limit && next <= MAX_OFFSET ? { cursor: String(next) } : {}),
      }
    },
  }
}

/**
 * Builds each configured feed, keyed by ID (the generator record's rkey).
 * `policy` applies to the discovery feeds (chronological and weighted), not
 * Following: there the viewer chose whose videos to see.
 */
export function buildFeeds(
  definitions: FeedDefinition[],
  policy: LabelPolicy = NO_LABEL_POLICY,
): Record<string, Feed> {
  return Object.fromEntries(
    definitions.map((def) => {
      switch (def.ranking.type) {
        case 'chronological':
          return [def.id, chronological(policy)]
        case 'following':
          return [def.id, following]
        case 'weighted':
          return [def.id, weighted(def.ranking.weights, policy)]
      }
    }),
  )
}
