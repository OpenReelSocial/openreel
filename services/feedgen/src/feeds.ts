import { purpose, type Database } from '@openreel/db'
import { sql, type ExpressionBuilder, type Kysely } from 'kysely'

import type { SignalWeight } from './config.ts'

export interface SkeletonPage {
  feed: { post: string }[]
  cursor?: string
}

/** A feed this generator serves, keyed by its generator record's rkey. */
export interface Feed {
  /** `viewer` is set only when the request carried valid service auth. */
  page(
    db: Kysely<Database>,
    limit: number,
    cursor: string | undefined,
    viewer?: string,
  ): Promise<SkeletonPage>
}

/**
 * How labels shape discovery feeds (every feed but Following). Labels come from
 * the AppView's `label` table, so the AppView must subscribe to the same
 * labelers (`LABELERS`).
 */
export interface LabelPolicy {
  /** Unset ignores labels entirely. */
  baselineLabeler?: string
  /** Admit only posts the baseline labeler labeled `safe`. Nothing issues `safe` yet. */
  safeOnly?: boolean
  /**
   * Admit Bluesky video posts (ADR-0015). Off by default because our classifier
   * never scans them. On, a Bluesky post needs no self-labels and no label from
   * `blueskyLabeler`, and under `safeOnly` still needs the baseline `safe` label.
   */
  blueskyDiscovery?: boolean
  blueskyLabeler?: string
}

export const NO_LABEL_POLICY: LabelPolicy = {}

const postSubject = sql`(l.uri = p.uri and (l.cid = '' or l.cid = p.cid))`
const postOrAuthorSubject = sql`(${postSubject} or (l.uri = p.author_did and l.cid = ''))`

/** Whether `labeler` currently applies `val` to post `p` (or, with `author`, its author). */
function baselineLabel(labeler: string, val: string, author: boolean) {
  return sql<boolean>`exists (
    select 1 from label as l
    where l.src = ${labeler} and l.val = ${val} and not l.neg
      and (l.exp is null or l.exp > now()) and ${author ? postOrAuthorSubject : postSubject})`
}

export function spamExpression(policy: LabelPolicy) {
  return policy.baselineLabeler === undefined
    ? sql<boolean>`false`
    : baselineLabel(policy.baselineLabeler, 'spam', true)
}

/**
 * Unlisted posts, and visibility values this generator does not recognize,
 * stay out of every feed (Following included) but remain on the author feed.
 */
const listedPost = sql<boolean>`p.visibility = 'public'`

/** Bluesky posts (ADR-0015) play from Bluesky's CDN and have no renditions of ours. */
const playable = sql<boolean>`((p.source = 'openreel' and m.status = 'ready') or p.source = 'bluesky')`

