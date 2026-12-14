import { purpose, type Database } from '@openreel/db'
import { sql, type Kysely } from 'kysely'

import type { PersonalizedMethod, SignalWeight } from './config.ts'
import {
  decodeOffset,
  discoverablePosts,
  MAX_OFFSET,
  NO_LABEL_POLICY,
  spamExpression,
  ViewerRequiredError,
  weighted,
  type Feed,
  type LabelPolicy,
} from './feeds.ts'

/*
 * Tier-2 personalized feeds (ADR-0014). Everything is computed per request
 * from the AppView's index; nothing about the viewer is stored. A request
 * only reaches here with a viewer when the app has the viewer's consent for
 * this feed (it sends no service-auth token otherwise).
 */

/** A published watch at least this complete counts as finishing the video. */
export const FINISHED_RATE = 0.8
/** Only likes and finished watches this recent count. */
export const ENGAGEMENT_WINDOW_DAYS = 90
/** The viewer's newest liked or finished posts that make up their interests. */
export const INTEREST_LIMIT = 200
/**
 * Collaborative filtering recommends a post once at least this many other
 * accounts liked or finished both it and one of the viewer's interests. One
 * is enough (ADR-0014): with few viewers, a higher bar left the feed with
 * nothing to rank. Posts with more co-engagers still score higher.
 */
export const MIN_CO_ENGAGERS = 1
/** Share of a personalized score from the feed's method; recency is the rest. */
export const RELEVANCE_WEIGHT = 0.8
/** Hours for a personalized post's recency to halve. */
export const PERSONAL_HALF_LIFE_HOURS = 72
/** The hybrid feed gives every this-many-th slot to exploration (5: 20%). */
export const EXPLORATION_EVERY = 5
/** Exploration picks posts with fewer views than this. */
export const EXPLORATION_MAX_VIEWS = 10
/** What every personalized feed shows a viewer with no interests yet: Trending. */
export const COLD_START_WEIGHTS: SignalWeight[] = [
  { signal: 'completion', weight: 0.4 },
  { signal: 'likeRatio', weight: 0.3 },
  { signal: 'recency', weight: 0.3, halfLifeHours: 24 },
]

const window = sql`now() - ${sql.lit(ENGAGEMENT_WINDOW_DAYS)} * interval '1 day'`

/** The viewer's interests, with how often each tag and creator occurs in them. */
interface Interests {
  uris: string[]
  /** Lower-cased tag → interest posts carrying it. */
  tags: Record<string, number>
  /** Creator DID → interest posts by them. */
  creators: Record<string, number>
}

/**
 * Posts the viewer liked, or watched at least {@link FINISHED_RATE} of, in the
 * last {@link ENGAGEMENT_WINDOW_DAYS} days: the newest
 * {@link INTEREST_LIMIT} that are still indexed.
 */
async function loadInterests(db: Kysely<Database>, viewer: string): Promise<Interests> {
  const { rows } = await purpose("Load the viewer's liked and finished posts", () =>
    sql<{ uri: string; author_did: string; tags: string[] }>`
      select i.uri, p.author_did,
        array(
          select distinct lower(t.tag) from jsonb_array_elements_text(
            case when jsonb_typeof(p.record -> 'tags') = 'array'
              then p.record -> 'tags' else '[]'::jsonb end) as t(tag)
        ) as tags
      from (
        select e.uri, max(e.at) as at from (
          select subject_uri as uri, created_at as at from video_like
            where actor_did = ${viewer} and created_at > ${window}
          union all
          select subject_uri, created_at from watch_event
            where actor_did = ${viewer} and completion_rate >= ${FINISHED_RATE}
              and created_at > ${window}
        ) as e
        group by e.uri
        order by at desc
        limit ${INTEREST_LIMIT}
      ) as i
      join video_post as p on p.uri = i.uri`.execute(db),
  )
  const tags: Record<string, number> = {}
  const creators: Record<string, number> = {}
  for (const row of rows) {
    creators[row.author_did] = (creators[row.author_did] ?? 0) + 1
    for (const tag of row.tags) tags[tag] = (tags[tag] ?? 0) + 1
  }
  return { uris: rows.map((row) => row.uri), tags, creators }
}

