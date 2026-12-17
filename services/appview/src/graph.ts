import { purpose, type Database } from '@openreel/db'
import type {
  $Typed,
  SocialOpenreelActorDefs,
  SocialOpenreelGraphDefs,
  SocialOpenreelGraphGetRelationships,
} from '@openreel/lexicons'
import { sql, type Kysely } from 'kysely'

import { fillBlueskyUrl } from './hydrate.ts'

/**
 * An actor the AppView does not know (a handle it has not seen, or a DID that
 * is neither an indexed account nor followed by one), or an account that was
 * taken down.
 */
export class ProfileNotFoundError extends Error {}

/** The DID for a handle, from the accounts the AppView has indexed. */
async function didForHandles(
  db: Kysely<Database>,
  handles: string[],
): Promise<Map<string, string>> {
  if (handles.length === 0) return new Map()
  const rows = await purpose('Look up actors by handle', () =>
    db
      .selectFrom('actor')
      .select(['did', 'handle'])
      .where(
        'handle',
        'in',
        handles.map((h) => h.toLowerCase()),
      )
      .execute(),
  )
  return new Map(rows.flatMap((row) => (row.handle === null ? [] : [[row.handle, row.did]])))
}

async function resolveActor(db: Kysely<Database>, actor: string): Promise<string> {
  if (actor.startsWith('did:')) return actor
  const did = (await didForHandles(db, [actor])).get(actor.toLowerCase())
  if (did === undefined) throw new ProfileNotFoundError(`unknown handle ${actor}`)
  return did
}

/**
 * An account's handle and follow counts, and for a Bluesky author the name
 * and avatar from their Bluesky profile (the avatar on Bluesky's image CDN,
 * so only while `bluesky` says where). Follows are counted when read, as
 * distinct accounts, so a second follow record of the same account does not
 * count twice.
 *
 * An account is known to the AppView when it has an `actor` row (it wrote a
 * record the indexer stores, such as a post, like, comment, or follow, or the
 * relay announced its identity) or an indexed follow names it as the subject
 * (a followed account that has written nothing here yet). Anything else is
 * not found rather than an all-zero profile, as is a taken-down account. A
 * known account with no posts or follows has zero counts.
 */
export async function getProfile(
  db: Kysely<Database>,
  actor: string,
  bluesky?: { avatarUrl: string },
): Promise<SocialOpenreelActorDefs.ProfileViewDetailed> {
  const did = await resolveActor(db, actor)
  const row = await purpose('Load profile and follow counts', () =>
    db
      .selectNoFrom((eb) => [
        eb.selectFrom('actor').select('handle').where('did', '=', did).as('handle'),
        eb
          .selectFrom('bluesky_author')
          .select('display_name')
          .where('did', '=', did)
          .as('display_name'),
        eb
          .selectFrom('bluesky_author')
          .select('avatar_cid')
          .where('did', '=', did)
          .as('avatar_cid'),
        eb
          .or([
            eb.exists(eb.selectFrom('actor').select('did').where('did', '=', did)),
            eb.exists(eb.selectFrom('follow').select('uri').where('subject_did', '=', did)),
          ])
          .as('known'),
        eb
          .selectFrom('follow')
          .select(sql<number>`count(distinct actor_did)`.as('n'))
          .where('subject_did', '=', did)
          .as('followers_count'),
        eb
          .selectFrom('follow')
          .select(sql<number>`count(distinct subject_did)`.as('n'))
          .where('actor_did', '=', did)
          .as('follows_count'),
        eb
          .exists(eb.selectFrom('moderation_takedown').select('subject').where('subject', '=', did))
          .as('taken_down'),
      ])
      .executeTakeFirstOrThrow(),
  )
  if (row.taken_down) throw new ProfileNotFoundError(`${did} is not available`)
  if (!row.known) throw new ProfileNotFoundError(`unknown actor ${did}`)
  return {
    did,
    ...(row.handle === null ? {} : { handle: row.handle }),
    ...(row.display_name === null ? {} : { displayName: row.display_name }),
    ...(row.avatar_cid === null || bluesky === undefined
      ? {}
      : { avatar: fillBlueskyUrl(bluesky.avatarUrl, did, row.avatar_cid) }),
    followersCount: row.followers_count ?? 0,
    followsCount: row.follows_count ?? 0,
  }
}

/**
 * Whether `actor` follows each of `others`, and whether each follows it, with
 * the follow records' URIs (a client deletes that record to unfollow). Where an
 * account wrote more than one follow of the same subject, the oldest is given.
 * Handles the AppView has not seen come back as `notFoundActor`.
 */
export async function getRelationships(
  db: Kysely<Database>,
  actor: string,
  others: string[],
): Promise<SocialOpenreelGraphGetRelationships.OutputSchema> {
  const did = await resolveActor(db, actor)
  const handles = await didForHandles(
    db,
    others.filter((other) => !other.startsWith('did:')),
  )
  const resolved = others.map((other) =>
    other.startsWith('did:') ? other : handles.get(other.toLowerCase()),
  )
  const dids = [...new Set(resolved.filter((d) => d !== undefined))]

  const rows =
    dids.length === 0
      ? []
      : await purpose('Look up follows between an actor and others', () =>
          db
            .selectFrom('follow')
            .select(['uri', 'actor_did', 'subject_did'])
            .where((eb) =>
              eb.or([
                eb.and([eb('actor_did', '=', did), eb('subject_did', 'in', dids)]),
                eb.and([eb('subject_did', '=', did), eb('actor_did', 'in', dids)]),
              ]),
            )
            .orderBy('created_at', 'desc')
            .orderBy('uri', 'desc')
            .execute(),
        )
  // Oldest last, so it wins.
  const following = new Map<string, string>()
  const followedBy = new Map<string, string>()
  for (const row of rows) {
    if (row.actor_did === did) following.set(row.subject_did, row.uri)
    if (row.subject_did === did) followedBy.set(row.actor_did, row.uri)
  }

  const relationships = others.map(
    (
      other,
      i,
    ):
      | $Typed<SocialOpenreelGraphDefs.Relationship>
      | $Typed<SocialOpenreelGraphDefs.NotFoundActor> => {
      const otherDid = resolved[i]
      if (otherDid === undefined) {
        return { $type: 'social.openreel.graph.defs#notFoundActor', actor: other, notFound: true }
      }
      const out = following.get(otherDid)
      const back = followedBy.get(otherDid)
      return {
        $type: 'social.openreel.graph.defs#relationship',
        did: otherDid,
        ...(out === undefined ? {} : { following: out }),
        ...(back === undefined ? {} : { followedBy: back }),
      }
    },
  )
  return { actor: did, relationships }
}