/** Every feed starts here, so a condition added here applies to all of them. */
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
 * No self-labels on the record (`labels.values`, which Bluesky's composer
 * writes for adult content) and no current label from Bluesky's labeler.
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
      and ${postOrAuthorSubject})`
  return sql<boolean>`(${selfLabels} and not ${labeled})`
}

/**
 * The posts discovery feeds may show. A rule that withholds a post from
 * discovery but not from Following belongs here.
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

export class InvalidCursorError extends Error {}

export class ViewerRequiredError extends Error {}

/**
 * Keyset cursor `<epoch ms>::<uri>`; the URI breaks timestamp ties. sort_at is
 * written from a JS Date, so millisecond precision loses nothing.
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

function olderThan(
  eb: ExpressionBuilder<{ p: Database['video_post'] }, 'p'>,
  after: { sortAt: Date; uri: string },
) {
  return eb.or([
    eb('p.sort_at', '<', after.sortAt),
    eb.and([eb('p.sort_at', '=', after.sortAt), eb('p.uri', '<', after.uri)]),
  ])
}

export function recency(halfLifeHours: number) {
  return sql<number>`exp(-ln(2) * extract(epoch from (now() - c.sort_at)) / 3600 / ${halfLifeHours})`
}

/** Prefix of a chronological cursor once paging has reached the deprioritized spam. */
const SPAM_CURSOR = 'spam::'

/** Newest first. Baseline-labeled spam comes after everything else, still newest first. */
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
          const older = olderThan(eb, after)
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

/** Newest first among the accounts the viewer follows, excluding the viewer's own posts. */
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
      query = query.where((eb) => olderThan(eb, after))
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

/** Deepest offset a ranked feed pages to; past this a cursor is rejected. */
export const MAX_OFFSET = 10_000

export function decodeOffset(cursor: string): number {
  const offset = /^\d{1,5}$/.test(cursor) ? Number(cursor) : NaN
  if (!(offset >= 0 && offset <= MAX_OFFSET)) throw new InvalidCursorError('malformed cursor')
  return offset
}

export function offsetPage(rows: { uri: string }[], offset: number, limit: number): SkeletonPage {
  const next = offset + rows.length
  return {
    feed: rows.map((row) => ({ post: row.uri })),
    ...(rows.length === limit && next <= MAX_OFFSET ? { cursor: String(next) } : {}),
  }
}

/**
 * Pseudo-views that pull a post's completion and like ratio toward the site-wide
 * mean, so a post with one view at 100% does not outrank one with dozens.
 */
const PRIOR_VIEWS = 10

/**
 * Scores every discoverable post as a weighted sum of signals, each normalized
 * to 0-1:
 *
 * - `views`, `likes`: over the highest count of any candidate;
 * - `recency`: 1 when posted, halving every `halfLifeHours`;
 * - `completion`: mean completion rate, smoothed toward the site mean;
 * - `likeRatio`: share of accounts that shared a watch of the post that also
 *   like it, smoothed the same way. Only sharing accounts count on both sides:
 *   views are opt-in and likes are not, so likes over views would favor posts
 *   whose audience does not share watch history.
 *
 * Scores move as engagement arrives, so the cursor is an offset rather than a
 * keyset: a page can repeat or skip a post whose rank changed. Clients already
 * drop repeats.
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
        return sql<number>`${w.weight} * ${recency(w.halfLifeHours ?? 24)}`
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
          .orderBy('c.spam')
          .orderBy('score', 'desc')
          .orderBy('c.sort_at', 'desc')
          .orderBy('c.uri', 'desc')
          .limit(limit)
          .offset(offset)
          .execute(),
      )
      return offsetPage(rows, offset, limit)
    },
  }
}

/** Share of a Friends of friends score that comes from the follow graph; recency is the rest. */
const DISCOVERY_GRAPH_WEIGHT = 0.6
const DISCOVERY_HALF_LIFE_HOURS = 48

/**
 * Posts by accounts the viewer does not follow. Second-degree creators (followed
 * by the viewer's follows) come first, scored by how many of the viewer's
 * follows follow them; everyone else follows, scored by follower count, so the
 * feed never runs dry. Each score blends that reach with recency.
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
      // Distinct accounts, since an account can write two follow records of one subject.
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
      const score = sql<number>`${DISCOVERY_GRAPH_WEIGHT} * ${reach01} + ${1 - DISCOVERY_GRAPH_WEIGHT} * ${recency(DISCOVERY_HALF_LIFE_HOURS)}`

      const rows = await purpose('Rank posts by creators in the extended follow graph', () =>
        db
          .selectFrom(candidates.as('c'))
          .select(['c.uri', score.as('score')])
          .orderBy('c.spam')
          .orderBy('c.second_degree', 'desc')
          .orderBy('score', 'desc')
          .orderBy('c.sort_at', 'desc')
          .orderBy('c.uri', 'desc')
          .limit(limit)
          .offset(offset)
          .execute(),
      )
      return offsetPage(rows, offset, limit)
    },
  }
}
