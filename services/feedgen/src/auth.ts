import { verifySignature } from '@atproto/crypto'
import type { AtprotoIdentity } from '@openreel/service-core'

/**
 * Inter-service authentication ("service auth") for feed requests, as AT
 * Protocol feed generators receive it: the viewer's PDS signs a short-lived
 * JWT with the viewer's repository key (`com.atproto.server.getServiceAuth`),
 * the client sends it to the AppView as `Authorization: Bearer <jwt>`, and the
 * AppView forwards it to the generator, which is the token's audience.
 *
 * The checks follow `@atproto/xrpc-server`'s `verifyJwt`: the token must be
 * for this generator (`aud`), for `getFeedSkeleton` (`lxm`), unexpired, and
 * signed by the `#atproto` key in the issuer's DID document. The issuer is
 * the viewer; nothing else in the token is trusted.
 */

/** A token that is missing, malformed, or fails a check. Answered with HTTP 401. */
export class AuthError extends Error {
  readonly error: string

  constructor(error: string, message: string) {
    super(message)
    this.error = error
  }
}

export interface SigningKeyResolver {
  /** The issuer's current `#atproto` key as a `did:key`; `forceRefresh` skips any cache. */
  signingKey(did: string, forceRefresh: boolean): Promise<string>
}

export interface ServiceAuthOptions {
  /** This generator's service DID: the `aud` a token must carry. */
  serviceDid: string
  /** The method the token must be scoped to (`lxm`). */
  lxm: string
  keys: SigningKeyResolver
  now?: () => number
}

// Token types that are not service auth and must never be accepted as one.
const FOREIGN_TYPES = new Set(['at+jwt', 'refresh+jwt', 'dpop+jwt'])
const PLC_DID = /^did:plc:[a-z2-7]{24}$/

function decodePart(part: string | undefined): Record<string, unknown> {
  if (part === undefined || !/^[A-Za-z0-9_-]+$/.test(part)) throw new Error('not base64url')
  const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('not a JSON object')
  }
  return value as Record<string, unknown>
}

/** The bearer token from an `Authorization` header, or `undefined` if there is none. */
export function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  if (match?.[1] === undefined)
    throw new AuthError('BadJwt', 'Authorization must be a Bearer token')
  return match[1]
}

/** Verifies a service-auth JWT and returns the viewer's DID (its `iss`). */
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
  if (typeof iss !== 'string' || !PLC_DID.test(iss)) {
    throw new AuthError('BadJwt', 'issuer must be a did:plc account')
  }
  const now = Math.floor((options.now?.() ?? Date.now()) / 1000)
  if (typeof exp !== 'number' || exp <= now) {
    throw new AuthError('JwtExpired', 'token has expired')
  }
  if (aud !== options.serviceDid) {
    throw new AuthError('BadJwtAudience', 'token is not for this feed generator')
  }
  if (lxm !== options.lxm) {
    throw new AuthError('BadJwtLexiconMethod', `token is not scoped to ${options.lxm}`)
  }

  const signed = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8')
  if (!/^[A-Za-z0-9_-]+$/.test(parts[2] ?? '')) throw new AuthError('BadJwt', 'malformed signature')
  const signature = Buffer.from(parts[2] ?? '', 'base64url')
  const verify = async (forceRefresh: boolean): Promise<boolean> => {
    let key: string
    try {
      key = await options.keys.signingKey(iss, forceRefresh)
    } catch (error) {
      throw new AuthError('BadJwt', `cannot resolve ${iss}: ${(error as Error).message}`)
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
  // The account may have rotated its key since it was cached.
  if (!(await verify(false)) && !(await verify(true))) {
    throw new AuthError('BadJwtSignature', 'token signature does not verify')
  }
  return iss
}

/** Cached `#atproto` keys from DID documents, refreshed after `ttlMs`. */
export class CachedSigningKeys implements SigningKeyResolver {
  readonly #identity: { resolve(did: string): Promise<AtprotoIdentity> }
  readonly #ttlMs: number
  readonly #cache = new Map<string, { key: string; at: number }>()

  constructor(identity: { resolve(did: string): Promise<AtprotoIdentity> }, ttlMs = 5 * 60_000) {
    this.#identity = identity
    this.#ttlMs = ttlMs
  }

  async signingKey(did: string, forceRefresh: boolean): Promise<string> {
    const cached = this.#cache.get(did)
    if (!forceRefresh && cached !== undefined && Date.now() - cached.at < this.#ttlMs) {
      return cached.key
    }
    const identity = await this.#identity.resolve(did)
    if (identity.signingKey === undefined) throw new Error('DID document has no #atproto key')
    // Bounded: a flood of distinct issuers cannot grow this without limit.
    if (this.#cache.size >= 10_000) this.#cache.clear()
    this.#cache.set(did, { key: identity.signingKey, at: Date.now() })
    return identity.signingKey
  }
}
