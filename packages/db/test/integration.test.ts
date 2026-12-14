import { sql, type Kysely } from 'kysely'
import { NO_MIGRATIONS } from 'kysely/migration'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { runCli } from '../src/cli.ts'
import { closeDb, createDb, type Database } from '../src/database.ts'
import {
  createMigrator,
  getMigrationStatus,
  migrateToLatest,
  resetDatabase,
} from '../src/migrate.ts'
import { migrations } from '../src/migrations/index.ts'

/**
 * Runs against a real Postgres when TEST_DATABASE_URL is set, for example:
 *
 *   TEST_DATABASE_URL=postgres://openreel:test@localhost:55432/openreel pnpm test
 *
 * Deliberately not keyed on DATABASE_URL: this suite drops every table, and a
 * developer's shell may carry DATABASE_URL pointing at the Compose database.
 * Without the variable the suite is skipped so `make test` stays hermetic.
 */
const url = process.env['TEST_DATABASE_URL']
const hasDb = url !== undefined && url !== ''

const EXPECTED_TABLES = [
  'actor',
  'bluesky_author',
  'follow',
  'label',
  'moderation_takedown',
  'sync_cursor',
  'video_comment',
  'video_like',
  'video_media',
  'video_post',
  'video_post_stats',
  'watch_event',
]

