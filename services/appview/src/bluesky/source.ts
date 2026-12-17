import { purpose, type Database } from '@openreel/db'
import { sql, type Kysely } from 'kysely'

import type { BlueskyConfig } from '../config.ts'
import { BLUESKY_POST_COLLECTION } from '../indexer/bluesky-post.ts'
import type { JetstreamEvent } from '../indexer/events.ts'
import type { IdentityResolver, Indexer } from '../indexer/indexer.ts'
import { JetstreamSubscription } from '../indexer/subscription.ts'
import type { LabelerResolver } from '../labels/identity.ts'
import { LabelSubscription } from '../labels/subscription.ts'
import type { PublicJsonFetch } from '../public-http.ts'
import { backfillLabels, backfillPosts, backfillProfile, type BlueskyProfile } from './backfill.ts'
import { loadScope } from './scope.ts'

/** Saved Jetstream cursor of the Bluesky source. */
const BLUESKY_CURSOR = 'appview:bluesky:jetstream'
/** How often the scope is recomputed from the follow graph. */
const REFRESH_MS = 60_000
/** Authors backfilled per refresh, which bounds requests to Bluesky's PDSs. */
const BACKFILL_BATCH = 20

/** The DID an AT-URI or DID subject belongs to. */
export function subjectDid(subject: string): string {
  if (!subject.startsWith('at://')) return subject
  const end = subject.indexOf('/', 'at://'.length)
  return subject.slice('at://'.length, end === -1 ? undefined : end)
}

export interface BlueskySourceDeps {
  db: Kysely<Database>
  config: BlueskyConfig
  /** An indexer built with `blueskyPosts: true` and the public PLC resolver. */
  indexer: Indexer
  /** Resolves Bluesky DIDs (the public PLC directory), for their PDS. */
  identity: IdentityResolver
  /** Resolves Bluesky's labeler (the public PLC directory). */
  labelerResolver: LabelerResolver
  /** Public-only HTTP, for authors' PDSs and the labeler's queryLabels. */
  fetchJson: PublicJsonFetch
}

/**
 * Indexes Bluesky video posts (ADR-0015) from a public Jetstream:
 *
 * 1. Every minute, recomputes the scope (allow-list plus accounts OpenReel
 *    accounts follow; {@link loadScope}), stores it in `bluesky_author`, and
 *    deletes the posts of authors who left it.
 * 2. Subscribes to `app.bsky.feed.post` for exactly those accounts
 *    (Jetstream's `wantedDids`), so Bluesky sends nothing about anyone else.
 *    The indexer keeps only posts with a video embed.
 * 3. Backfills each new author's recent posts from their PDS, and the labels
 *    Bluesky's labeler has on them.
 * 4. Follows Bluesky's labeler for labels on in-scope accounts and posts.
 */
export class BlueskySource {
  readonly #deps: BlueskySourceDeps
  readonly #jetstream: JetstreamSubscription
  readonly #labels: LabelSubscription | undefined
  #scope: string[] = []
  #scopeSet = new Set<string>()
  #timer: NodeJS.Timeout | undefined
  #refreshing: Promise<void> = Promise.resolve()

