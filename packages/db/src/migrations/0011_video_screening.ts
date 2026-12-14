import { sql, type Kysely } from 'kysely'

/**
 * `video_media.screening`: what the automated classifier (ADR-0013) last
 * concluded about a video blob, so the AppView can tell the author where the
 * post stands (`social.openreel.video.defs#moderationState`). Ozone holds the
 * authoritative history; this column only fills the gaps labels cannot:
 *
 * - `review`: reported to Ozone for a moderator (no label exists yet);
 * - `failed`: unclassifiable, reported to Ozone for a moderator;
 * - `block`: taken down in Ozone (the takedown may not have reached us yet);
 * - `safe`: `safe` requested from Ozone (the label may not have arrived yet).
 *
 * `null` means not screened, or screened in a dry run. Keyed like the row:
 * by blob, so posts reusing an upload share it, as they share renditions.
 * The classifier writes only these two columns of `video_media`.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('video_media')
    .addColumn('screening', 'text', (col) =>
      col.check(sql`screening in ('safe', 'review', 'block', 'failed')`),
    )
    .addColumn('screened_at', 'timestamptz')
    .execute()
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('video_media')
    .dropColumn('screened_at')
    .dropColumn('screening')
    .execute()
}
