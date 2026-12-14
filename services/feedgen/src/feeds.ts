import { purpose, type Database } from '@openreel/db'
import { sql, type Kysely } from 'kysely'

import type { SignalWeight } from './config.ts'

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
  /**
   * Admit Bluesky video posts (ADR-0015) to discovery feeds. Off by default:
   * they are not scanned by our classifier, so only Following (accounts the
   * viewer chose) shows them. On, a Bluesky post is admitted only if it
   * carries no self-labels and no label from `blueskyLabeler`, and never
   * under `safeOnly` unless the baseline labeler labeled it `safe`.
   */
  blueskyDiscovery?: boolean
  /** Bluesky's labeler, whose labels keep a Bluesky post out of discovery. */
  blueskyLabeler?: string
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
export function spamExpression(policy: LabelPolicy) {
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
 * Whether post `p` can be played: an OpenReel post whose renditions are ready
 * (`m`), or a Bluesky post (ADR-0015), which plays from Bluesky's CDN and has
 * no renditions of ours. The AppView leaves Bluesky posts out while
 * `BLUESKY_VIDEOS` is off, and removes them when it is turned off.
 */
const playable = sql<boolean>`((p.source = 'openreel' and m.status = 'ready') or p.source = 'bluesky')`

/**
 * Every listed, indexed post that can be played, aliased `p` (and its media
 * `m`, absent for Bluesky posts). Every feed starts here, so a condition
 * added here applies to all of them.
 */
function playablePosts(db: Kysely<Database>) {
  return db
    .selectFrom('video_post as p')
    .leftJoin('video_media as m', (join) =>
      join.onRef('m.author_did', '=', 'p.author_did').onRef('m.video_cid', '=', 'p.video_cid'),
    )
    .where(playable)
    .where(listedPost)
}

/**
 * Whether Bluesky post `p` may enter discovery: no self-labels on the record
 * (`labels.values`, which Bluesky's composer writes for adult content) and
 * no current label from Bluesky's labeler on the post or its author.
 */
function blueskyDiscoverable(policy: LabelPolicy) {
  const selfLabels = sql<boolean>`coalesce(jsonb_array_length(case
      when jsonb_typeof(p.record->'labels'->'values') = 'array' then p.record->'labels'->'values'
    end), 0) = 0`
  if (policy.blueskyLabeler === undefined) return selfLabels
  const labeled = sql<boolean>`exists (
    select 1 from label as l
    where l.src = ${policy.blueskyLabeler} and not l.neg
      and (l.exp is null or l.exp > now())
      and ((l.uri = p.uri and (l.cid = '' or l.cid = p.cid)) or (l.uri = p.author_did and l.cid = '')))`
  return sql<boolean>`(${selfLabels} and not ${labeled})`
}

/**
 * The posts discovery feeds (every feed but Following) may show: playable,
 * and with `safeOnly` only those the baseline labeler labeled `safe`. Bluesky
 * posts only with `blueskyDiscovery`, and then only unlabeled ones. A rule
 * that withholds a post from discovery but not from Following belongs here,
 * so every discovery feed applies it.
 */
export function discoverablePosts(db: Kysely<Database>, policy: LabelPolicy) {
  return playablePosts(db)
    .where(
      policy.blueskyDiscovery === true
        ? sql<boolean>`(p.source <> 'bluesky' or ${blueskyDiscoverable(policy)})`
        : sql<boolean>`p.source <> 'bluesky'`,
    )
    .$if(policy.safeOnly === true && policy.baselineLabeler !== undefined, (qb) =>
      qb.where(baselineLabel(policy.baselineLabeler ?? '', 'safe', false)),
    )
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
      let query = discoverablePosts(db, policy)
        .select(['p.uri', 'p.sort_at', spam.as('spam')])
        .$if(policy.baselineLabeler !== undefined, (qb) => qb.orderBy(spam))
        .orderBy('p.sort_at', 'desc')
        .orderBy('p.uri', 'desc')
        .limit(limit)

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
export const MAX_OFFSET = 10_000

export function decodeOffset(cursor: string): number {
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
      const candidates = discoverablePosts(db, policy)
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

/** Share of a Friends of friends score that comes from the follow graph; recency is the rest. */
export const DISCOVERY_GRAPH_WEIGHT = 0.6
/** Hours for a Friends of friends post's recency to halve. */
export const DISCOVERY_HALF_LIFE_HOURS = 48

/**
 * Social discovery (plan tier 1, "videos from creators within the user's
 * extended follow graph"): playable posts by accounts that the people the
 * viewer follows follow, and that the viewer does not follow yet. Reads only
 * the public follow graph (`app.bsky.graph.follow` records the AppView
 * indexed).
 *
 * Each post scores {@link DISCOVERY_GRAPH_WEIGHT} times its creator's reach
 * plus the rest times recency (halving every
 * {@link DISCOVERY_HALF_LIFE_HOURS}):
 *
 * - **Second-degree creators come first.** Their reach is how many of the
 *   viewer's follows follow them, over the most any candidate has.
 * - **Then everyone else the viewer does not follow,** so the feed does not
 *   run dry and still has something for a viewer whose follows follow no one
 *   new (or who follows no one). Their reach is their follower count across
 *   the indexed graph, over the most any of them has. With no follows indexed
 *   at all, that is newest first.
 *
 * The viewer's own posts and posts by accounts they follow (which Following
 * shows) are left out. It is a discovery feed, so the label policy applies:
 * `spam` sinks below everything, and safe-only admits only `safe` posts.
 * Pages by offset, like {@link weighted}.
 */
export function socialDiscovery(policy: LabelPolicy = NO_LABEL_POLICY): Feed {
  const spam = spamExpression(policy)
  return {
    async page(db, limit, cursor, viewer) {
      if (viewer === undefined) {
        throw new ViewerRequiredError('sign in to see videos from your extended follow graph')
      }
      const offset = cursor === undefined ? 0 : decodeOffset(cursor)
      const followed = db.selectFrom('follow').select('subject_did').where('actor_did', '=', viewer)
      // Per creator: how many of the viewer's follows follow them (`via`),
      // and how many accounts follow them at all. Distinct accounts, since an
      // account can write two follow records of one subject.
      const reach = db
        .selectFrom('follow as f')
        .select([
          'f.subject_did as did',
          sql<number>`count(distinct f.actor_did) filter (where f.actor_did in (${followed}))`.as(
            'via',
          ),
          sql<number>`count(distinct f.actor_did)`.as('followers'),
        ])
        .groupBy('f.subject_did')

      const candidates = discoverablePosts(db, policy)
        .leftJoin(reach.as('r'), 'r.did', 'p.author_did')
        .select([
          'p.uri',
          'p.sort_at',
          spam.as('spam'),
          sql<boolean>`coalesce(r.via, 0) > 0`.as('second_degree'),
          sql<number>`coalesce(r.via, 0)`.as('via'),
          sql<number>`coalesce(r.followers, 0)`.as('followers'),
        ])
        .where('p.author_did', '!=', viewer)
        .where('p.author_did', 'not in', followed)

      const reach01 = sql<number>`case when c.second_degree
          then c.via::float8 / greatest(max(c.via) over (partition by c.second_degree), 1)
          else c.followers::float8 / greatest(max(c.followers) over (partition by c.second_degree), 1)
        end`
      const recency = sql<number>`exp(-ln(2) * extract(epoch from (now() - c.sort_at)) / 3600 / ${DISCOVERY_HALF_LIFE_HOURS})`
      const score = sql<number>`${DISCOVERY_GRAPH_WEIGHT} * ${reach01} + ${1 - DISCOVERY_GRAPH_WEIGHT} * ${recency}`

      const rows = await purpose('Rank posts by creators in the extended follow graph', () =>
        db
          .selectFrom(candidates.as('c'))
          .select(['c.uri', score.as('score')])
          // Spam from the baseline labeler ranks below everything else.
          .orderBy('c.spam')
          .orderBy('c.second_degree', 'desc')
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