describe.skipIf(!hasDb)('migrations against Postgres', () => {
  let db: Kysely<Database>

  beforeAll(async () => {
    db = createDb(url ?? '')
    // Start from nothing so a previous failed run cannot leak state in.
    await createMigrator(db).migrateTo(NO_MIGRATIONS)
  })

  afterAll(async () => {
    await closeDb(db)
  })

  it('applies every migration to an empty database', async () => {
    const results = await migrateToLatest(db)

    expect(results.map((r) => r.migrationName)).toEqual(Object.keys(migrations))
    expect(results.every((r) => r.status === 'Success')).toBe(true)
    expect(await publicTables(db)).toEqual(EXPECTED_TABLES)
  })

  it('is a no-op when already at the latest', async () => {
    expect(await migrateToLatest(db)).toEqual([])

    const status = await getMigrationStatus(db)
    expect(status.every((m) => m.executedAt instanceof Date)).toBe(true)
  })

  it('round-trips rows through the typed query layer', async () => {
    const did = 'did:plc:integrationtest0000000001'
    const postUri = `at://${did}/social.openreel.video.post/3abc`

    await db.insertInto('actor').values({ did, handle: 'alice.test' }).execute()
    await db
      .insertInto('video_post')
      .values({
        uri: postUri,
        cid: 'bafyreiaaaa',
        author_did: did,
        caption: 'hello',
        duration_ms: 12_000,
        video_cid: 'bafkreivideo',
        thumbnail_cid: null,
        created_at: new Date('2026-09-15T12:00:00Z'),
      })
      .execute()
    await db
      .insertInto('watch_event')
      .values({
        uri: `at://${did}/social.openreel.engagement.watchEvent/3def`,
        cid: 'bafyreibbbb',
        actor_did: did,
        subject_uri: postUri,
        subject_cid: 'bafyreiaaaa',
        watch_duration_ms: 9_000,
        completion_rate: 0.75,
        sound_enabled: true,
        rewatch_count: 0,
        created_at: new Date('2026-09-15T12:01:00Z'),
      })
      .execute()
    await db.insertInto('video_post_stats').values({ uri: postUri, view_count: 3 }).execute()

    const row = await db
      .selectFrom('video_post')
      .innerJoin('actor', 'actor.did', 'video_post.author_did')
      .innerJoin('video_post_stats', 'video_post_stats.uri', 'video_post.uri')
      .select([
        'video_post.caption',
        'actor.handle',
        'video_post_stats.view_count',
        'video_post.created_at',
      ])
      .where('video_post.uri', '=', postUri)
      .executeTakeFirstOrThrow()

    expect(row).toMatchObject({ caption: 'hello', handle: 'alice.test' })
    // bigint comes back as a number, not the pg default string.
    expect(row.view_count).toBe(3)
    expect(row.created_at).toBeInstanceOf(Date)
    expect(row.created_at.toISOString()).toBe('2026-09-15T12:00:00.000Z')

    const watch = await db
      .selectFrom('watch_event')
      .select(['completion_rate', 'sound_enabled'])
      .where('subject_uri', '=', postUri)
      .executeTakeFirstOrThrow()
    expect(watch.completion_rate).toBeCloseTo(0.75)
    expect(watch.sound_enabled).toBe(true)
  })

  it('enforces the actor foreign key', async () => {
    await expect(
      db
        .insertInto('video_post')
        .values({
          uri: 'at://did:plc:nobody/social.openreel.video.post/1',
          cid: 'x',
          author_did: 'did:plc:nobody',
          created_at: new Date(),
        })
        .execute(),
    ).rejects.toThrow(/foreign key/)
  })

  it('rejects a post for an unknown account and saves nothing', async () => {
    const uri = 'at://did:plc:unknownaccount000000000001/social.openreel.video.post/1'

    const error: unknown = await db
      .insertInto('video_post')
      .values({
        uri,
        cid: 'x',
        author_did: 'did:plc:unknownaccount000000000001',
        created_at: new Date(),
      })
      .execute()
      .then(
        () => undefined,
        (e: unknown) => e,
      )

    // 23503 is Postgres's foreign_key_violation.
    expect(error).toMatchObject({ code: '23503', constraint: 'video_post_author_did_fkey' })
    expect(await countWhere(db, 'video_post', 'uri', uri)).toBe(0)
  })

  it('accepts a post for an indexed account and keeps dependent rows consistent', async () => {
    const did = 'did:plc:relationshiptest000000001'
    const postUri = `at://${did}/social.openreel.video.post/1`
    await db.insertInto('actor').values({ did }).execute()
    await db
      .insertInto('video_post')
      .values({ uri: postUri, cid: 'c', author_did: did, created_at: new Date() })
      .execute()
    expect(await countWhere(db, 'video_post', 'uri', postUri)).toBe(1)

    await db.insertInto('video_post_stats').values({ uri: postUri, view_count: 1 }).execute()
    await db
      .insertInto('video_comment')
      .values({
        uri: `at://${did}/social.openreel.video.comment/1`,
        cid: 'c',
        author_did: did,
        subject_uri: postUri,
        text: 'hi',
        created_at: new Date(),
        record: JSON.stringify({ text: 'hi' }),
      })
      .execute()

    // The account cannot be removed while its post references it.
    await expect(db.deleteFrom('actor').where('did', '=', did).execute()).rejects.toMatchObject({
      code: '23503',
    })
    // Deleting the post takes its stats and comments with it.
    await db.deleteFrom('video_post').where('uri', '=', postUri).execute()
    expect(await countWhere(db, 'video_post_stats', 'uri', postUri)).toBe(0)
    expect(await countWhere(db, 'video_comment', 'subject_uri', postUri)).toBe(0)
    expect(await countWhere(db, 'actor', 'did', did)).toBe(1)
  })

  it('refuses reset under NODE_ENV=production before touching any data', async () => {
    const before = await rowCounts(db)
    expect(before['actor']).toBeGreaterThan(0)

    await expect(
      runCli(['reset'], { NODE_ENV: 'production', DATABASE_URL: url ?? '' }, () => {}),
    ).rejects.toThrow(/refusing to reset/)

    expect(await rowCounts(db)).toEqual(before)
    const status = await getMigrationStatus(db)
    expect(status.every((m) => m.executedAt instanceof Date)).toBe(true)
  })

  it('resets to an empty database at the latest schema', async () => {
    const results = await resetDatabase(db)

    expect(results.filter((r) => r.direction === 'Down')).toHaveLength(
      Object.keys(migrations).length,
    )
    expect(results.filter((r) => r.direction === 'Up')).toHaveLength(Object.keys(migrations).length)
    expect(await publicTables(db)).toEqual(EXPECTED_TABLES)

    const count = await db
      .selectFrom('actor')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow()
    expect(count.n).toBe(0)
  })

  it('resets a database with rows in every table to an empty one at the latest schema', async () => {
    const schemaBefore = await schemaSnapshot(db)
    await populateEveryTable(db)
    const populated = await rowCounts(db)
    for (const table of EXPECTED_TABLES) expect(populated[table], table).toBeGreaterThan(0)

    const log: string[] = []
    await runCli(['reset'], { DATABASE_URL: url ?? '' }, (line) => log.push(line))

    expect(log.at(-1)).toBe('Database reset to the latest schema.')
    const counts = await rowCounts(db)
    for (const table of EXPECTED_TABLES) expect(counts[table], table).toBe(0)
    expect(await schemaSnapshot(db)).toEqual(schemaBefore)
    const status = await getMigrationStatus(db)
    expect(status.map((m) => m.name)).toEqual(Object.keys(migrations))
    expect(status.every((m) => m.executedAt instanceof Date)).toBe(true)
  })

  it('migrates a database at the previous version and keeps its rows readable', async () => {
    const names = Object.keys(migrations)
    const previous = names.at(-2)
    const latest = names.at(-1)
    if (previous === undefined || latest === undefined) throw new Error('need two migrations')
    const migrator = createMigrator(db)
    expect((await migrator.migrateTo(NO_MIGRATIONS)).error).toBeUndefined()
    expect((await migrator.migrateTo(previous)).error).toBeUndefined()

    // Written without the typed layer, which describes the latest schema.
    const did = 'did:plc:upgradetest000000000000001'
    const postUri = `at://${did}/social.openreel.video.post/1`
    await sql`insert into actor (did, handle) values (${did}, 'upgrade.test')`.execute(db)
    await sql`
      insert into video_post (uri, cid, author_did, caption, created_at)
      values (${postUri}, 'c', ${did}, 'before the upgrade', '2026-01-02T03:04:05Z')
    `.execute(db)
    await sql`
      insert into video_like (uri, cid, actor_did, subject_uri, created_at)
      values (${`at://${did}/social.openreel.engagement.like/1`}, 'c', ${did}, ${postUri}, now())
    `.execute(db)

    const results = await migrateToLatest(db)
    expect(results.map((r) => [r.migrationName, r.status])).toEqual([[latest, 'Success']])

    const post = await db
      .selectFrom('video_post')
      .innerJoin('actor', 'actor.did', 'video_post.author_did')
      .select(['video_post.caption', 'video_post.created_at', 'actor.handle'])
      .where('video_post.uri', '=', postUri)
      .executeTakeFirstOrThrow()
    expect(post).toEqual({
      caption: 'before the upgrade',
      created_at: new Date('2026-01-02T03:04:05Z'),
      handle: 'upgrade.test',
    })
    expect(await countWhere(db, 'video_like', 'subject_uri', postUri)).toBe(1)
  })

  it('changes nothing when migrations run again', async () => {
    const schema = await schemaSnapshot(db)
    const rows = await rowCounts(db)
    const applied = (await getMigrationStatus(db)).map((m) => m.executedAt?.toISOString())

    expect(await migrateToLatest(db)).toEqual([])
    const log: string[] = []
    await runCli(['migrate'], { DATABASE_URL: url ?? '' }, (line) => log.push(line))
    expect(log).toEqual(['No pending migrations.'])

    expect(await schemaSnapshot(db)).toEqual(schema)
    expect(await rowCounts(db)).toEqual(rows)
    expect((await getMigrationStatus(db)).map((m) => m.executedAt?.toISOString())).toEqual(applied)
  })

  it('backfills like-ratio counts from existing watch events and likes', async () => {
    const migrator = createMigrator(db)
    expect((await migrator.migrateTo('0005_moderation')).error).toBeUndefined()

    const author = 'did:plc:backfilltest0000000000001'
    const sharer = 'did:plc:backfilltest0000000000002'
    const lurker = 'did:plc:backfilltest0000000000003'
    const postUri = `at://${author}/social.openreel.video.post/1`
    // The typed layer knows the latest schema; before 0006 the new columns do not exist yet.
    await sql`
      insert into actor (did) values (${author}), (${sharer}), (${lurker});
    `.execute(db)
    await sql`
      insert into video_post (uri, cid, author_did, created_at)
      values (${postUri}, 'c', ${author}, now())
    `.execute(db)
    await sql`
      insert into watch_event (uri, cid, actor_did, subject_uri, created_at) values
        (${`at://${sharer}/w/1`}, 'c', ${sharer}, ${postUri}, now()),
        (${`at://${sharer}/w/2`}, 'c', ${sharer}, ${postUri}, now())
    `.execute(db)
    await sql`
      insert into video_like (uri, cid, actor_did, subject_uri, created_at) values
        (${`at://${sharer}/l/1`}, 'c', ${sharer}, ${postUri}, now()),
        (${`at://${lurker}/l/1`}, 'c', ${lurker}, ${postUri}, now())
    `.execute(db)
    await sql`
      insert into video_post_stats (uri, view_count, like_count) values (${postUri}, 2, 2)
    `.execute(db)

    await migrateToLatest(db)

    const row = await db
      .selectFrom('video_post_stats')
      .select(['viewer_count', 'viewer_like_count'])
      .where('uri', '=', postUri)
      .executeTakeFirstOrThrow()
    expect(row).toEqual({ viewer_count: 1, viewer_like_count: 1 })
  })

  it('backfills existing posts as public', async () => {
    const migrator = createMigrator(db)
    expect((await migrator.migrateTo('0008_labels')).error).toBeUndefined()

    const author = 'did:plc:visibilitytest00000000001'
    const postUri = `at://${author}/social.openreel.video.post/1`
    // Before 0009 the column does not exist, so write without the typed layer.
    await sql`insert into actor (did) values (${author})`.execute(db)
    await sql`
      insert into video_post (uri, cid, author_did, created_at)
      values (${postUri}, 'c', ${author}, now())
    `.execute(db)

    await migrateToLatest(db)

    const row = await db
      .selectFrom('video_post')
      .select('visibility')
      .where('uri', '=', postUri)
      .executeTakeFirstOrThrow()
    expect(row.visibility).toBe('public')
  })

  it('undoes exactly what each migration did when it is rolled back', async () => {
    const migrator = createMigrator(db)
    expect((await migrator.migrateTo(NO_MIGRATIONS)).error).toBeUndefined()

    for (const name of Object.keys(migrations)) {
      const before = await schemaSnapshot(db)
      const up = await migrator.migrateUp()
      expect(up.error, name).toBeUndefined()
      expect(up.results?.map((r) => r.migrationName)).toEqual([name])
      expect(await schemaSnapshot(db), name).not.toEqual(before)

      const down = await migrator.migrateDown()
      expect(down.error, name).toBeUndefined()
      expect(await schemaSnapshot(db), `${name} down`).toEqual(before)

      expect((await migrator.migrateUp()).error, name).toBeUndefined()
    }
  })

  it('marks existing posts as OpenReel posts, and drops Bluesky posts on the way down', async () => {
    const migrator = createMigrator(db)
    expect((await migrator.migrateTo('0009_post_visibility')).error).toBeUndefined()

    const author = 'did:plc:sourcetest0000000000000001'
    const postUri = `at://${author}/social.openreel.video.post/1`
    await sql`insert into actor (did) values (${author})`.execute(db)
    await sql`
      insert into video_post (uri, cid, author_did, created_at)
      values (${postUri}, 'c', ${author}, now())
    `.execute(db)

    await migrateToLatest(db)
    const row = await db
      .selectFrom('video_post')
      .select('source')
      .where('uri', '=', postUri)
      .executeTakeFirstOrThrow()
    expect(row.source).toBe('openreel')

    const blueskyUri = `at://${author}/app.bsky.feed.post/1`
    await db
      .insertInto('video_post')
      .values({
        uri: blueskyUri,
        cid: 'c',
        author_did: author,
        created_at: new Date(),
        source: 'bluesky',
      })
      .execute()
    expect((await migrator.migrateTo('0009_post_visibility')).error).toBeUndefined()
    const { rows } = await sql<{ uri: string }>`
      select uri from video_post where author_did = ${author}
    `.execute(db)
    expect(rows).toEqual([{ uri: postUri }])
    await migrateToLatest(db)
  })

  it('migrates all the way down', async () => {
    const { error } = await createMigrator(db).migrateTo(NO_MIGRATIONS)

    expect(error).toBeUndefined()
    expect(await publicTables(db)).toEqual([])
    // Nothing a migration created outlives it: no columns, indexes, types, or functions.
    const leftovers = await schemaSnapshot(db)
    expect(leftovers.filter((line) => !line.includes('kysely_migration'))).toEqual([])
  })
})