/**
 * Item-item collaborative filtering over likes and finished watches. For each
 * post another account engaged with, the sum over the viewer's interests of
 * `1 / sqrt(engagers(interest) × engagers(post))` per account that engaged
 * with both: co-engagement normalized like cosine similarity, so a post
 * everyone engages with does not win by popularity alone. Other accounts'
 * records enter only as these counts.
 */
function coEngagement(interests: string[], viewer: string) {
  return sql<{ uri: string; cf: number }>`(
    with positive as (
      select actor_did, subject_uri as uri from video_like where created_at > ${window}
      union
      select actor_did, subject_uri from watch_event
        where completion_rate >= ${FINISHED_RATE} and created_at > ${window}
    ),
    engagers as (select uri, count(*)::float8 as n from positive group by uri)
    select b.uri, sum(1 / sqrt(ea.n * eb.n)) as cf
    from positive as a
    join positive as b on b.actor_did = a.actor_did and b.uri <> a.uri
    join engagers as ea on ea.uri = a.uri
    join engagers as eb on eb.uri = b.uri
    where a.uri = any(${interests}::text[]) and a.actor_did <> ${viewer}
    group by b.uri
    having count(distinct a.actor_did) >= ${MIN_CO_ENGAGERS}
  )`.as('co')
}

/**
 * A personalized feed (ADR-0014): every discoverable post the viewer has not
 * liked or watched and did not post, scored by `method`:
 *
 * - `contentBased`: for each of the post's distinct tags, how many of the
 *   viewer's interests carry it, plus how many interests are by its creator;
 * - `collaborative`: {@link coEngagement};
 * - `hybrid`: half each (each normalized first), with every
 *   {@link EXPLORATION_EVERY}th slot given to exploration: posts neither
 *   method matched, with fewer than {@link EXPLORATION_MAX_VIEWS} views, by
 *   creators the viewer has not liked or finished anything from, newest
 *   first.
 *
 * The method's score is normalized to 0-1 and weighted
 * {@link RELEVANCE_WEIGHT}, recency the rest. Posts the method matched come
 * first; then the rest, newest first, so the feed does not end early.
 *
 * A viewer with no interests yet gets Trending ({@link COLD_START_WEIGHTS}).
 * An anonymous request is refused rather than served something unpersonal
 * under a personal name. The label policy applies as for every discovery
 * feed. Pages by offset, like {@link weighted}.
 */
