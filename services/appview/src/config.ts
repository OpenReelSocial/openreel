import { didWebHost } from '@openreel/service-core'

/** AppView settings, read once at startup. */
export interface AppViewConfig {
  databaseUrl: string
  /** Jetstream subscribe URL; the indexer adds `wantedCollections` and `cursor`. */
  jetstreamUrl: string
  plcUrl: string
  /** Base URL of the feed generator serving getFeedSkeleton. */
  feedgenUrl: string
  /** Feed used when getFeed is called without `feed`. */
  defaultFeedUri: string
  /**
   * Whether getFeed serves feeds from other generators, fetched from the feed
   * URI's own host (docs/architecture/feeds.md). `EXTERNAL_FEEDS=off` turns
   * it off.
   */
  externalFeeds: boolean
  /** Public base URL the media pipeline's output is served from. */
  mediaPublicUrl: string
  /** Basic-auth password for `com.atproto.admin.updateSubjectStatus`. */
  adminPassword: string | undefined
  /**
   * This AppView's service DID: the `aud` a service-auth token addressed to it
   * must carry. Must match the moderation service's `OZONE_APPVIEW_DID`.
   */
  appviewDid: string | undefined
  /**
   * Moderation services (Ozone) whose service auth is accepted on
   * `com.atproto.admin.*` and `com.atproto.repo.getRecord` (ADR-0009). Empty
   * turns those methods off (the admin method keeps Basic auth).
   */
  modServiceDids: string[]
  /**
   * Labelers to subscribe to (`LABELERS`), whose labels clients can accept.
   * Empty turns label ingestion and attachment off.
   */
  labelers: LabelerConfig[]
}

export interface LabelerConfig {
  did: string
  /** Base URL to reach it at instead of its DID document's `#atproto_labeler` endpoint. */
  endpoint?: string
}

/**
 * Parses `LABELERS`: comma-separated labeler DIDs, each optionally followed
 * by `=<base URL>` to connect somewhere other than the endpoint its DID
 * document names (a private network address, say). Its signing key always
 * comes from the DID document.
 */
export function parseLabelers(value: string | undefined): LabelerConfig[] {
  const labelers: LabelerConfig[] = []
  for (const entry of (value ?? '').split(',')) {
    const trimmed = entry.trim()
    if (trimmed === '') continue
    const sep = trimmed.indexOf('=')
    const did = (sep === -1 ? trimmed : trimmed.slice(0, sep)).trim()
    const endpoint = sep === -1 ? undefined : trimmed.slice(sep + 1).trim()
    if (!/^did:(plc|web):[a-zA-Z0-9._:%-]+$/.test(did)) {
      throw new Error(`LABELERS: "${did}" is not a did:plc or did:web`)
    }
    if (endpoint !== undefined) {
      const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined
      if (url === undefined || !['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
        throw new Error(`LABELERS: endpoint for ${did} must be an http(s) or ws(s) URL`)
      }
    }
    if (labelers.some((l) => l.did === did)) throw new Error(`LABELERS: ${did} is listed twice`)
    labelers.push({ did, ...(endpoint === undefined ? {} : { endpoint }) })
  }
  return labelers
}

const PLC_DID = /^did:plc:[a-z2-7]{24}$/

/** `MOD_SERVICE_DIDS`: comma-separated `did:plc` or `did:web:<hostname>` DIDs. */
function readModServiceDids(env: NodeJS.ProcessEnv): string[] {
  const dids = (env['MOD_SERVICE_DIDS'] ?? '')
    .split(',')
    .map((did) => did.trim())
    .filter((did) => did !== '')
  for (const did of dids) {
    if (!PLC_DID.test(did) && didWebHost(did) === undefined) {
      throw new Error(`MOD_SERVICE_DIDS: expected did:plc or did:web:<hostname>, got ${did}`)
    }
  }
  return dids
}

function readAppviewDid(env: NodeJS.ProcessEnv): string | undefined {
  const did = env['APPVIEW_DID']?.trim() || undefined
  if (did !== undefined && !/^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$/.test(did)) {
    throw new Error(`APPVIEW_DID is not a DID: ${did}`)
  }
  return did
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]
  if (value === undefined || value.trim() === '') throw new Error(`${name} is not set`)
  return value.trim()
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): AppViewConfig {
  return {
    databaseUrl: required(env, 'DATABASE_URL'),
    jetstreamUrl: env['JETSTREAM_URL'] ?? 'ws://localhost:6008/subscribe',
    plcUrl: env['PLC_URL'] ?? 'http://localhost:2582',
    feedgenUrl: (env['FEEDGEN_URL'] ?? 'http://localhost:3002').replace(/\/+$/, ''),
    defaultFeedUri:
      env['DEFAULT_FEED_URI'] ?? 'at://openreel.social/social.openreel.feed.generator/recent',
    externalFeeds: env['EXTERNAL_FEEDS']?.trim().toLowerCase() !== 'off',
    mediaPublicUrl: (env['MEDIA_PUBLIC_URL'] ?? 'http://localhost:3006').replace(/\/+$/, ''),
    adminPassword: env['ADMIN_PASSWORD']?.trim() || undefined,
    ...serviceAuth(env),
    labelers: parseLabelers(env['LABELERS']),
  }
}

function serviceAuth(env: NodeJS.ProcessEnv): Pick<AppViewConfig, 'appviewDid' | 'modServiceDids'> {
  const appviewDid = readAppviewDid(env)
  const modServiceDids = readModServiceDids(env)
  // Fail at startup rather than run with moderation silently refused.
  if (modServiceDids.length > 0 && appviewDid === undefined) {
    throw new Error('MOD_SERVICE_DIDS is set but APPVIEW_DID is not')
  }
  return { appviewDid, modServiceDids }
}