  constructor(deps: BlueskySourceDeps) {
    this.#deps = deps
    this.#jetstream = new JetstreamSubscription(
      deps.config.jetstreamUrl,
      [BLUESKY_POST_COLLECTION],
      deps.db,
      deps.indexer,
      {
        name: 'bluesky',
        cursorName: BLUESKY_CURSOR,
        // History comes from backfill, not from replaying a day of Bluesky.
        startLive: true,
        dids: () => this.#scope,
        accept: (event) => this.accepts(event),
      },
    )
    const labeler = deps.config.labeler
    this.#labels =
      labeler === undefined
        ? undefined
        : new LabelSubscription({
            did: labeler,
            db: deps.db,
            resolver: deps.labelerResolver,
            startLive: true,
            accept: (subject) => this.#scopeSet.has(subjectDid(subject)),
          })
  }

  /** Whether the Jetstream connection is open (it closes while the scope is empty). */
  get connected(): boolean {
    return this.#jetstream.connected
  }

  /**
   * Whether an event from the Bluesky Jetstream may reach the indexer: its
   * account is in scope, and a commit is to `app.bsky.feed.post`. Jetstream
   * already filters both; this keeps a misbehaving upstream from writing
   * anything else.
   */
  accepts(event: JetstreamEvent): boolean {
    if (!this.#scopeSet.has(event.did)) return false
    return event.kind !== 'commit' || event.commit.collection === BLUESKY_POST_COLLECTION
  }

  async start(): Promise<void> {
    await this.refresh()
    await this.#jetstream.start()
    await this.#labels?.start()
    this.#timer = setInterval(() => {
      void this.refresh().catch((error: unknown) => {
        console.error('[bluesky] scope refresh failed:', error)
      })
    }, REFRESH_MS)
  }

  async stop(): Promise<void> {
    clearInterval(this.#timer)
    await this.#refreshing.catch(() => undefined)
    await Promise.all([this.#jetstream.stop(), this.#labels?.stop()])
  }

  /** Recomputes the scope, applies it, and backfills a batch of new authors. One at a time. */
  refresh(): Promise<void> {
    const run = this.#refreshing.catch(() => undefined).then(() => this.#refresh())
    this.#refreshing = run
    return run
  }

  async #refresh(): Promise<void> {
    const { db, config } = this.#deps
    const scope = await loadScope(db, config.allowList, config.maxAuthors)
    await applyScope(db, scope, config.labeler)
    const changed =
      scope.length !== this.#scope.length || scope.some((did) => !this.#scopeSet.has(did))
    this.#scope = scope
    this.#scopeSet = new Set(scope)
    if (changed) this.#jetstream.updateFilter()
    await this.#backfill()
  }

  async #backfill(): Promise<void> {
    const { db, config } = this.#deps
    const pending = await purpose('Load Bluesky authors to backfill', () =>
      db
        .selectFrom('bluesky_author')
        .select('did')
        .where('backfilled_at', 'is', null)
        .orderBy('added_at')
        .limit(BACKFILL_BATCH)
        .execute(),
    )
    for (const { did } of pending) {
      try {
        const posts = await backfillPosts(did, this.#deps)
        const labels =
          config.labeler === undefined
            ? 0
            : await backfillLabels(did, posts, {
                db,
                labeler: config.labeler,
                resolver: this.#deps.labelerResolver,
                fetchJson: this.#deps.fetchJson,
              })
        // The profile only decorates; without it the author still shows, named by handle.
        let profile: BlueskyProfile = { displayName: undefined, avatarCid: undefined }
        try {
          profile = await backfillProfile(did, this.#deps)
        } catch (error) {
          console.warn(`[bluesky] could not read ${did}'s profile: ${(error as Error).message}`)
        }
        console.log(`[bluesky] backfilled ${did}: ${posts.length} videos, ${labels} labels`)
        await purpose('Mark Bluesky author backfilled', () =>
          db
            .updateTable('bluesky_author')
            .set({
              backfilled_at: new Date(),
              display_name: profile.displayName ?? null,
              avatar_cid: profile.avatarCid ?? null,
            })
            .where('did', '=', did)
            .execute(),
        )
      } catch (error) {
        // Retried on a later refresh, behind the authors waiting longer.
        console.warn(`[bluesky] could not backfill ${did}: ${(error as Error).message}`)
        await db
          .updateTable('bluesky_author')
          .set({ added_at: new Date() })
          .where('did', '=', did)
          .execute()
      }
    }
  }
}

/**
 * Makes `bluesky_author` the given scope, and deletes the Bluesky posts (and
 * the Bluesky labeler's stored labels) of every account no longer in it.
 * With an empty scope, as when `BLUESKY_VIDEOS` is turned off, that removes
 * every Bluesky post: they come back from backfill if it is turned on again.
 */
export async function applyScope(
  db: Kysely<Database>,
  scope: readonly string[],
  labeler: string | undefined,
): Promise<void> {
  await purpose('Apply the Bluesky author scope', () =>
    db.transaction().execute(async (tx) => {
      const removed =
        scope.length === 0
          ? await tx.deleteFrom('bluesky_author').returning('did').execute()
          : await tx
              .deleteFrom('bluesky_author')
              .where('did', 'not in', scope)
              .returning('did')
              .execute()
      if (scope.length > 0) {
        await tx
          .insertInto('bluesky_author')
          .values(scope.map((did) => ({ did })))
          .onConflict((oc) => oc.column('did').doNothing())
          .execute()
      }
      // Comments and stats on these posts go with them (foreign key cascade).
      await tx
        .deleteFrom('video_post')
        .where('source', '=', 'bluesky')
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('bluesky_author as b')
                .select(sql`1`.as('one'))
                .whereRef('b.did', '=', 'video_post.author_did'),
            ),
          ),
        )
        .execute()
      if (labeler !== undefined) {
        for (const { did } of removed) {
          await tx
            .deleteFrom('label')
            .where('src', '=', labeler)
            .where((eb) => eb.or([eb('uri', '=', did), eb('uri', 'like', `at://${did}/%`)]))
            .execute()
        }
      }
    }),
  )
}
