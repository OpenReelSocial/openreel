import { sql, type Kysely } from 'kysely'

/**
 * Bluesky video posts (ADR-0015).
 *
 * - `video_post.source`: where the indexed record comes from. `openreel` is a
 *   `social.openreel.video.post` our relay carried, transcoded by our media
 *   pipeline (a `video_media` row). `bluesky` is an `app.bsky.feed.post` with
 *   a video embed, read from a public Bluesky Jetstream, played from
 *   Bluesky's video CDN, with no `video_media` row. Existing rows are all
 *   OpenReel posts, so the default backfills them.
 * - `bluesky_author`: the Bluesky accounts whose video posts are indexed (the
 *   scope: followed by an OpenReel account, or allow-listed), and whether
 *   their recent posts have been backfilled from their PDS. An author who
 *   leaves the scope is deleted from it, posts included.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('video_post')
    .addColumn('source', 'text', (col) => col.notNull().defaultTo('openreel'))
    .execute()

  await db.schema
    .createTable('bluesky_author')
    .addColumn('did', 'text', (col) => col.primaryKey())
    .addColumn('added_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('backfilled_at', 'timestamptz')
    .execute()
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('bluesky_author').execute()
  // Without the column they would read as OpenReel posts; they are rebuilt
  // from Bluesky if the migration is applied again.
  await sql`delete from video_post where source = 'bluesky'`.execute(db)
  await db.schema.alterTable('video_post').dropColumn('source').execute()
}
