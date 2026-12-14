import { closeDb, createDb, migrateToLatest, type Database } from '@openreel/db'
import { sql, type Insertable, type Kysely } from 'kysely'

/**
 * DB-backed suites run when TEST_DATABASE_URL is set (see
 * packages/db/test/integration.test.ts). Each works in its own database beside
 * that one, recreated per run, so suites never race each other when vitest
 * runs files in parallel.
 */
export const testDatabaseUrl = process.env['TEST_DATABASE_URL'] ?? ''
export const hasDb = testDatabaseUrl !== ''

export async function freshDatabase(
  name: string,
): Promise<{ db: Kysely<Database>; drop: () => Promise<void> }> {
  const admin = createDb(testDatabaseUrl)
  await sql`drop database if exists ${sql.id(name)}`.execute(admin)
  await sql`create database ${sql.id(name)}`.execute(admin)
  const url = new URL(testDatabaseUrl)
  url.pathname = `/${name}`
  const db = createDb(url.toString())
  await migrateToLatest(db)
  return {
    db,
    drop: async () => {
      await closeDb(db)
      await sql`drop database if exists ${sql.id(name)}`.execute(admin)
      await closeDb(admin)
    },
  }
}

/** A queued blob and the post that uses it, as the AppView indexer leaves them. */
export async function queueVideo(
  db: Kysely<Database>,
  did: string,
  cid: string,
  media: Omit<Insertable<Database['video_media']>, 'author_did' | 'video_cid'> = {},
): Promise<void> {
  await db
    .insertInto('actor')
    .values({ did, handle: null })
    .onConflict((oc) => oc.column('did').doNothing())
    .execute()
  await db
    .insertInto('video_post')
    .values({
      uri: `at://${did}/social.openreel.video.post/${cid}`,
      cid: `bafyrecord${cid}`,
      author_did: did,
      caption: null,
      duration_ms: null,
      video_cid: cid,
      thumbnail_cid: null,
      created_at: new Date(),
      aspect_width: null,
      aspect_height: null,
      record: null,
    })
    .execute()
  await db
    .insertInto('video_media')
    .values({ author_did: did, video_cid: cid, ...media })
    .execute()
}
