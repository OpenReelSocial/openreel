import { sql, type Kysely } from 'kysely'

/**
 * `bluesky_author.display_name` and `avatar_cid`: the name and avatar from a
 * Bluesky author's `app.bsky.actor.profile` record, read from their PDS with
 * their posts, so their OpenReel profile shows who they are rather than a
 * name made from the handle. The avatar is served from Bluesky's image CDN,
 * keyed by this CID. Authors already backfilled are queued again so their
 * profiles are read; re-reading their posts changes nothing.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('bluesky_author')
    .addColumn('display_name', 'text')
    .addColumn('avatar_cid', 'text')
    .execute()
  await sql`update bluesky_author set backfilled_at = null`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('bluesky_author')
    .dropColumn('display_name')
    .dropColumn('avatar_cid')
    .execute()
}
