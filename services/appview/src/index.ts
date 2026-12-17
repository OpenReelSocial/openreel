import { createDb, queryTapOptions } from '@openreel/db'
import {
  CachedSigningKeys,
  DidResolver,
  DidWebResolver,
  PlcResolver,
  serve,
} from '@openreel/service-core'

import { createApp, DEFAULT_PORT, SERVICE_NAME } from './app.ts'
import { applyScope, BlueskySource } from './bluesky/source.ts'
import { readConfig } from './config.ts'
import {
  COMMENT_COLLECTION,
  FOLLOW_COLLECTION,
  Indexer,
  LIKE_COLLECTION,
  VIDEO_POST_COLLECTION,
  WATCH_EVENT_COLLECTION,
} from './indexer/indexer.ts'
import { JetstreamSubscription } from './indexer/subscription.ts'
import { DidLabelerResolver } from './labels/identity.ts'
import { LabelSubscription } from './labels/subscription.ts'
import { feedAuthority, RoutingSkeletonSource } from './feed-routing.ts'
import { ModServiceAuth } from './mod-service.ts'
import { createPublicJsonFetch } from './public-http.ts'
import { HttpSkeletonSource } from './skeleton.ts'
import { ViewerAuth } from './viewer-auth.ts'

const config = readConfig()
const db = createDb(config.databaseUrl, queryTapOptions(SERVICE_NAME))

const indexer = new Indexer(db, new PlcResolver(config.plcUrl))
const subscription = new JetstreamSubscription(
  config.jetstreamUrl,
  [
    VIDEO_POST_COLLECTION,
    WATCH_EVENT_COLLECTION,
    LIKE_COLLECTION,
    COMMENT_COLLECTION,
    FOLLOW_COLLECTION,
  ],
  db,
  indexer,
)
// Bluesky video posts (ADR-0015): their own Jetstream, indexer, and PLC
// directory (Bluesky's public one; ours stays the only one our accounts and
// labelers are resolved in). Off: whatever an earlier run indexed is removed.
const bluesky =
  config.bluesky === undefined
    ? undefined
    : new BlueskySource({
        db,
        config: config.bluesky,
        indexer: new Indexer(db, new PlcResolver(config.bluesky.plcUrl), { blueskyPosts: true }),
        identity: new PlcResolver(config.bluesky.plcUrl),
        labelerResolver: new DidLabelerResolver(config.bluesky.plcUrl),
        fetchJson: createPublicJsonFetch(),
      })
if (config.bluesky === undefined) await applyScope(db, [], undefined)

const labelerResolver = new DidLabelerResolver(config.plcUrl)
const labelSubscriptions = config.labelers.map(
  (labeler) =>
    new LabelSubscription({
      did: labeler.did,
      db,
      resolver: labelerResolver,
      ...(labeler.endpoint === undefined ? {} : { endpoint: labeler.endpoint }),
    }),
)

// Service auth from the moderation service (ADR-0009). did:web documents are
// fetched only for the listed DIDs; see DidWebResolver.
const modService =
  config.appviewDid === undefined || config.modServiceDids.length === 0
    ? undefined
    : new ModServiceAuth({
        audience: config.appviewDid,
        serviceDids: config.modServiceDids,
        keys: new CachedSigningKeys(
          new DidResolver({
            plc: new PlcResolver(config.plcUrl),
            web: new DidWebResolver(config.modServiceDids.filter((d) => d.startsWith('did:web:'))),
          }),
          5 * 60_000,
          { minRefreshMs: 30_000 },
        ),
      })
if (modService !== undefined) {
  console.log(`[appview] accepting service auth from ${config.modServiceDids.join(', ')}`)
}

// Accounts' service auth, so authors see their posts' screening state.
// Only did:plc accounts, resolved from our PLC directory.
const viewerAuth =
  config.appviewDid === undefined
    ? undefined
    : new ViewerAuth({
        audience: config.appviewDid,
        keys: new CachedSigningKeys(new PlcResolver(config.plcUrl)),
      })
if (viewerAuth !== undefined && config.baselineLabeler !== undefined) {
  console.log(`[appview] showing authors screening states from ${config.baselineLabeler}`)
}

serve(
  createApp({
    db,
    skeleton: new RoutingSkeletonSource(new HttpSkeletonSource(config.feedgenUrl), {
      localAuthorities: [feedAuthority(config.defaultFeedUri) ?? 'openreel.social'],
      external: config.externalFeeds ? createPublicJsonFetch() : undefined,
    }),
    defaultFeedUri: config.defaultFeedUri,
    mediaPublicUrl: config.mediaPublicUrl,
    takedowns: indexer,
    ...(config.adminPassword === undefined ? {} : { adminPassword: config.adminPassword }),
    ...(modService === undefined ? {} : { modService }),
    labelers: new Set(config.labelers.map((labeler) => labeler.did)),
    ...(viewerAuth === undefined ? {} : { viewerAuth }),
    ...(config.baselineLabeler === undefined ? {} : { baselineLabeler: config.baselineLabeler }),
    ...(config.bluesky === undefined
      ? {}
      : {
          bluesky: {
            playlistUrl: config.bluesky.playlistUrl,
            thumbnailUrl: config.bluesky.thumbnailUrl,
            avatarUrl: config.bluesky.avatarUrl,
            labeler: config.bluesky.labeler,
          },
        }),
  }),
  SERVICE_NAME,
  DEFAULT_PORT,
)
await subscription.start()
for (const labels of labelSubscriptions) await labels.start()
if (bluesky !== undefined) {
  console.log(`[appview] showing Bluesky videos from ${config.bluesky?.jetstreamUrl} (ADR-0015)`)
  await bluesky.start()
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void Promise.all([
      subscription.stop(),
      ...labelSubscriptions.map((labels) => labels.stop()),
      bluesky?.stop(),
    ])
      .then(() => db.destroy())
      .finally(() => process.exit(0))
  })
}