/** Tables in `public`, excluding Kysely's own bookkeeping, sorted. */
async function publicTables(db: Kysely<Database>): Promise<string[]> {
  const { rows } = await sql<{ table_name: string }>`
    select table_name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE'
      and table_name not like 'kysely_migration%'
    order by table_name
  `.execute(db)
  return rows.map((r) => r.table_name)
}

async function countWhere(
  db: Kysely<Database>,
  table: string,
  column: string,
  value: string,
): Promise<number> {
  const { rows } = await sql<{ n: number }>`
    select count(*)::int as n from ${sql.table(table)} where ${sql.ref(column)} = ${value}
  `.execute(db)
  return rows[0]?.n ?? 0
}

/** Row count of every table in {@link EXPECTED_TABLES}. */
async function rowCounts(db: Kysely<Database>): Promise<Record<string, number>> {
  const counts: Record<string, number> = {}
  for (const table of EXPECTED_TABLES) {
    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from ${sql.table(table)}
    `.execute(db)
    counts[table] = rows[0]?.n ?? 0
  }
  return counts
}

/**
 * Everything the migrations define in `public`, one sorted line per object:
 * columns with type, nullability, and default; indexes; constraints;
 * functions; types; sequences; and triggers. Equal snapshots mean equal schemas.
 */
async function schemaSnapshot(db: Kysely<Database>): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    select format('column %s.%s %s null=%s default=%s', table_name, column_name, data_type,
                  is_nullable, coalesce(column_default, '-')) as line
      from information_schema.columns where table_schema = 'public'
    union all
    select format('index %s', indexdef) from pg_indexes where schemaname = 'public'
    union all
    select format('constraint %s.%s %s', c.conrelid::regclass, c.conname,
                  pg_get_constraintdef(c.oid))
      from pg_constraint c join pg_namespace n on n.oid = c.connamespace
      where n.nspname = 'public'
    union all
    select format('function %s', p.oid::regprocedure)
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
    union all
    select format('type %s', t.typname)
      from pg_type t join pg_namespace n on n.oid = t.typnamespace
      where n.nspname = 'public' and t.typtype in ('e', 'd', 'r')
    union all
    select format('sequence %s', sequencename) from pg_sequences where schemaname = 'public'
    union all
    select format('trigger %s.%s', t.tgrelid::regclass, t.tgname)
      from pg_trigger t join pg_class c on c.oid = t.tgrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and not t.tgisinternal
    order by 1
  `.execute(db)
  return rows.map((r) => r.line)
}

/** One row in every table, through the typed layer (so at the latest schema). */
async function populateEveryTable(db: Kysely<Database>): Promise<void> {
  const did = 'did:plc:populatetest00000000000001'
  const postUri = `at://${did}/social.openreel.video.post/1`
  const now = new Date()
  await db.insertInto('actor').values({ did }).execute()
  await db
    .insertInto('video_post')
    .values({ uri: postUri, cid: 'c', author_did: did, video_cid: 'v', created_at: now })
    .execute()
  await db.insertInto('video_post_stats').values({ uri: postUri }).execute()
  await db
    .insertInto('watch_event')
    .values({
      uri: `at://${did}/w/1`,
      cid: 'c',
      actor_did: did,
      subject_uri: postUri,
      created_at: now,
    })
    .execute()
  await db
    .insertInto('video_like')
    .values({
      uri: `at://${did}/l/1`,
      cid: 'c',
      actor_did: did,
      subject_uri: postUri,
      created_at: now,
    })
    .execute()
  await db
    .insertInto('follow')
    .values({
      uri: `at://${did}/f/1`,
      cid: 'c',
      actor_did: did,
      subject_did: 'did:plc:other',
      created_at: now,
    })
    .execute()
  await db
    .insertInto('video_comment')
    .values({
      uri: `at://${did}/c/1`,
      cid: 'c',
      author_did: did,
      subject_uri: postUri,
      text: 't',
      created_at: now,
      record: JSON.stringify({ text: 't' }),
    })
    .execute()
  await db.insertInto('video_media').values({ author_did: did, video_cid: 'v' }).execute()
  await db.insertInto('sync_cursor').values({ name: 'jetstream', cursor: 1 }).execute()
  await db.insertInto('moderation_takedown').values({ subject: 'did:plc:gone', ref: 'r' }).execute()
  await db.insertInto('bluesky_author').values({ did: 'did:plc:bskyauthor' }).execute()
  await db
    .insertInto('label')
    .values({
      src: 'did:plc:labeler',
      uri: postUri,
      val: 'spam',
      cts: now,
      sig: new Uint8Array([1]),
    })
    .execute()
}
