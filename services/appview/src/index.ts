import { createDb, queryTapOptions } from '@openreel/db'
import {
  CachedSigningKeys,
  DidResolver,
  DidWebResolver,
  PlcResolver,
  serve,
} from '@openreel/service-core'

import { createApp, DEFAULT_PORT, SERVICE_NAME } from './app.ts'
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
  }),
  SERVICE_NAME,
  DEFAULT_PORT,
)
await subscription.start()
for (const labels of labelSubscriptions) await labels.start()

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void Promise.all([subscription.stop(), ...labelSubscriptions.map((labels) => labels.stop())])
      .then(() => db.destroy())
      .finally(() => process.exit(0))
  })
}