export function personalized(
  method: PersonalizedMethod,
  policy: LabelPolicy = NO_LABEL_POLICY,
): Feed {
  const spam = spamExpression(policy)
  const coldStart = weighted(COLD_START_WEIGHTS, policy)
  const usesContent = method !== 'collaborative'
  const usesCf = method !== 'contentBased'

  return {
    async page(db, limit, cursor, viewer) {
      if (viewer === undefined) {
        throw new ViewerRequiredError(
          'personalized feeds need to know who is asking: sign in and allow this feed',
        )
      }
      const offset = cursor === undefined ? 0 : decodeOffset(cursor)
      const interests = await loadInterests(db, viewer)
      if (interests.uris.length === 0) return coldStart.page(db, limit, cursor, viewer)

      const content = usesContent
        ? sql<number>`(coalesce((
              select sum((${JSON.stringify(interests.tags)}::jsonb ->> t.tag)::float8)
              from (
                select distinct lower(x.tag) as tag from jsonb_array_elements_text(
                  case when jsonb_typeof(p.record -> 'tags') = 'array'
                    then p.record -> 'tags' else '[]'::jsonb end) as x(tag)
              ) as t), 0)
            + coalesce((${JSON.stringify(interests.creators)}::jsonb ->> p.author_did)::float8, 0))`
        : sql<number>`0::float8`

      const candidates = discoverablePosts(db, policy)
        .leftJoin('video_post_stats as s', 's.uri', 'p.uri')
        .$if(usesCf, (qb) => qb.leftJoin(coEngagement(interests.uris, viewer), 'co.uri', 'p.uri'))
        .select([
          'p.uri',
          'p.sort_at',
          spam.as('spam'),
          content.as('content'),
          (usesCf ? sql<number>`coalesce(co.cf, 0)` : sql<number>`0::float8`).as('cf'),
          sql<boolean>`p.author_did = any(${Object.keys(interests.creators)}::text[])`.as(
            'engaged_creator',
          ),
          sql<number>`coalesce(s.view_count, 0)`.as('views'),
        ])
        .where('p.author_did', '!=', viewer)
        // Not what the viewer already liked or has a published watch of.
        .where(
          sql<boolean>`not exists (select 1 from video_like as l
            where l.actor_did = ${viewer} and l.subject_uri = p.uri)`,
        )
        .where(
          sql<boolean>`not exists (select 1 from watch_event as w
            where w.actor_did = ${viewer} and w.subject_uri = p.uri)`,
        )

      const norm = (column: 'content' | 'cf') =>
        sql<number>`coalesce(${sql.ref(`c.${column}`)} / nullif(max(${sql.ref(`c.${column}`)}) over (), 0), 0)`
      const relevance =
        method === 'contentBased'
          ? norm('content')
          : method === 'collaborative'
            ? norm('cf')
            : sql<number>`0.5 * ${norm('content')} + 0.5 * ${norm('cf')}`
      const matched =
        method === 'contentBased'
          ? sql<boolean>`c.content > 0`
          : method === 'collaborative'
            ? sql<boolean>`c.cf > 0`
            : sql<boolean>`(c.content > 0 or c.cf > 0)`
      const recency = sql<number>`exp(-ln(2) * extract(epoch from (now() - c.sort_at)) / 3600 / ${PERSONAL_HALF_LIFE_HOURS})`
      const explore =
        method === 'hybrid'
          ? sql<boolean>`not c.spam and not ${matched} and not c.engaged_creator
              and c.views < ${EXPLORATION_MAX_VIEWS}`
          : sql<boolean>`false`

      const scored = db.selectFrom(candidates.as('c')).select([
        'c.uri',
        'c.sort_at',
        'c.spam',
        matched.as('matched'),
        explore.as('explore'),
        // Parenthesized: the hybrid relevance is a sum, and sql`` does not
        // add parentheses around an interpolated fragment.
        sql<number>`${RELEVANCE_WEIGHT} * (${relevance}) + ${1 - RELEVANCE_WEIGHT} * (${recency})`.as(
          'score',
        ),
      ])

      // Spam from the baseline labeler ranks below everything else; then
      // matches by score, then the rest (score is recency alone there).
      const rows =
        method === 'hybrid'
          ? await purpose('Rank posts for the viewer, with exploration slots', () =>
              db
                .selectFrom(
                  db
                    .selectFrom(scored.as('r'))
                    .select([
                      'r.uri',
                      sql<number>`row_number() over (
                        partition by r.spam, r.explore
                        order by r.matched desc, r.score desc, r.sort_at desc, r.uri desc)`.as('n'),
                      'r.spam',
                      'r.explore',
                    ])
                    .as('q'),
                )
                .select('q.uri')
                // Main posts take slots 1-4, 6-9, ...; exploration 5, 10, ...
                // Either list continues alone once the other runs out.
                .orderBy(
                  sql`case when q.spam then 1e12 + q.n
                    when q.explore then q.n * ${EXPLORATION_EVERY}
                    else q.n + floor((q.n - 1) / ${EXPLORATION_EVERY - 1}) end`,
                )
                .orderBy('q.uri')
                .limit(limit)
                .offset(offset)
                .execute(),
            )
          : await purpose(`Rank posts for the viewer (${method})`, () =>
              db
                .selectFrom(scored.as('r'))
                .select('r.uri')
                .orderBy('r.spam')
                .orderBy('r.matched', 'desc')
                .orderBy('r.score', 'desc')
                .orderBy('r.sort_at', 'desc')
                .orderBy('r.uri', 'desc')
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
