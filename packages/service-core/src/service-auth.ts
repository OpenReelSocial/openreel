import { verifySignature } from '@atproto/crypto'

import type { AtprotoIdentity } from './identity.ts'

/**
 * Inter-service authentication ("service auth"), as AT Protocol services
 * receive it: the caller signs a short-lived JWT naming itself (`iss`), the
 * service it is for (`aud`), and the one method it may call (`lxm`), and
 * sends it as `Authorization: Bearer <jwt>`.
 *
 * Two kinds of issuer use it here:
 *
 * - **Accounts**, through their PDS (`com.atproto.server.getServiceAuth`):
 *   `iss` is the account's DID and the token is signed with its `#atproto`
 *   key. Feed generators learn the viewer this way (ADR-0012).
 * - **Labelers**, such as Ozone calling the AppView (ADR-0009): `iss` is
 *   `<did>#atproto_labeler` and the token is signed with the labeler's
 *   `#atproto_label` key. A bare labeler DID is checked against `#atproto`.
 *
 * The checks follow `@atproto/xrpc-server`'s `verifyJwt` and the Bluesky
 * AppView's mod-service verifier: the issuer is acceptable (checked before
 * any DID document is fetched), the token is unexpired, it is for this
 * `aud` and this `lxm`, and its signature verifies against the issuer's key.
 * Like upstream, `exp` has no leeway and `jti` is not tracked: tokens live
 * for about a minute (Ozone) to an hour (a PDS), and can be replayed to the
 * same audience and method until they expire.
 */

/** A token that is missing, malformed, or fails a check. Answered with HTTP 401. */
export class AuthError extends Error {
  readonly error: string

  constructor(error: string, message: string) {
    super(message)
    this.error = error
  }
}

/** Which verification method of the issuer's DID document signs the token. */
export type SigningKeyId = 'atproto' | 'atproto_label'

export interface SigningKeyResolver {
  /**
   * The issuer's current key with this id (default `atproto`) as a `did:key`;
   * `forceRefresh` asks to skip any cache.
   */
  signingKey(did: string, forceRefresh: boolean, keyId?: SigningKeyId): Promise<string>
}

export interface ServiceAuthOptions {
  /** This service's DID: the `aud` a token must carry. */
  audience: string
  /** The method the token must be scoped to (`lxm`). */
  lxm: string
  keys: SigningKeyResolver
  /**
   * Which `iss` values to accept, checked before any key is fetched. Defaults
   * to `did:plc` accounts (no `#service` suffix).
   */
  acceptIssuer?: (iss: string) => boolean
  now?: () => number
}

// Token types that are not service auth and must never be accepted as one.
const FOREIGN_TYPES = new Set(['at+jwt', 'refresh+jwt', 'dpop+jwt'])
const PLC_DID = /^did:plc:[a-z2-7]{24}$/
const DID = /^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$/
const LABELER_SERVICE = 'atproto_labeler'

function decodePart(part: string | undefined): Record<string, unknown> {
  if (part === undefined || !/^[A-Za-z0-9_-]+$/.test(part)) throw new Error('not base64url')
  const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('not a JSON object')
  }
  return value as Record<string, unknown>
}

/**
 * Accepts exactly these service DIDs as issuers, bare or as
 * `<did>#atproto_labeler` (how Ozone signs its calls).
 */
export function serviceIssuers(dids: Iterable<string>): (iss: string) => boolean {
  const accepted = new Set<string>()
  for (const did of dids) {
    accepted.add(did)
    accepted.add(`${did}#${LABELER_SERVICE}`)
  }
  return (iss) => accepted.has(iss)
}

/** The bearer token from an `Authorization` header, or `undefined` if there is none. */
export function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  if (match?.[1] === undefined)
    throw new AuthError('BadJwt', 'Authorization must be a Bearer token')
  return match[1]
}

