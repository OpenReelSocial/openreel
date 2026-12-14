import type { Kysely } from 'kysely'

/**
 * `video_post.visibility`: the post record's `visibility` field
 * (`social.openreel.video.post`), as written, or `'public'` when the record
 * has none. Feeds admit only `'public'` posts, so an unlisted post, or one
 * with a value this AppView does not recognize, stays out of them while the
 * author feed still shows it (see `docs/architecture/feeds.md`).
 *
 * Existing rows predate the field, so the default backfills them as public,
 * which is what an absent field means.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('video_post')
    .addColumn('visibility', 'text', (col) => col.notNull().defaultTo('public'))
    .execute()
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('video_post').dropColumn('visibility').execute()
}
