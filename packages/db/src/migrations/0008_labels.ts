import { sql, type Kysely } from 'kysely'

/**
 * Labels from the labelers the AppView subscribes to
 * (`com.atproto.label.subscribeLabels`), after their signatures are verified.
 *
 * One row per (labeler, subject, subject version, value): the newest label
 * the labeler issued for it, by `cts`. A negation (`neg`) is kept as a row
 * rather than deleting one, so a label that arrives late with an older `cts`
 * cannot resurrect a value the labeler already retracted. The effective
 * labels on a subject are therefore the rows with `neg = false` whose `exp`
 * is unset or in the future.
 *
 * `sig` is the labeler's signature, kept as evidence of who said what. The
 * AppView verified it on receipt and does not serve it on views.
 *
 * `cid` is `''` for a label on the subject as a whole (every account label,
 * and most record labels), so it can sit in the primary key.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('label')
    .addColumn('src', 'text', (col) => col.notNull())
    .addColumn('uri', 'text', (col) => col.notNull())
    .addColumn('cid', 'text', (col) => col.notNull().defaultTo(''))
    .addColumn('val', 'text', (col) => col.notNull())
    .addColumn('neg', 'boolean', (col) => col.notNull().defaultTo(false))
    .addColumn('cts', 'timestamptz', (col) => col.notNull())
    .addColumn('exp', 'timestamptz')
    .addColumn('sig', 'bytea', (col) => col.notNull())
    .addColumn('indexed_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addPrimaryKeyConstraint('label_pkey', ['src', 'uri', 'cid', 'val'])
    .execute()

  // Labels on a page of subjects (post URIs and author DIDs), any labeler.
  await db.schema.createIndex('label_uri_idx').on('label').column('uri').execute()
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('label').execute()
}
