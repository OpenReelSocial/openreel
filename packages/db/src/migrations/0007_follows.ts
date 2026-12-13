import { sql, type Kysely } from 'kysely'

/**
 * The follow graph: one row per indexed `app.bsky.graph.follow` record.
 *
 * Follows use Bluesky's record rather than a `social.openreel.*` one (see
 * `packages/lexicons/AGENTS.md`), so an account's existing follows count here
 * as soon as the AppView sees them. The subject is a DID, not a foreign key:
 * a follow can point at an account the AppView has never indexed. Nothing
 * stops an account writing two follows of one subject, so counts are of
 * distinct accounts, not rows.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('follow')
    .addColumn('uri', 'text', (col) => col.primaryKey())
    .addColumn('cid', 'text', (col) => col.notNull())
    .addColumn('actor_did', 'text', (col) => col.notNull().references('actor.did'))
    .addColumn('subject_did', 'text', (col) => col.notNull())
    .addColumn('created_at', 'timestamptz', (col) => col.notNull())
    .addColumn('indexed_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .execute()

  // Followers of an account.
  await db.schema.createIndex('follow_subject_did_idx').on('follow').column('subject_did').execute()

  // Whom an account follows, and whether it follows a given account.
  await db.schema
    .createIndex('follow_actor_did_subject_did_idx')
    .on('follow')
    .columns(['actor_did', 'subject_did'])
    .execute()
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('follow').execute()
}