/** Verifies a service-auth JWT and returns its issuer (`iss`). */
export async function verifyServiceAuth(
  token: string,
  options: ServiceAuthOptions,
): Promise<string> {
  const parts = token.split('.')
  if (parts.length !== 3) throw new AuthError('BadJwt', 'malformed token')
  let header: Record<string, unknown>
  let payload: Record<string, unknown>
  try {
    header = decodePart(parts[0])
    payload = decodePart(parts[1])
  } catch {
    throw new AuthError('BadJwt', 'malformed token')
  }

  if (typeof header['alg'] !== 'string') throw new AuthError('BadJwt', 'token has no alg')
  if (typeof header['typ'] === 'string' && FOREIGN_TYPES.has(header['typ'])) {
    throw new AuthError('BadJwt', 'not a service-auth token')
  }

  const { iss, aud, exp, lxm } = payload
  if (typeof iss !== 'string') throw new AuthError('BadJwt', 'token has no issuer')
  const [did = '', service, ...rest] = iss.split('#')
  if (!DID.test(did) || rest.length > 0 || (service !== undefined && service !== LABELER_SERVICE)) {
    throw new AuthError('BadJwt', 'malformed issuer')
  }
  if (options.acceptIssuer === undefined) {
    if (!PLC_DID.test(iss)) throw new AuthError('BadJwt', 'issuer must be a did:plc account')
  } else if (!options.acceptIssuer(iss)) {
    throw new AuthError('UntrustedIss', 'issuer is not trusted for this method')
  }

  const now = Math.floor((options.now?.() ?? Date.now()) / 1000)
  if (typeof exp !== 'number' || exp <= now) {
    throw new AuthError('JwtExpired', 'token has expired')
  }
  if (aud !== options.audience) {
    throw new AuthError('BadJwtAudience', 'token is not for this service')
  }
  if (lxm !== options.lxm) {
    throw new AuthError('BadJwtLexiconMethod', `token is not scoped to ${options.lxm}`)
  }

  const signed = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8')
  if (!/^[A-Za-z0-9_-]+$/.test(parts[2] ?? '')) throw new AuthError('BadJwt', 'malformed signature')
  const signature = Buffer.from(parts[2] ?? '', 'base64url')
  const keyId: SigningKeyId = service === LABELER_SERVICE ? 'atproto_label' : 'atproto'
  const verify = async (forceRefresh: boolean): Promise<boolean> => {
    let key: string
    try {
      key = await options.keys.signingKey(did, forceRefresh, keyId)
    } catch (error) {
      throw new AuthError('BadJwt', `cannot resolve ${did}: ${(error as Error).message}`)
    }
    try {
      return await verifySignature(key, signed, signature, {
        jwtAlg: header['alg'] as string,
        allowMalleableSig: true,
      })
    } catch {
      return false
    }
  }
  // The issuer may have rotated its key since it was cached.
  if (!(await verify(false)) && !(await verify(true))) {
    throw new AuthError('BadJwtSignature', 'token signature does not verify')
  }
  return iss
}

/**
 * Keys from DID documents, cached for `ttlMs`. A forced refresh (after a
 * signature fails) is honored only once the cached document is
 * `minRefreshMs` old, so failing tokens cannot make every request refetch it.
 */
export class CachedSigningKeys implements SigningKeyResolver {
  readonly #identity: { resolve(did: string): Promise<AtprotoIdentity> }
  readonly #ttlMs: number
  readonly #minRefreshMs: number
  readonly #cache = new Map<string, { identity: AtprotoIdentity; at: number }>()

  constructor(
    identity: { resolve(did: string): Promise<AtprotoIdentity> },
    ttlMs = 5 * 60_000,
    options: { minRefreshMs?: number } = {},
  ) {
    this.#identity = identity
    this.#ttlMs = ttlMs
    this.#minRefreshMs = options.minRefreshMs ?? 0
  }

  async signingKey(
    did: string,
    forceRefresh: boolean,
    keyId: SigningKeyId = 'atproto',
  ): Promise<string> {
    const cached = this.#cache.get(did)
    const age = cached === undefined ? Infinity : Date.now() - cached.at
    const fresh = forceRefresh ? age < this.#minRefreshMs : age < this.#ttlMs
    let identity: AtprotoIdentity
    if (cached !== undefined && fresh) {
      identity = cached.identity
    } else {
      identity = await this.#identity.resolve(did)
      // Bounded: a flood of distinct issuers cannot grow this without limit.
      if (this.#cache.size >= 10_000) this.#cache.clear()
      this.#cache.set(did, { identity, at: Date.now() })
    }
    const key = keyId === 'atproto_label' ? identity.labelKey : identity.signingKey
    if (key === undefined) throw new Error(`DID document has no #${keyId} key`)
    return key
  }
}
