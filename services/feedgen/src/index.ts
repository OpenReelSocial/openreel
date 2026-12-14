import { createDb, queryTapOptions } from '@openreel/db'
import { CachedSigningKeys, PlcResolver, serve } from '@openreel/service-core'

import { createApp, DEFAULT_PORT, SERVICE_NAME } from './app.ts'
import { DEFAULT_FEEDS_FILE, loadFeeds, readBlueskyPolicy, readLabelPolicy } from './config.ts'

const databaseUrl = process.env['DATABASE_URL']
if (databaseUrl === undefined || databaseUrl.trim() === '')
  throw new Error('DATABASE_URL is not set')

const feeds = loadFeeds(process.env['FEEDGEN_FEEDS_FILE']?.trim() || DEFAULT_FEEDS_FILE)
console.log(`[feedgen] serving feeds: ${feeds.map((f) => f.id).join(', ')}`)

const publisher = process.env['FEEDGEN_PUBLISHER']?.trim() || 'openreel.social'

const labels = { ...readLabelPolicy(), ...readBlueskyPolicy() }
if (labels.baselineLabeler !== undefined) {
  console.log(
    `[feedgen] baseline labeler ${labels.baselineLabeler}: spam sinks${labels.safeOnly ? ', discovery feeds admit only safe posts' : ''}`,
  )
}

if (labels.blueskyDiscovery) {
  console.log('[feedgen] Bluesky videos without labels are admitted to discovery feeds')
}

serve(
  createApp({
    db: createDb(databaseUrl, queryTapOptions(SERVICE_NAME)),
    feeds,
    publisher,
    serviceDid:
      process.env['FEEDGEN_SERVICE_DID']?.trim() ||
      (publisher.startsWith('did:') ? publisher : `did:web:${publisher}`),
    keys: new CachedSigningKeys(
      new PlcResolver(process.env['PLC_URL']?.trim() || 'http://localhost:2582'),
    ),
    labels,
  }),
  SERVICE_NAME,
  DEFAULT_PORT,
)
