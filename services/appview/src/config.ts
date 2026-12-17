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
  /**
   * The baseline labeler (`BASELINE_LABELER`, default the first of
   * `LABELERS`): the one the classifier acts through (ADR-0013), whose labels
   * decide the screening state authors see on their own posts. `undefined`
   * when there are no labelers or it is `off`; then nobody is shown one.
   */
  baselineLabeler: string | undefined
  /** Bluesky video posts (ADR-0015); `undefined` when `BLUESKY_VIDEOS` is off (the default). */
  bluesky: BlueskyConfig | undefined
}

/** Bluesky's moderation service, the labeler Bluesky's own app applies. */
export const BLUESKY_MODERATION_DID = 'did:plc:ar7c4by46qjdydhdevvrndac'
/** A public Jetstream run by Bluesky (the v1 protocol our own Jetstream speaks). */
const DEFAULT_BLUESKY_JETSTREAM_URL = 'wss://jetstream2.us-east.bsky.network/subscribe'
const DEFAULT_BLUESKY_PLAYLIST_URL = 'https://video.bsky.app/watch/{did}/{cid}/playlist.m3u8'
const DEFAULT_BLUESKY_THUMBNAIL_URL = 'https://video.bsky.app/watch/{did}/{cid}/thumbnail.jpg'
const DEFAULT_BLUESKY_AVATAR_URL = 'https://cdn.bsky.app/img/avatar/plain/{did}/{cid}@jpeg'
/** Jetstream refuses more than this many `wantedDids`. */
const JETSTREAM_MAX_DIDS = 10_000

/** Showing Bluesky video posts (ADR-0015, `docs/architecture/bluesky-videos.md`). */
export interface BlueskyConfig {
  /** A public Bluesky Jetstream (v1 `/subscribe` protocol). */
  jetstreamUrl: string
  /** Bluesky's PLC directory, for the DIDs of Bluesky authors (and its labeler). */
  plcUrl: string
  /** Accounts always in scope, followed or not (`BLUESKY_AUTHORS`). */
  allowList: string[]
  /** Most accounts in scope; the most-followed win (`BLUESKY_MAX_AUTHORS`). */
  maxAuthors: number
  /**
   * Bluesky's labeler, whose labels on in-scope posts and authors are stored
   * and always applied to Bluesky posts; `undefined` when `BLUESKY_LABELER=off`.
   */
  labeler: string | undefined
  /** Playlist and poster URL templates; `{did}` and `{cid}` are filled in. */
  playlistUrl: string
  thumbnailUrl: string
  /** Avatar URL template on Bluesky's image CDN; `{did}` and `{cid}` are filled in. */
  avatarUrl: string
}

const PLC_DID = /^did:plc:[a-z2-7]{24}$/

function commaList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

function onOff(env: NodeJS.ProcessEnv, name: string, fallback: 'on' | 'off'): boolean {
  const value = env[name]?.trim().toLowerCase() || fallback
  if (value !== 'on' && value !== 'off') throw new Error(`${name} must be "on" or "off"`)
  return value === 'on'
}

function httpUrl(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: string,
  protocols: string[],
): string {
  const value = env[name]?.trim() || fallback
  if (!URL.canParse(value) || !protocols.includes(new URL(value).protocol)) {
    throw new Error(`${name} must be a ${protocols.join(' or ')} URL`)
  }
  return value.replace(/\/+$/, '')
}

function urlTemplate(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const value = env[name]?.trim() || fallback
  const sample = value.replaceAll('{did}', 'did').replaceAll('{cid}', 'cid')
  if (!value.includes('{cid}') || !URL.canParse(sample) || new URL(sample).protocol !== 'https:') {
    throw new Error(`${name} must be an https URL containing {cid} (and usually {did})`)
  }
  return value
}

/** The `BLUESKY_*` settings, or `undefined` while `BLUESKY_VIDEOS` is off. */
function readBlueskyConfig(env: NodeJS.ProcessEnv): BlueskyConfig | undefined {
  if (!onOff(env, 'BLUESKY_VIDEOS', 'off')) return undefined
  const allowList = commaList(env['BLUESKY_AUTHORS'])
  for (const did of allowList) {
    if (!PLC_DID.test(did)) throw new Error(`BLUESKY_AUTHORS: ${did} is not a did:plc`)
  }
  const maxRaw = env['BLUESKY_MAX_AUTHORS']?.trim() || '2000'
  const maxAuthors = /^\d+$/.test(maxRaw) ? Number(maxRaw) : NaN
  if (!(maxAuthors >= 1 && maxAuthors <= JETSTREAM_MAX_DIDS)) {
    throw new Error(`BLUESKY_MAX_AUTHORS must be 1-${JETSTREAM_MAX_DIDS}`)
  }
  const labelerRaw = env['BLUESKY_LABELER']?.trim() || BLUESKY_MODERATION_DID
  if (labelerRaw !== 'off' && !PLC_DID.test(labelerRaw)) {
    throw new Error('BLUESKY_LABELER must be a did:plc or "off"')
  }
  return {
    jetstreamUrl: httpUrl(env, 'BLUESKY_JETSTREAM_URL', DEFAULT_BLUESKY_JETSTREAM_URL, [
      'wss:',
      'ws:',
    ]),
    plcUrl: httpUrl(env, 'BLUESKY_PLC_URL', 'https://plc.directory', ['https:', 'http:']),
    allowList: [...new Set(allowList)],
    maxAuthors,
    labeler: labelerRaw === 'off' ? undefined : labelerRaw,
    playlistUrl: urlTemplate(env, 'BLUESKY_PLAYLIST_URL', DEFAULT_BLUESKY_PLAYLIST_URL),
    thumbnailUrl: urlTemplate(env, 'BLUESKY_THUMBNAIL_URL', DEFAULT_BLUESKY_THUMBNAIL_URL),
    avatarUrl: urlTemplate(env, 'BLUESKY_AVATAR_URL', DEFAULT_BLUESKY_AVATAR_URL),
  }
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

/** `MOD_SERVICE_DIDS`: comma-separated `did:plc` or `did:web:<hostname>` DIDs. */
function readModServiceDids(env: NodeJS.ProcessEnv): string[] {
  const dids = commaList(env['MOD_SERVICE_DIDS'])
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
  const labelers = parseLabelers(env['LABELERS'])
  const bluesky = readBlueskyConfig(env)
  if (bluesky?.labeler !== undefined && labelers.some((l) => l.did === bluesky.labeler)) {
    // Both would keep one cursor; the Bluesky source subscribes to it filtered.
    throw new Error(`${bluesky.labeler} is BLUESKY_LABELER; leave it out of LABELERS`)
  }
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
    labelers,
    baselineLabeler: readBaselineLabeler(env, labelers),
    bluesky,
  }
}

function readBaselineLabeler(
  env: NodeJS.ProcessEnv,
  labelers: LabelerConfig[],
): string | undefined {
  const raw = env['BASELINE_LABELER']?.trim()
  if (raw === 'off') return undefined
  if (raw === undefined || raw === '') return labelers[0]?.did
  // Its labels are only in the table if the AppView subscribes to it.
  if (!labelers.some((l) => l.did === raw)) {
    throw new Error(`BASELINE_LABELER ${raw} is not one of LABELERS`)
  }
  return raw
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
