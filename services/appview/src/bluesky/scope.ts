import { purpose, type Database } from '@openreel/db'
import { sql, type Kysely } from 'kysely'

/** Bluesky accounts are `did:plc`; `did:web` authors are not resolved here (ADR-0006). */
export const PLC_DID = /^did:plc:[a-z2-7]{24}$/

/**
 * The Bluesky accounts whose video posts OpenReel shows (ADR-0015): the
 * allow-list, then accounts followed by at least one OpenReel account, most
 * followed first, up to `max` in all.
 *
 * The follow graph holds only follows written on OpenReel's PDSs (the relay
 * crawls nothing else; ADR-0008), so every follower counted is an OpenReel
 * account. Subjects that are OpenReel accounts themselves (they follow
 * someone, or posted an OpenReel video) are left out, as are taken-down
 * accounts: Bluesky's network has nothing for either.
 */
export async function loadScope(
  db: Kysely<Database>,
  allowList: readonly string[],
  max: number,
): Promise<string[]> {
  const takenDown = await purpose('Load taken-down accounts', () =>
    db
      .selectFrom('moderation_takedown')
      .select('subject')
      .where('subject', 'like', 'did:%')
      .execute(),
  )
  const excluded = new Set(takenDown.map((row) => row.subject))
  const scope = [...new Set(allowList)].filter((did) => !excluded.has(did)).slice(0, max)
  const room = max - scope.length
  if (room <= 0) return scope

  const followed = await purpose('Load Bluesky accounts OpenReel accounts follow', () =>
    db
      .selectFrom('follow as f')
      .select('f.subject_did')
      .where('f.subject_did', '~', PLC_DID.source)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('follow as o')
              .select(sql`1`.as('one'))
              .whereRef('o.actor_did', '=', 'f.subject_did'),
          ),
        ),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('video_post as p')
              .select(sql`1`.as('one'))
              .whereRef('p.author_did', '=', 'f.subject_did')
              .where('p.source', '=', 'openreel'),
          ),
        ),
      )
      .groupBy('f.subject_did')
      .orderBy(sql`count(distinct f.actor_did)`, 'desc')
      .orderBy('f.subject_did')
      .limit(room + scope.length + excluded.size)
      .execute(),
  )
  const chosen = new Set(scope)
  for (const { subject_did: did } of followed) {
    if (chosen.size >= max) break
    if (!excluded.has(did)) chosen.add(did)
  }
  return [...chosen]
}
